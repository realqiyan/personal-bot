import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { object } from "../../common/json.js";
import { parseYaml } from "../../common/yaml.js";
import type {
  ConversationHitSpeaker,
  MessageBackendCandidate,
  MessageSearchBackend,
  MessageSearchBackendRequest,
  MessageSearchBackendResult,
} from "../../model/search.js";
import type { LocatedMessageArchive } from "../../storage/message-files.js";
import {
  clearMessageSearchCache,
  inspectMessageCacheStaleness,
  inspectMessageSearchCache,
  messageSearchCachePaths,
  readSearchCacheManifest,
  syncMessageProjections,
  withSearchCacheLock,
  writeIsolatedQmdConfig,
  writeSearchCacheManifest,
  type ArchiveProjectionInput,
  type MessageSearchCachePaths,
  type MessageSearchCacheStatus,
} from "../../storage/search-cache.js";
import { messageSessionTitle } from "../messages/message-index.js";
import { inTimeRange } from "../messages/message-query.js";
import { workspaceMessageFiles } from "../messages/workspace-messages.js";
import { readWorkspaceSearchConfigSync } from "../workspace/workspace-config.js";
import {
  attachBackendArchiveCache,
  lexicalMessageBackend,
  scoreArchivesLexically,
} from "./conversation-search.js";
import { sanitizeQmdLine } from "./docs-search.js";
import { analyzeLexicalQuery } from "./lexical.js";
import { runCommandAsync } from "./subprocess.js";

const qmdQueryTimeoutMs = 15_000;
const qmdUpdateTimeoutMs = 60_000;
const qmdEmbedTimeoutMs = 300_000;
const qmdEmbedBatchDocs = 16;
const maxBufferBytes = 8 * 1024 * 1024;
const qmdCandidateLimit = 60;

export interface MessageIndexSyncOptions {
  rebuild?: boolean;
  embed?: boolean;
  signal?: AbortSignal;
}

export interface MessageIndexSyncResult {
  cacheDir: string;
  changedFiles: number;
  removedFiles: number;
  totalFiles: number;
  totalDocs: number;
  embedded: boolean;
  embedModel?: string;
  sqliteBytes: number;
  durationMs: number;
  warnings: string[];
}

function readUserQmdModels(indexName?: string): { models?: Record<string, unknown>; embedModel?: string } {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const name = indexName?.trim() || "index";
  const cfgPath = join(configHome, "qmd", `${name}.yml`);
  let raw: string;
  try { raw = readFileSync(cfgPath, "utf8"); }
  catch { return {}; }

  try {
    const parsed = parseYaml(raw);
    if (!object(parsed) || !object(parsed.models)) return {};
    const models = parsed.models as Record<string, unknown>;
    const embedModel = typeof models.embed === "string" && models.embed.trim() ? models.embed.trim() : undefined;
    return {
      models,
      ...(embedModel ? { embedModel } : {}),
    };
  } catch {
    return {};
  }
}

function isolatedQmdEnv(paths: MessageSearchCachePaths): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XDG_CONFIG_HOME: paths.xdgConfigDir,
    XDG_CACHE_HOME: paths.xdgCacheDir,
  };
}

function resolveDocRelPath(cacheDir: string, docsDir: string, rawFile: string): string | undefined {
  if (!rawFile || rawFile.startsWith("qmd://")) return undefined;
  let realDocs: string;
  try { realDocs = realpathSync(docsDir); }
  catch { realDocs = resolve(docsDir); }
  let target = resolve(cacheDir, rawFile);
  try { target = realpathSync(target); }
  catch { /* Fallback to lexical resolution. */ }
  if (!target.startsWith(realDocs + sep)) return undefined;
  return relative(realDocs, target).replaceAll("\\", "/");
}

function parseQmdMessageHits(
  stdout: string,
  cacheDir: string,
  docsDir: string,
): { relDocPath: string; score: number }[] | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); }
  catch { return undefined; }
  if (!Array.isArray(parsed)) return undefined;

  const hits: { relDocPath: string; score: number }[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!object(item) || typeof item.file !== "string") continue;
    const relDocPath = resolveDocRelPath(cacheDir, docsDir, item.file);
    if (!relDocPath) continue;
    const score = typeof item.score === "number" && Number.isFinite(item.score)
      ? item.score
      : Number((1 / (i + 1)).toFixed(4));
    hits.push({ relDocPath, score });
  }
  return hits;
}

async function runIsolatedQmd(
  paths: MessageSearchCachePaths,
  subcommand: "query" | "search",
  query: string,
  signal?: AbortSignal,
): Promise<{ ok: true; hits: { relDocPath: string; score: number }[] } | { ok: false; reason: string }> {
  const clean = sanitizeQmdLine(query);
  if (!clean) return { ok: true, hits: [] };
  const args = subcommand === "query"
    ? ["query", `lex: ${clean}\nvec: ${clean}`, "--no-rerank", "--full-path", "--format", "json", "-n", String(qmdCandidateLimit), "-c", "messages"]
    : ["search", clean, "--full-path", "--format", "json", "-n", String(qmdCandidateLimit), "-c", "messages"];
  const result = await runCommandAsync("qmd", args, {
    cwd: paths.cacheDir,
    env: isolatedQmdEnv(paths),
    timeoutMs: qmdQueryTimeoutMs,
    maxBuffer: maxBufferBytes,
    ...(signal ? { signal } : {}),
  });
  if (result.error) return { ok: false, reason: result.error };
  if (result.status !== 0) {
    return { ok: false, reason: (result.stderr || `qmd exited with code ${result.status}`).trim().slice(0, 200) };
  }
  const parsed = parseQmdMessageHits(result.stdout, paths.cacheDir, paths.docsDir);
  if (!parsed) return { ok: false, reason: "qmd 返回了无法解析的 JSON 输出。" };
  return { ok: true, hits: parsed };
}

function classifyExchangeSpeaker(
  titleLower: string,
  userLower: string,
  asstLower: string,
  terms: readonly { text: string }[],
): { speaker: ConversationHitSpeaker; matchedTokens: string[] } {
  const userHits = terms.filter(term => userLower.includes(term.text)).map(term => term.text);
  const asstHits = terms.filter(term => asstLower.includes(term.text)).map(term => term.text);
  const titleHits = terms.filter(term => titleLower.includes(term.text)).map(term => term.text);
  const matchedTokens = [...new Set([...userHits, ...asstHits, ...titleHits])];
  if (userHits.length && asstHits.length) return { speaker: "both", matchedTokens };
  if (userHits.length) return { speaker: "user", matchedTokens };
  if (asstHits.length) return { speaker: "assistant", matchedTokens };
  if (titleHits.length) return { speaker: "title", matchedTokens };
  return { speaker: userLower ? "user" : "assistant", matchedTokens: [] };
}

/** Build or incrementally refresh the isolated out-of-repo qmd index for `.pbot/messages/`. */
export async function syncWorkspaceMessageIndex(
  root: string,
  options: MessageIndexSyncOptions = {},
): Promise<MessageIndexSyncResult> {
  const { rebuild = false, embed = true, signal } = options;
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const realRoot = realpathSync(root);
  const paths = messageSearchCachePaths(realRoot);

  return withSearchCacheLock(paths, async () => {
    signal?.throwIfAborted();
    const searchConfig = readWorkspaceSearchConfigSync(realRoot);
    const { models, embedModel } = readUserQmdModels(searchConfig.qmdIndex);

    const files = workspaceMessageFiles(realRoot);
    const warnings: string[] = [];
    const listed = files.listWithPaths();
    warnings.push(...files.warnings);

    const inputs: ArchiveProjectionInput[] = [];
    for (const { archive, relPath } of listed) {
      signal?.throwIfAborted();
      const st = lstatSync(join(files.directory, relPath), { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      inputs.push({ relPath, mtimeMs: st.mtimeMs, size: st.size, archive });
    }

    const prevManifest = rebuild ? undefined : readSearchCacheManifest(paths, realRoot);
    writeIsolatedQmdConfig(paths, models);
    const projection = syncMessageProjections(realRoot, paths, inputs, rebuild);

    const sqliteBefore = lstatSync(paths.qmdSqliteFile, { throwIfNoEntry: false });
    const needsUpdate = rebuild || !sqliteBefore || !prevManifest?.indexedAt || projection.changedFiles > 0 || projection.removedFiles > 0;
    const embedModelChanged = Boolean(embed && embedModel && prevManifest?.embedModel && prevManifest.embedModel !== embedModel);
    const needsEmbed = embed && projection.totalDocs > 0 && (needsUpdate || !prevManifest?.embedded || embedModelChanged);

    if (needsUpdate) {
      const upd = await runCommandAsync("qmd", ["update"], {
        cwd: paths.cacheDir,
        env: isolatedQmdEnv(paths),
        timeoutMs: qmdUpdateTimeoutMs,
        maxBuffer: maxBufferBytes,
        ...(signal ? { signal } : {}),
      });
      if (upd.error || upd.status !== 0) {
        throw new Error(`消息索引更新失败（qmd update）：${upd.error || upd.stderr.trim() || `exit ${upd.status}`}`);
      }
    }

    // Commit manifest only AFTER `qmd update` succeeds so failed/aborted updates never advance the watermark.
    const postUpdateEmbedded = needsEmbed ? false : Boolean(prevManifest?.embedded && !needsUpdate);
    const postUpdateEmbedModel = postUpdateEmbedded ? prevManifest?.embedModel : undefined;
    writeSearchCacheManifest(paths, {
      ...projection.manifest,
      indexedAt: new Date().toISOString(),
      embedded: postUpdateEmbedded,
      ...(postUpdateEmbedModel ? { embedModel: postUpdateEmbedModel } : {}),
    });

    let embedded = postUpdateEmbedded;
    let activeEmbedModel = postUpdateEmbedModel;
    if (needsEmbed) {
      const forceEmbed = rebuild || embedModelChanged;
      const embedArgs = forceEmbed
        ? ["embed", "-f", "--max-docs-per-batch", String(qmdEmbedBatchDocs)]
        : ["embed", "--max-docs-per-batch", String(qmdEmbedBatchDocs)];
      const emb = await runCommandAsync("qmd", embedArgs, {
        cwd: paths.cacheDir,
        env: isolatedQmdEnv(paths),
        timeoutMs: qmdEmbedTimeoutMs,
        maxBuffer: maxBufferBytes,
        ...(signal ? { signal } : {}),
      });
      if (!emb.error && emb.status === 0) {
        embedded = true;
        activeEmbedModel = embedModel;
        writeSearchCacheManifest(paths, {
          ...projection.manifest,
          indexedAt: new Date().toISOString(),
          embedded: true,
          ...(activeEmbedModel ? { embedModel: activeEmbedModel } : {}),
        });
      } else {
        embedded = false;
        warnings.push(`消息向量化未完成（已保留 BM25 索引）：${(emb.error || emb.stderr.trim() || `exit ${emb.status}`).slice(0, 200)}`);
      }
    }

    const sqliteAfter = lstatSync(paths.qmdSqliteFile, { throwIfNoEntry: false });
    return {
      cacheDir: paths.cacheDir,
      changedFiles: projection.changedFiles,
      removedFiles: projection.removedFiles,
      totalFiles: inputs.length,
      totalDocs: projection.totalDocs,
      embedded,
      ...(activeEmbedModel ? { embedModel: activeEmbedModel } : {}),
      sqliteBytes: sqliteAfter?.isFile() ? sqliteAfter.size : 0,
      durationMs: Date.now() - startedAt,
      warnings: [...new Set(warnings)],
    };
  });
}

export function inspectWorkspaceMessageIndex(root: string): MessageSearchCacheStatus {
  return inspectMessageSearchCache(realpathSync(root));
}

export function clearWorkspaceMessageIndex(root: string): Promise<{ cacheDir: string; cleared: boolean }> {
  return clearMessageSearchCache(realpathSync(root));
}

/**
 * Isolated qmd semantic + BM25 message backend with zero-lag hot-tail lexical merge:
 * - Falls back transparently to `lexicalMessageBackend` when `exact: true`, `search.engine === "rg"`,
 *   no isolated index has been built yet, or `qmd` is unavailable.
 * - Uses `qmd query` only when embeddings were built (`manifest.embedded === true`), otherwise calls `qmd search` directly.
 * - Filters out deleted/modified stale archives from qmd hits and merges normalized real-time lexical matches
 *   from newly written YAML files since the last index watermark.
 */
export const qmdMessageBackend: MessageSearchBackend = {
  name: "qmd-messages",
  async search(request: MessageSearchBackendRequest): Promise<MessageSearchBackendResult> {
    request.signal?.throwIfAborted();
    if (request.exact) {
      return lexicalMessageBackend.search(request);
    }
    const searchConfig = readWorkspaceSearchConfigSync(request.realRoot);
    if (searchConfig.engine === "rg") {
      return lexicalMessageBackend.search(request);
    }

    const paths = messageSearchCachePaths(request.realRoot);
    const manifest = readSearchCacheManifest(paths, request.realRoot);
    const sqliteStat = lstatSync(paths.qmdSqliteFile, { throwIfNoEntry: false });
    if (!manifest?.indexedAt || !sqliteStat?.isFile() || sqliteStat.size === 0) {
      return lexicalMessageBackend.search(request);
    }

    const files = workspaceMessageFiles(request.realRoot);
    const warnings: string[] = [];
    const legacyNotice = files.migrationNotice();
    if (legacyNotice) warnings.push(legacyNotice);

    // 1. Fast stat-only watermark check (<2ms) to detect hot-tail edits and deletions.
    const staleness = inspectMessageCacheStaleness(files.directory, manifest);

    // 2. Run isolated qmd (query if embedded, search if BM25-only) in parallel with hot-tail lexical scan.
    const hotTailPromise = staleness.staleFiles.length > 0
      ? Promise.resolve().then(() => {
        const staleLocated = files.listWithPaths(request.host, staleness.staleFiles);
        warnings.push(...files.warnings);
        return scoreArchivesLexically(staleLocated, request);
      })
      : Promise.resolve({ candidates: [] as MessageBackendCandidate[], locatedByArchiveId: new Map<string, LocatedMessageArchive>() });

    const [qmdAttempt, hotTail] = await Promise.all([
      (async (): Promise<{ ok: true; engine: "qmd-query" | "qmd-search"; hits: { relDocPath: string; score: number }[] } | { ok: false; reason: string }> => {
        if (manifest.embedded) {
          const hybrid = await runIsolatedQmd(paths, "query", request.query, request.signal);
          if (hybrid.ok) return { ok: true, engine: "qmd-query", hits: hybrid.hits };
          const bm25 = await runIsolatedQmd(paths, "search", request.query, request.signal);
          if (bm25.ok) {
            warnings.push(`消息语义检索（qmd query）不可用，已降级为 qmd search：${hybrid.reason}`);
            return { ok: true, engine: "qmd-search", hits: bm25.hits };
          }
          return { ok: false, reason: hybrid.reason };
        }
        const bm25 = await runIsolatedQmd(paths, "search", request.query, request.signal);
        if (bm25.ok) return { ok: true, engine: "qmd-search", hits: bm25.hits };
        return { ok: false, reason: bm25.reason };
      })(),
      hotTailPromise,
    ]);

    if (!qmdAttempt.ok) {
      const fallback = await lexicalMessageBackend.search(request);
      return {
        ...fallback,
        warnings: [...new Set([`消息语义索引不可用，已降级为词法检索：${qmdAttempt.reason}`, ...warnings, ...fallback.warnings])],
      };
    }

    const lexical = analyzeLexicalQuery(request.query, false);
    const locatedByArchiveId = new Map<string, LocatedMessageArchive>(hotTail.locatedByArchiveId);
    const bestByExchange = new Map<string, MessageBackendCandidate>();

    // Map archiveId -> relPath from manifest for direct reads without scanning date buckets.
    const relPathByArchiveId = new Map<string, string>();
    for (const [relPath, fileMeta] of Object.entries(manifest.files)) {
      relPathByArchiveId.set(fileMeta.archiveId, relPath);
    }

    // Seed with normalized hot-tail lexical matches (calibrated to qmd's <=1.45 scale).
    for (const candidate of hotTail.candidates) {
      const normalizedScore = Math.min(1.45, Number((candidate.score * 0.55).toFixed(4)));
      const normalized: MessageBackendCandidate = { ...candidate, score: normalizedScore };
      const prev = bestByExchange.get(normalized.exchangeId);
      if (!prev || normalized.score > prev.score) bestByExchange.set(normalized.exchangeId, normalized);
    }

    // Merge non-stale, non-deleted qmd hits verified against current YAML archives.
    for (const hit of qmdAttempt.hits) {
      request.signal?.throwIfAborted();
      const meta = manifest.docs[hit.relDocPath];
      if (!meta) continue;
      if (staleness.deletedArchiveIds.has(meta.archiveId) || staleness.staleArchiveIds.has(meta.archiveId)) {
        continue;
      }

      let located = locatedByArchiveId.get(meta.archiveId);
      if (!located) {
        const knownRelPath = relPathByArchiveId.get(meta.archiveId);
        located = knownRelPath ? files.listWithPaths(undefined, [knownRelPath])[0] : files.readWithPath(meta.archiveId);
        if (!located) continue;
        locatedByArchiveId.set(meta.archiveId, located);
      }
      const { archive } = located;
      if (request.host && archive.host !== request.host) continue;
      const exchange = archive.exchanges.find(item => item.id === meta.exchangeId);
      if (!exchange) continue;
      if (!inTimeRange(exchange.from, exchange.to, request.afterMs, request.beforeMs)) continue;

      const titleLower = messageSessionTitle(archive).toLowerCase();
      const userLower = exchange.inputs.join("\n").toLowerCase();
      const asstLower = (exchange.assistant ?? "").toLowerCase();
      const { speaker, matchedTokens } = classifyExchangeSpeaker(titleLower, userLower, asstLower, lexical.terms);

      const roleBias = speaker === "user" ? 0.25 : speaker === "both" ? 0.15 : speaker === "title" ? 0.1 : 0;
      const chunkFactor = meta.chunk === 0 ? 1 : 0.85;
      const completionFactor = exchange.completed ? 1 : 0.85;
      const score = Number((((hit.score * 1.2) + roleBias) * chunkFactor * completionFactor).toFixed(4));

      const candidate: MessageBackendCandidate = {
        archiveId: archive.id,
        exchangeId: exchange.id,
        score,
        speaker,
        matchedTokens,
      };
      const prev = bestByExchange.get(candidate.exchangeId);
      if (!prev || candidate.score > prev.score) {
        bestByExchange.set(candidate.exchangeId, candidate);
      }
    }

    // If qmd + hot-tail produced 0 hits, fall back to lexical backend so short/literal tokens are never missed.
    if (bestByExchange.size === 0) {
      const lexicalFallback = await lexicalMessageBackend.search(request);
      if (lexicalFallback.candidates.length > 0) {
        return {
          ...lexicalFallback,
          warnings: [...new Set([...warnings, ...lexicalFallback.warnings])],
        };
      }
    }

    const result: MessageSearchBackendResult = {
      candidates: [...bestByExchange.values()],
      engine: qmdAttempt.engine,
      warnings: [...new Set([...warnings, ...files.warnings])],
    };
    attachBackendArchiveCache(result, locatedByArchiveId);
    return result;
  },
};
