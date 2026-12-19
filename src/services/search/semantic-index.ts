import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import type { MessageArchive } from "../../model/message.js";
import type {
  SemanticQueryCandidates,
  VectorDocCandidate,
  VectorMessageCandidate,
} from "../../model/search.js";
import type { WorkspaceEmbeddingConfig } from "../../model/workspace-config.js";
import {
  clearVectorIndex,
  inspectVectorIndex,
  readVectorIndex,
  recordIndexFailure,
  searchVectorRows,
  vectorIndexPaths,
  withVectorIndexLock,
  writeVectorIndexAtomic,
  type LoadedVectorIndex,
  type VectorChunkMeta,
  type VectorFileEntry,
  type VectorIndexMeta,
  type VectorIndexStatus,
} from "../../storage/vector-index.js";
import { orderedMessageExchanges } from "../messages/message-index.js";
import { workspaceMessageFiles } from "../messages/workspace-messages.js";
import { readWorkspaceSearchConfigSync } from "../workspace/workspace-config.js";
import { withinWindow, type Bounds } from "./conversation-timeline.js";
import { extractDocTitle, listWorkspaceDocRelPaths, readBoundedDocFile } from "./docs-search.js";

const embedBatchSize = 16;
const queryEmbedTimeoutMs = 15_000;
const indexEmbedTimeoutMs = 120_000;
const docChunkMaxChars = 1_500;
const docChunkOverlapChars = 150;
const maxDocChunksPerFile = 64;
const messageChunkChars = 1_800;
const messageChunkOverlapChars = 150;
const maxMessageChunksPerExchange = 6;
const minVectorCosineScore = 0.25;
const maxDocVectorCandidates = 30;
const maxMessageVectorCandidates = 60;
const yearPattern = /^\d{4}$/;
const monthPattern = /^(?:0[1-9]|1[0-2])$/;

export interface WorkspaceSearchIndexStatus extends VectorIndexStatus {
  configured: boolean;
  refreshOnStart: boolean;
  mode: "lexical" | "hybrid";
  nextStep?: string;
  configEmbedUrl?: string;
  configEmbedModel?: string;
}

export interface WorkspaceSearchIndexReport {
  cacheDir: string;
  indexedAt: string;
  embedUrl: string;
  embedModel: string;
  dimensions: number;
  docsFiles: number;
  messageFiles: number;
  totalChunks: number;
  reusedChunks: number;
  embeddedChunks: number;
  removedFiles: number;
  bytes: number;
  durationMs: number;
  warnings: string[];
}

interface PendingChunk {
  meta: VectorChunkMeta;
  text?: string;
  vector?: Float32Array;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

function compactTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > 80 ? cleaned.slice(0, 79) + "…" : cleaned;
}

function resolveEmbeddingEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/embeddings") ? trimmed : `${trimmed}/embeddings`;
}

function resolveApiKey(rawKey?: string): string | undefined {
  if (!rawKey) return undefined;
  const expanded = rawKey.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const val = process.env[name];
    requireThat(typeof val === "string" && val.length > 0, `环境变量 ${name} 未设置（来自 search.embedding.apiKey）。`);
    return val;
  }).trim();
  return expanded || undefined;
}

function normalizeVector(raw: readonly number[]): Float32Array {
  const out = new Float32Array(raw.length);
  let sumSq = 0;
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i]!;
    out[i] = value;
    sumSq += value * value;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < out.length; i++) {
      out[i] = out[i]! / norm;
    }
  }
  return out;
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Call an OpenAI-compatible `/embeddings` endpoint in batches and return L2-normalized Float32 vectors. */
export async function embedTexts(
  config: WorkspaceEmbeddingConfig,
  texts: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const endpoint = resolveEmbeddingEndpoint(config.url);
  const apiKey = resolveApiKey(config.apiKey);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };

  const results: Float32Array[] = [];
  let expectedDim = 0;

  for (let offset = 0; offset < texts.length; offset += embedBatchSize) {
    options.signal?.throwIfAborted();
    const batch = texts.slice(offset, offset + embedBatchSize);
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: config.model, input: batch }),
      signal: combinedSignal(options.timeoutMs, options.signal),
    });

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const errText = (await response.text()).trim();
        if (errText) detail += ` ${errText.slice(0, 200)}`;
      } catch { /* Ignore unreadable error body. */ }
      throw new Error(`Embedding 接口返回错误（${detail}）。`);
    }

    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new Error("Embedding 接口返回了无法解析的 JSON。"); }

    if (!object(payload) || !Array.isArray(payload.data)) {
      throw new Error("Embedding 接口响应缺少 data 数组。");
    }

    const entries = [...payload.data] as unknown[];
    entries.sort((a, b) => {
      const ia = object(a) && typeof a.index === "number" ? a.index : 0;
      const ib = object(b) && typeof b.index === "number" ? b.index : 0;
      return ia - ib;
    });
    requireThat(
      entries.length === batch.length,
      `Embedding 返回向量数量与请求不一致（请求 ${batch.length}，返回 ${entries.length}）。`,
    );

    for (const item of entries) {
      if (!object(item) || !Array.isArray(item.embedding) || item.embedding.length === 0) {
        throw new Error("Embedding 响应项缺少有效的 embedding 数组。");
      }
      const vec = item.embedding as unknown[];
      const nums: number[] = [];
      for (const n of vec) {
        if (typeof n !== "number" || !Number.isFinite(n)) {
          throw new Error("Embedding 向量包含非有限数值。");
        }
        nums.push(n);
      }
      if (expectedDim === 0) expectedDim = nums.length;
      requireThat(nums.length === expectedDim, `Embedding 向量维度不一致（期望 ${expectedDim}，实际 ${nums.length}）。`);
      results.push(normalizeVector(nums));
    }
  }

  return results;
}

function splitLongText(text: string, maxChars: number, overlapChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const slices: string[] = [];
  const step = Math.max(1, maxChars - overlapChars);
  for (let start = 0; start < text.length; start += step) {
    slices.push(text.slice(start, start + maxChars));
    if (start + maxChars >= text.length) break;
  }
  return slices;
}

/** Split a workspace document into heading-aware chunks with exact 1-based start lines. */
export function chunkDocument(
  relPath: string,
  content: string,
): { startLine: number; title: string; text: string; contentHash: string }[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  const title = extractDocTitle(content, relPath);
  const header = `# ${title}\npath: ${relPath}\n\n`;
  const lines = content.split(/\r?\n/);

  interface Section {
    startLine: number;
    lines: string[];
  }

  const sections: Section[] = [];
  let current: Section | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isHeading = /^#{1,3}\s+/.test(line.trim());
    if (isHeading && current && current.lines.some(l => l.trim().length > 0)) {
      sections.push(current);
      current = { startLine: i + 1, lines: [line] };
    } else if (!current) {
      current = { startLine: i + 1, lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current && current.lines.some(l => l.trim().length > 0)) {
    sections.push(current);
  }

  const chunks: { startLine: number; title: string; text: string; contentHash: string }[] = [];
  const pushChunk = (startLine: number, body: string) => {
    const cleaned = body.trim();
    if (!cleaned || chunks.length >= maxDocChunksPerFile) return;
    const text = header + cleaned;
    chunks.push({ startLine, title, text, contentHash: hashText(text) });
  };

  for (const section of sections) {
    if (chunks.length >= maxDocChunksPerFile) break;
    let buf: string[] = [];
    let bufChars = 0;
    let chunkStartLine = section.startLine;

    for (let i = 0; i < section.lines.length; i++) {
      const line = section.lines[i]!;
      const lineNo = section.startLine + i;

      if (line.length > docChunkMaxChars) {
        if (buf.length > 0) {
          pushChunk(chunkStartLine, buf.join("\n"));
          buf = [];
          bufChars = 0;
        }
        for (const piece of splitLongText(line, docChunkMaxChars, docChunkOverlapChars)) {
          pushChunk(lineNo, piece);
          if (chunks.length >= maxDocChunksPerFile) break;
        }
        chunkStartLine = lineNo + 1;
        continue;
      }

      if (bufChars + line.length + 1 > docChunkMaxChars && buf.length > 0) {
        pushChunk(chunkStartLine, buf.join("\n"));
        if (chunks.length >= maxDocChunksPerFile) break;

        // Keep short tail overlap for continuity across split sections.
        const overlapLines: string[] = [];
        let overlapLen = 0;
        for (let k = buf.length - 1; k >= 0; k--) {
          const candidate = buf[k]!;
          if (overlapLen + candidate.length + 1 > docChunkOverlapChars && overlapLines.length > 0) break;
          overlapLines.unshift(candidate);
          overlapLen += candidate.length + 1;
        }
        buf = [...overlapLines, line];
        bufChars = overlapLen + line.length + 1;
        chunkStartLine = Math.max(section.startLine, lineNo - overlapLines.length);
      } else {
        if (buf.length === 0) chunkStartLine = lineNo;
        buf.push(line);
        bufChars += line.length + 1;
      }
    }

    if (buf.length > 0 && chunks.length < maxDocChunksPerFile) {
      pushChunk(chunkStartLine, buf.join("\n"));
    }
  }

  return chunks;
}

/** Split a `.pbot/messages/` YAML archive into exchange-level semantic chunks. */
export function chunkMessageArchive(
  archive: MessageArchive,
): { archiveId: string; exchangeId: string; chunk: number; text: string; contentHash: string }[] {
  const ordered = orderedMessageExchanges(archive);
  const chunks: { archiveId: string; exchangeId: string; chunk: number; text: string; contentHash: string }[] = [];

  for (const exchange of ordered) {
    const userText = exchange.inputs.filter(item => item.trim()).join("\n\n").trim();
    const assistantText = (exchange.assistant ?? "").trim();
    if (!userText && !assistantText) continue;

    const title = compactTitle(userText || archive.id);
    const header = `# ${title}\nhost: ${archive.host} | time: ${exchange.from || exchange.to || "unknown"}\n\n`;

    const primaryParts = [header];
    if (userText) primaryParts.push(`User:\n${userText.slice(0, messageChunkChars)}\n`);
    if (assistantText) primaryParts.push(`Assistant:\n${assistantText.slice(0, messageChunkChars)}`);
    const primaryText = primaryParts.join("\n").trim();
    let chunkNo = 0;
    chunks.push({
      archiveId: archive.id,
      exchangeId: exchange.id,
      chunk: chunkNo++,
      text: primaryText,
      contentHash: hashText(primaryText),
    });

    if (userText.length > messageChunkChars) {
      const extraUserSlices = splitLongText(
        userText.slice(Math.max(0, messageChunkChars - messageChunkOverlapChars)),
        messageChunkChars,
        messageChunkOverlapChars,
      );
      for (let i = 0; i < extraUserSlices.length && chunkNo < maxMessageChunksPerExchange; i++) {
        const text = `${header}User (Part ${i + 2}):\n${extraUserSlices[i]!}`.trim();
        chunks.push({
          archiveId: archive.id,
          exchangeId: exchange.id,
          chunk: chunkNo++,
          text,
          contentHash: hashText(text),
        });
      }
    }

    if (assistantText.length > messageChunkChars && chunkNo < maxMessageChunksPerExchange) {
      const restSlices = splitLongText(
        assistantText.slice(Math.max(0, messageChunkChars - messageChunkOverlapChars)),
        messageChunkChars,
        messageChunkOverlapChars,
      );
      for (let i = 0; i < restSlices.length && chunkNo < maxMessageChunksPerExchange; i++) {
        const parts = [
          header,
          ...(userText ? [`User: ${compactTitle(userText)}\n`] : []),
          `Assistant (Part ${i + 2}):\n${restSlices[i]!}`,
        ];
        const text = parts.join("\n").trim();
        chunks.push({
          archiveId: archive.id,
          exchangeId: exchange.id,
          chunk: chunkNo++,
          text,
          contentHash: hashText(text),
        });
      }
    }
  }

  return chunks;
}

function listMessageYamlStats(messageDir: string): Map<string, { mtimeMs: number; size: number }> {
  const results = new Map<string, { mtimeMs: number; size: number }>();
  const rootStat = lstatSync(messageDir, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return results;

  const scanBucket = (bucketRel: string) => {
    const dir = join(messageDir, bucketRel);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".yaml")) continue;
      const rel = `${bucketRel}/${entry.name}`;
      const st = lstatSync(join(dir, entry.name), { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      results.set(rel, { mtimeMs: st.mtimeMs, size: st.size });
    }
  };

  let topEntries;
  try { topEntries = readdirSync(messageDir, { withFileTypes: true }); }
  catch { return results; }

  for (const entry of topEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name === "unknown") {
      scanBucket("unknown");
      continue;
    }
    if (!yearPattern.test(entry.name)) continue;
    let months;
    try { months = readdirSync(join(messageDir, entry.name), { withFileTypes: true }); }
    catch { continue; }
    for (const month of months) {
      if (!month.isDirectory() || month.isSymbolicLink() || !monthPattern.test(month.name)) continue;
      scanBucket(`${entry.name}/${month.name}`);
    }
  }
  return results;
}

function sliceVector(index: LoadedVectorIndex, chunkIndex: number): Float32Array {
  const dim = index.meta.dimensions;
  const start = chunkIndex * dim;
  return index.vectors.slice(start, start + dim);
}

/** Build or incrementally refresh the unified out-of-repo vector index for workspace docs and messages. */
export async function syncWorkspaceSearchIndex(
  root: string,
  options: {
    includeMessages?: boolean;
    rebuild?: boolean;
    startup?: boolean;
    skipSession?: { host: string; sessionId: string };
    signal?: AbortSignal;
  } = {},
): Promise<WorkspaceSearchIndexReport> {
  const startedAt = Date.now();
  const realRoot = realpathSync(root);
  const searchConfig = readWorkspaceSearchConfigSync(realRoot);
  requireThat(
    Boolean(searchConfig.embedding),
    "尚未配置语义检索。运行 pbot search setup 查看配置方案。",
  );
  const embedding = searchConfig.embedding!;
  const paths = vectorIndexPaths(realRoot);
  const includeMessages = options.includeMessages !== false;

  return withVectorIndexLock(paths, async () => {
    try {
      const result = await sync();
      recordIndexFailure(paths, false);
      return result;
    } catch (error) {
      if (options.startup) recordIndexFailure(paths, true);
      throw error;
    }
  });

  async function sync() {
    options.signal?.throwIfAborted();
    const warnings: string[] = [];

    const existing = options.rebuild ? undefined : readVectorIndex(paths, realRoot);
    const configChanged = Boolean(
      existing
      && (existing.meta.embedUrl !== embedding.url || existing.meta.embedModel !== embedding.model),
    );
    const prev = configChanged ? undefined : existing;
    if (configChanged) {
      warnings.push("检测到 embedding 配置变更，已自动全量重建向量索引。");
    }

    const hashToVector = new Map<string, Float32Array>();
    if (prev) {
      for (let i = 0; i < prev.meta.chunks.length; i++) {
        const chunk = prev.meta.chunks[i]!;
        if (!hashToVector.has(chunk.contentHash)) {
          hashToVector.set(chunk.contentHash, sliceVector(prev, i));
        }
      }
    }

    const pending: PendingChunk[] = [];
    const nextFiles: Record<string, VectorFileEntry> = {};
    let docsFiles = 0;
    let messageFiles = 0;

    // Keep the original source stamp for a skipped session. Queries reject stale
    // vectors and the next session can still reuse unchanged exchanges.
    function reuseFile(key: string, entry: VectorFileEntry) {
      if (!prev) return;
      const chunkIndices = entry.chunkIndices.map(index => {
        const meta = prev.meta.chunks[index]!;
        pending.push({ meta, vector: sliceVector(prev, index) });
        return pending.length - 1;
      });
      nextFiles[key] = { ...entry, chunkIndices };
      if (entry.kind === "doc") docsFiles++;
      else messageFiles++;
    }

    let changed = !prev;

    // 1. Workspace documents
    const { paths: docRelPaths } = await listWorkspaceDocRelPaths(realRoot, undefined, options.signal);
    for (const relPath of docRelPaths) {
      options.signal?.throwIfAborted();
      const absPath = join(realRoot, relPath);
      const stat = lstatSync(absPath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;

      const fileKey = `doc:${relPath}`;
      const prevFile = prev?.meta.files[fileKey];
      if (prevFile?.kind === "doc" && prevFile.mtimeMs === stat.mtimeMs && prevFile.size === stat.size) {
        reuseFile(fileKey, prevFile);
        continue;
      }

      const content = readBoundedDocFile(absPath);
      if (content === undefined) continue;
      changed = true;
      const docChunks = chunkDocument(relPath, content);
      const chunkIndices: number[] = [];
      for (const piece of docChunks) {
        const meta: VectorChunkMeta = {
          kind: "doc",
          key: fileKey,
          path: relPath,
          startLine: piece.startLine,
          title: piece.title,
          contentHash: piece.contentHash,
        };
        const reused = hashToVector.get(piece.contentHash);
        chunkIndices.push(pending.length);
        pending.push(reused ? { meta, vector: reused } : { meta, text: piece.text });
      }
      nextFiles[fileKey] = { kind: "doc", mtimeMs: stat.mtimeMs, size: stat.size, chunkIndices };
      docsFiles++;
    }

    // 2. Workspace `.pbot/messages/` YAML archives
    if (includeMessages) {
      const files = workspaceMessageFiles(realRoot);
      const yamlStats = listMessageYamlStats(files.directory);
      const changedYamlRels: string[] = [];

      for (const [relPath, stat] of yamlStats) {
        options.signal?.throwIfAborted();
        const fileKey = `msg:${relPath}`;
        const prevFile = prev?.meta.files[fileKey];
        if (prevFile?.kind === "message" && prevFile.mtimeMs === stat.mtimeMs && prevFile.size === stat.size) {
          reuseFile(fileKey, prevFile);
          continue;
        }
        changedYamlRels.push(relPath);
      }

      if (changedYamlRels.length > 0) {
        const loaded = files.listWithPaths(undefined, changedYamlRels);
        warnings.push(...files.warnings);
        for (const { archive, relPath } of loaded) {
          options.signal?.throwIfAborted();
          const stat = yamlStats.get(relPath);
          if (!stat) continue;
          const fileKey = `msg:${relPath}`;
          const skip = options.skipSession;
          if (skip && archive.host === skip.host && archive.sessionId === skip.sessionId) {
            const old = prev?.meta.files[fileKey];
            if (old) reuseFile(fileKey, old);
            continue;
          }
          changed = true;
          const msgChunks = chunkMessageArchive(archive);
          const byId = new Map(archive.exchanges.map(item => [item.id, item]));
          const chunkIndices: number[] = [];
          for (const piece of msgChunks) {
            const meta: VectorChunkMeta = {
              kind: "message",
              key: fileKey,
              relPath,
              archiveId: piece.archiveId,
              exchangeId: piece.exchangeId,
              host: archive.host,
              from: byId.get(piece.exchangeId)!.from,
              to: byId.get(piece.exchangeId)!.to,
              chunk: piece.chunk,
              contentHash: piece.contentHash,
            };
            const reused = hashToVector.get(piece.contentHash);
            chunkIndices.push(pending.length);
            pending.push(reused ? { meta, vector: reused } : { meta, text: piece.text });
          }
          nextFiles[fileKey] = {
            kind: "message",
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            archiveId: archive.id,
            chunkIndices,
          };
          messageFiles++;
        }
      }
    }

    const removedFiles = Object.keys(prev?.meta.files ?? {}).filter(key => !Object.hasOwn(nextFiles, key)).length;
    const report = (indexedAt: string, dimensions: number, embeddedChunks: number): WorkspaceSearchIndexReport => ({
      cacheDir: paths.cacheDir, indexedAt, embedUrl: embedding.url, embedModel: embedding.model, dimensions,
      docsFiles, messageFiles, totalChunks: pending.length, reusedChunks: pending.length - embeddedChunks,
      embeddedChunks, removedFiles, bytes: inspectVectorIndex(realRoot).bytes,
      durationMs: Date.now() - startedAt, warnings: [...new Set(warnings)],
    });
    if (prev && !changed && !removedFiles) return report(prev.meta.indexedAt, prev.meta.dimensions, 0);

    // 3. Embed only chunks that do not have a reusable vector
    const toEmbedIndices: number[] = [];
    const toEmbedTexts: string[] = [];
    for (let i = 0; i < pending.length; i++) {
      if (!pending[i]!.vector && pending[i]!.text !== undefined) {
        toEmbedIndices.push(i);
        toEmbedTexts.push(pending[i]!.text!);
      }
    }

    if (toEmbedTexts.length > 0) {
      const vectors = await embedTexts(embedding, toEmbedTexts, {
        timeoutMs: indexEmbedTimeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      for (let k = 0; k < toEmbedIndices.length; k++) {
        pending[toEmbedIndices[k]!]!.vector = vectors[k]!;
      }
    }

    // Verify consistent dimensions across reused and newly embedded vectors.
    let dimensions = 0;
    for (const item of pending) {
      const len = item.vector?.length ?? 0;
      if (len === 0) continue;
      if (dimensions === 0) {
        dimensions = len;
      } else if (len !== dimensions) {
        throw new Error(`向量维度不一致（已有 ${dimensions}，新返回 ${len}），请使用 --rebuild 重建索引。`);
      }
    }

    const packed = new Float32Array(pending.length * dimensions);
    const chunks: VectorChunkMeta[] = [];
    for (let i = 0; i < pending.length; i++) {
      const item = pending[i]!;
      chunks.push(item.meta);
      if (item.vector && dimensions > 0) {
        packed.set(item.vector, i * dimensions);
      }
    }

    options.signal?.throwIfAborted();
    const indexedAt = new Date().toISOString();
    writeVectorIndexAtomic(paths, {
      version: 1, workspaceRoot: realRoot, embedUrl: embedding.url, embedModel: embedding.model,
      dimensions, indexedAt, files: nextFiles, chunks,
    }, packed);
    return report(indexedAt, dimensions, toEmbedIndices.length);
  }
}

export function inspectWorkspaceSearchIndex(root: string): WorkspaceSearchIndexStatus {
  const realRoot = realpathSync(root);
  const searchConfig = readWorkspaceSearchConfigSync(realRoot);
  const status = inspectVectorIndex(realRoot);
  const active = searchConfig.engine === "auto" && !!searchConfig.embedding;
  const ready = active && status.indexed && status.totalChunks > 0 &&
    status.embedUrl === searchConfig.embedding?.url && status.embedModel === searchConfig.embedding?.model;
  return {
    ...status,
    mode: ready ? "hybrid" : "lexical",
    refreshOnStart: active && searchConfig.refreshOnStart,
    ...(!active ? { nextStep: "pbot search setup" } : !ready || status.lastStartupFailure ? { nextStep: "pbot search index" } : {}),
    configured: Boolean(searchConfig.embedding),
    ...(searchConfig.embedding ? { configEmbedUrl: searchConfig.embedding.url, configEmbedModel: searchConfig.embedding.model } : {}),
  };
}

export function clearWorkspaceSearchIndex(root: string): Promise<{ cacheDir: string; cleared: boolean }> {
  return clearVectorIndex(realpathSync(root));
}

function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) return false;
  return !relPath.split("/").some(seg => seg === "" || seg === "." || seg === "..");
}

function matchesDocPrefix(relPath: string, prefix?: string): boolean {
  if (!prefix) return true;
  if (prefix.endsWith("/")) return relPath.startsWith(prefix);
  return relPath === prefix || relPath.startsWith(prefix + "/");
}

function collectStaleFileKeys(
  realRoot: string,
  meta: VectorIndexMeta,
  wantDocs: boolean,
  wantMessages: boolean,
): { excludeDocs: Set<string>; excludeMessages: Set<string> } {
  const excludeDocs = new Set<string>();
  const excludeMessages = new Set<string>();
  const messageDir = wantMessages ? workspaceMessageFiles(realRoot).directory : "";

  for (const [key, entry] of Object.entries(meta.files)) {
    if (entry.kind === "doc") {
      if (!wantDocs) continue;
      const relPath = key.startsWith("doc:") ? key.slice(4) : key;
      if (!isSafeRelativePath(relPath)) {
        excludeDocs.add(key);
        continue;
      }
      const st = lstatSync(join(realRoot, relPath), { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink() || st.mtimeMs !== entry.mtimeMs || st.size !== entry.size) {
        excludeDocs.add(key);
      }
    } else if (entry.kind === "message") {
      if (!wantMessages) continue;
      const relPath = key.startsWith("msg:") ? key.slice(4) : key;
      if (!isSafeRelativePath(relPath)) {
        excludeMessages.add(key);
        continue;
      }
      const st = lstatSync(join(messageDir, relPath), { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink() || st.mtimeMs !== entry.mtimeMs || st.size !== entry.size) {
        excludeMessages.add(key);
      }
    }
  }

  return { excludeDocs, excludeMessages };
}

/**
 * Compute query embedding once and retrieve fresh, non-stale semantic candidates for both
 * workspace documents and `.pbot/messages/` conversations.
 */
export async function prepareWorkspaceVectorQuery(
  realRoot: string,
  query: string,
  options: { wantDocs: boolean; wantMessages: boolean; bounds: Bounds; host?: string; pathPrefix?: string; signal?: AbortSignal },
): Promise<SemanticQueryCandidates | undefined> {
  if (!options.wantDocs && !options.wantMessages) return undefined;
  const trimmed = query.trim();
  if (!trimmed) return undefined;

  const searchConfig = readWorkspaceSearchConfigSync(realRoot);
  if (searchConfig.engine === "lexical" || !searchConfig.embedding) return undefined;

  const index = readVectorIndex(vectorIndexPaths(realRoot), realRoot);
  if (!index || index.meta.chunks.length === 0 || index.meta.dimensions === 0) return undefined;

  const embedding = searchConfig.embedding;
  if (index.meta.embedUrl !== embedding.url || index.meta.embedModel !== embedding.model) {
    return {
      docs: [],
      messages: [],
      warnings: ["语义索引与当前 search.embedding 配置不一致，已降级为词法搜索；请运行 pbot search index 更新索引。"],
    };
  }

  let queryVector: Float32Array;
  try {
    const vectors = await embedTexts(embedding, [trimmed], {
      timeoutMs: queryEmbedTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    queryVector = vectors[0]!;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      docs: [],
      messages: [],
      warnings: [`语义向量服务不可用，已降级为词法搜索：${reason}`],
    };
  }

  if (queryVector.length !== index.meta.dimensions) {
    return {
      docs: [],
      messages: [],
      warnings: [`语义索引维度与当前模型不匹配（索引 ${index.meta.dimensions}，模型 ${queryVector.length}），已降级为词法搜索；请运行 pbot search index --rebuild 重建。`],
    };
  }

  const { excludeDocs, excludeMessages } = collectStaleFileKeys(
    realRoot,
    index.meta,
    options.wantDocs,
    options.wantMessages,
  );

  const docs: VectorDocCandidate[] = [];
  if (options.wantDocs) {
    const docPrefix = options.pathPrefix;
    const rows = searchVectorRows(index, queryVector, {
      kind: "doc",
      excludeKeys: excludeDocs,
      ...(docPrefix ? { filter: chunk => chunk.kind === "doc" && matchesDocPrefix(chunk.path, docPrefix) } : {}),
      minScore: minVectorCosineScore,
      limit: maxDocVectorCandidates * 3,
    });
    const seenPaths = new Set<string>();
    for (const row of rows) {
      if (row.chunk.kind !== "doc" || seenPaths.has(row.chunk.path)) continue;
      seenPaths.add(row.chunk.path);
      docs.push({
        path: row.chunk.path,
        line: row.chunk.startLine,
        title: row.chunk.title,
        score: Number(row.score.toFixed(4)),
      });
      if (docs.length >= maxDocVectorCandidates) break;
    }
  }

  const messages: VectorMessageCandidate[] = [];
  if (options.wantMessages) {
    const rows = searchVectorRows(index, queryVector, {
      kind: "message",
      excludeKeys: excludeMessages,
      filter: chunk => chunk.kind === "message" && (!options.host || chunk.host === options.host)
        && withinWindow(chunk, options.bounds),
      minScore: minVectorCosineScore,
      limit: maxMessageVectorCandidates * 3,
    });
    const seenExchanges = new Set<string>();
    for (const row of rows) {
      if (row.chunk.kind !== "message") continue;
      const pairKey = `${row.chunk.archiveId}\0${row.chunk.exchangeId}`;
      if (seenExchanges.has(pairKey)) continue;
      seenExchanges.add(pairKey);
      messages.push({
        archiveId: row.chunk.archiveId,
        exchangeId: row.chunk.exchangeId,
        chunk: row.chunk.chunk,
        score: Number(row.score.toFixed(4)),
      });
      if (messages.length >= maxMessageVectorCandidates) break;
    }
  }

  return { docs, messages, warnings: [] };
}
