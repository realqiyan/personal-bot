import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { object } from "../common/json.js";
import { requireThat } from "../common/validation.js";
import { formatYaml } from "../common/yaml.js";
import type { MessageArchive, MessageExchange } from "../model/message.js";
import { writeJsonFile } from "./atomic-json.js";

const manifestVersion = 1;
const assistantChunkChars = 2_500;
const maxAssistantChunks = 6;
const staleLockMs = 60_000;
const yearPattern = /^\d{4}$/;
const monthPattern = /^(?:0[1-9]|1[0-2])$/;

export interface ProjectedDocMeta {
  archiveId: string;
  exchangeId: string;
  chunk: number;
}

export interface ProjectedFileMeta {
  mtimeMs: number;
  size: number;
  archiveId: string;
  docPaths: string[];
}

export interface MessageSearchCacheManifest {
  version: number;
  workspaceRoot: string;
  indexedAt?: string;
  embedded?: boolean;
  embedModel?: string;
  files: Record<string, ProjectedFileMeta>;
  docs: Record<string, ProjectedDocMeta>;
}

export interface MessageSearchCachePaths {
  cacheDir: string;
  docsDir: string;
  xdgConfigDir: string;
  xdgCacheDir: string;
  qmdConfigFile: string;
  qmdSqliteFile: string;
  manifestFile: string;
  lockDir: string;
}

export interface MessageSearchCacheStatus {
  cacheDir: string;
  exists: boolean;
  indexed: boolean;
  embedded: boolean;
  indexedAt?: string;
  embedModel?: string;
  fileCount: number;
  docCount: number;
  sqliteBytes: number;
}

export interface ArchiveProjectionInput {
  relPath: string;
  mtimeMs: number;
  size: number;
  archive: MessageArchive;
}

export interface ProjectionSyncReport {
  changedFiles: number;
  removedFiles: number;
  totalDocs: number;
  manifest: MessageSearchCacheManifest;
}

export interface MessageCacheStaleness {
  staleFiles: string[];
  staleArchiveIds: Set<string>;
  deletedArchiveIds: Set<string>;
}

function workspaceCacheHash(realRoot: string): string {
  return createHash("sha256").update(realRoot).digest("hex").slice(0, 16);
}

/** Resolve the isolated out-of-repo cache directory for a workspace's derived message search index. */
export function messageSearchCachePaths(realRoot: string): MessageSearchCachePaths {
  const hash = workspaceCacheHash(realRoot);
  const overrideBase = process.env.PBOT_SEARCH_CACHE_DIR?.trim();
  const base = overrideBase
    ? resolve(overrideBase)
    : join(process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"), "pbot", "search");
  const cacheDir = join(base, hash);
  const docsDir = join(cacheDir, "docs");
  const xdgConfigDir = join(cacheDir, "xdg-config");
  const xdgCacheDir = join(cacheDir, "xdg-cache");
  return {
    cacheDir,
    docsDir,
    xdgConfigDir,
    xdgCacheDir,
    qmdConfigFile: join(xdgConfigDir, "qmd", "index.yml"),
    qmdSqliteFile: join(xdgCacheDir, "qmd", "index.sqlite"),
    manifestFile: join(cacheDir, "manifest.json"),
    lockDir: join(base, `.lock-${hash}`),
  };
}

function ensurePrivateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockOwner(lockDir: string): { pid?: unknown; startedAt?: unknown; token?: unknown } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as unknown;
    return object(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function tryReclaimStaleLock(lockDir: string): boolean {
  const stat = lstatSync(lockDir, { throwIfNoEntry: false });
  if (!stat) return true;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  const ageMs = Date.now() - stat.mtimeMs;
  const owner = readLockOwner(lockDir);
  let stale = false;
  if (owner) {
    if (typeof owner.pid === "number") {
      if (isProcessAlive(owner.pid)) return false;
      stale = true;
    } else if (typeof owner.startedAt === "number") {
      stale = Date.now() - owner.startedAt > staleLockMs;
    } else {
      stale = ageMs > staleLockMs;
    }
  } else {
    stale = ageMs > staleLockMs;
  }
  if (!stale) return false;
  const reclaimed = `${lockDir}.stale-${randomUUID().slice(0, 8)}`;
  try { renameSync(lockDir, reclaimed); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  try { rmSync(reclaimed, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
  return true;
}

/** Exclusive directory lock serializing message index sync and clear operations per workspace. */
export async function withSearchCacheLock<T>(
  paths: MessageSearchCachePaths,
  operation: () => Promise<T> | T,
): Promise<T> {
  ensurePrivateDir(dirname(paths.lockDir));
  const token = randomUUID();
  const acquire = () => { mkdirSync(paths.lockDir, { mode: 0o700 }); };
  try {
    acquire();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!tryReclaimStaleLock(paths.lockDir)) {
      throw Object.assign(new Error("消息搜索索引正在更新中，请稍后再试。"), { code: "PBOT_SEARCH_INDEX_BUSY" });
    }
    try {
      acquire();
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === "EEXIST") {
        throw Object.assign(new Error("消息搜索索引正在更新中，请稍后再试。"), { code: "PBOT_SEARCH_INDEX_BUSY" });
      }
      throw retryError;
    }
  }
  try {
    try {
      writeFileSync(join(paths.lockDir, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }), { mode: 0o600 });
    } catch { /* Lock directory already grants mutual exclusion. */ }
    return await operation();
  } finally {
    const owner = readLockOwner(paths.lockDir);
    if (!owner || owner.token === token) {
      rmSync(paths.lockDir, { recursive: true, force: true });
    }
  }
}

function validateManifest(value: unknown): MessageSearchCacheManifest {
  if (!object(value) || value.version !== manifestVersion || typeof value.workspaceRoot !== "string") {
    throw new Error("无效的消息索引清单。");
  }
  if (!object(value.files) || !object(value.docs)) {
    throw new Error("无效的消息索引清单映射。");
  }
  return value as unknown as MessageSearchCacheManifest;
}

export function readSearchCacheManifest(
  paths: MessageSearchCachePaths,
  expectedWorkspaceRoot?: string,
): MessageSearchCacheManifest | undefined {
  let raw: string;
  try { raw = readFileSync(paths.manifestFile, "utf8"); }
  catch { return undefined; }
  try {
    const manifest = validateManifest(JSON.parse(raw));
    if (expectedWorkspaceRoot !== undefined && manifest.workspaceRoot !== expectedWorkspaceRoot) {
      return undefined;
    }
    return manifest;
  } catch {
    return undefined;
  }
}

export function writeSearchCacheManifest(paths: MessageSearchCachePaths, manifest: MessageSearchCacheManifest): void {
  ensurePrivateDir(paths.cacheDir);
  writeJsonFile(paths.cacheDir, "manifest.json", manifest, validateManifest);
}

/** Ensure the isolated qmd config points strictly to this workspace's derived docsDir and inherits user model settings. */
export function writeIsolatedQmdConfig(paths: MessageSearchCachePaths, models?: Record<string, unknown>): void {
  ensurePrivateDir(dirname(paths.qmdConfigFile));
  ensurePrivateDir(paths.docsDir);
  ensurePrivateDir(paths.xdgCacheDir);
  const configObj: Record<string, unknown> = {
    collections: {
      messages: {
        path: paths.docsDir,
        pattern: "**/*.md",
      },
    },
    ...(models && Object.keys(models).length > 0 ? { models } : {}),
  };
  writeFileSync(paths.qmdConfigFile, formatYaml(configObj), { mode: 0o600 });
}

export function removeIsolatedQmdSqlite(paths: MessageSearchCachePaths): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { rmSync(paths.qmdSqliteFile + suffix, { force: true }); } catch { /* Best-effort cleanup. */ }
  }
}

function compactTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > 80 ? cleaned.slice(0, 79) + "…" : cleaned;
}

function safeInsideDir(baseDir: string, relPath: string): string | undefined {
  const base = resolve(baseDir);
  const target = resolve(base, relPath);
  if (!target.startsWith(base + sep)) return undefined;
  return target;
}

function exchangeProjectionDocs(
  archive: MessageArchive,
  exchange: MessageExchange & { id: string },
): { relDocPath: string; content: string; chunk: number }[] {
  const stem = createHash("sha256").update(exchange.id).digest("hex").slice(0, 16);
  const title = archive.name.trim()
    || compactTitle(exchange.inputs.find(item => item.trim()) ?? archive.id);
  const userText = exchange.inputs.filter(item => item.trim()).join("\n\n").trim();
  const assistantText = (exchange.assistant ?? "").trim();

  const headerLines = [
    `# ${title}`,
    "",
    `host: ${archive.host} | time: ${exchange.from || exchange.to || "unknown"} | completed: ${exchange.completed}`,
    "",
  ];

  const docs: { relDocPath: string; content: string; chunk: number }[] = [];

  const primaryParts = [...headerLines];
  if (userText) {
    primaryParts.push("## User", "", userText, "");
  }
  if (assistantText) {
    const firstSlice = assistantText.slice(0, assistantChunkChars);
    primaryParts.push("## Assistant", "", firstSlice, "");
  }
  docs.push({
    relDocPath: `${archive.id}/${stem}.md`,
    content: primaryParts.join("\n"),
    chunk: 0,
  });

  if (assistantText.length > assistantChunkChars) {
    let offset = assistantChunkChars;
    let chunk = 1;
    while (offset < assistantText.length && chunk < maxAssistantChunks) {
      const slice = assistantText.slice(offset, offset + assistantChunkChars);
      const chunkParts = [
        ...headerLines,
        ...(userText ? ["## User (Context)", "", compactTitle(userText), ""] : []),
        `## Assistant (Part ${chunk + 1})`,
        "",
        slice,
        "",
      ];
      docs.push({
        relDocPath: `${archive.id}/${stem}-c${chunk + 1}.md`,
        content: chunkParts.join("\n"),
        chunk,
      });
      offset += assistantChunkChars;
      chunk++;
    }
  }

  return docs;
}

function removeProjectedDocs(paths: MessageSearchCachePaths, docPaths: readonly string[]) {
  const base = resolve(paths.docsDir);
  const dirs = new Set<string>();
  for (const relDoc of docPaths) {
    const abs = safeInsideDir(base, relDoc);
    if (!abs) continue;
    try { rmSync(abs, { force: true }); } catch { /* Best-effort cleanup. */ }
    dirs.add(dirname(abs));
  }
  for (const dir of dirs) {
    if (dir === base || !dir.startsWith(base + sep)) continue;
    try {
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    } catch { /* Directory already removed or non-empty. */ }
  }
}

/**
 * Incrementally project workspace `.pbot/messages/` YAML archives into isolated out-of-repo Markdown chunks.
 * Returns the prepared manifest in memory without committing `manifest.json` until `qmd update` succeeds.
 */
export function syncMessageProjections(
  realRoot: string,
  paths: MessageSearchCachePaths,
  inputs: readonly ArchiveProjectionInput[],
  rebuild = false,
): ProjectionSyncReport {
  if (rebuild) {
    try { rmSync(paths.docsDir, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
    removeIsolatedQmdSqlite(paths);
  }
  ensurePrivateDir(paths.cacheDir);
  ensurePrivateDir(paths.docsDir);

  const prev = rebuild ? undefined : readSearchCacheManifest(paths, realRoot);
  const nextFiles: Record<string, ProjectedFileMeta> = {};
  const nextDocs: Record<string, ProjectedDocMeta> = {};

  const currentRelPaths = new Set(inputs.map(item => item.relPath));
  let changedFiles = 0;
  let removedFiles = 0;

  if (prev) {
    for (const [relPath, meta] of Object.entries(prev.files)) {
      if (!currentRelPaths.has(relPath)) {
        removeProjectedDocs(paths, meta.docPaths);
        removedFiles++;
      }
    }
  }

  for (const input of inputs) {
    const existing = prev?.files[input.relPath];
    if (
      existing &&
      existing.mtimeMs === input.mtimeMs &&
      existing.size === input.size &&
      existing.archiveId === input.archive.id
    ) {
      nextFiles[input.relPath] = existing;
      for (const docPath of existing.docPaths) {
        const docMeta = prev?.docs[docPath];
        if (docMeta) nextDocs[docPath] = docMeta;
      }
      continue;
    }

    if (existing) {
      removeProjectedDocs(paths, existing.docPaths);
    }
    changedFiles++;
    const archiveDir = safeInsideDir(paths.docsDir, input.archive.id);
    requireThat(archiveDir, `无效的归档目录标识：${input.archive.id}`);
    ensurePrivateDir(archiveDir);

    const docPaths: string[] = [];
    for (const exchange of input.archive.exchanges) {
      const projected = exchangeProjectionDocs(input.archive, exchange);
      for (const doc of projected) {
        const target = safeInsideDir(paths.docsDir, doc.relDocPath);
        requireThat(target, `无效的投影文件路径：${doc.relDocPath}`);
        const st = lstatSync(target, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) rmSync(target, { force: true });
        writeFileSync(target, doc.content, { mode: 0o600 });
        docPaths.push(doc.relDocPath);
        nextDocs[doc.relDocPath] = {
          archiveId: input.archive.id,
          exchangeId: exchange.id,
          chunk: doc.chunk,
        };
      }
    }
    nextFiles[input.relPath] = {
      mtimeMs: input.mtimeMs,
      size: input.size,
      archiveId: input.archive.id,
      docPaths,
    };
  }

  const manifest: MessageSearchCacheManifest = {
    version: manifestVersion,
    workspaceRoot: realRoot,
    ...(prev?.indexedAt ? { indexedAt: prev.indexedAt } : {}),
    ...(prev?.embedded !== undefined ? { embedded: prev.embedded } : {}),
    ...(prev?.embedModel ? { embedModel: prev.embedModel } : {}),
    files: nextFiles,
    docs: nextDocs,
  };
  return {
    changedFiles,
    removedFiles,
    totalDocs: Object.keys(nextDocs).length,
    manifest,
  };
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

/** Fast stat-only watermark check (<2ms on hundreds of archives) to identify hot-tail modified or deleted YAML files. */
export function inspectMessageCacheStaleness(
  messageDir: string,
  manifest: MessageSearchCacheManifest,
): MessageCacheStaleness {
  const diskStats = listMessageYamlStats(messageDir);
  const staleFiles: string[] = [];
  const staleArchiveIds = new Set<string>();
  const deletedArchiveIds = new Set<string>();

  for (const [relPath, stat] of diskStats) {
    const recorded = manifest.files[relPath];
    if (!recorded) {
      staleFiles.push(relPath);
    } else if (recorded.mtimeMs !== stat.mtimeMs || recorded.size !== stat.size) {
      staleFiles.push(relPath);
      staleArchiveIds.add(recorded.archiveId);
    }
  }

  for (const [relPath, recorded] of Object.entries(manifest.files)) {
    if (!diskStats.has(relPath)) {
      deletedArchiveIds.add(recorded.archiveId);
    }
  }

  return { staleFiles, staleArchiveIds, deletedArchiveIds };
}

export function inspectMessageSearchCache(realRoot: string): MessageSearchCacheStatus {
  const paths = messageSearchCachePaths(realRoot);
  const manifest = readSearchCacheManifest(paths, realRoot);
  const sqliteStat = lstatSync(paths.qmdSqliteFile, { throwIfNoEntry: false });
  const sqliteBytes = sqliteStat?.isFile() ? sqliteStat.size : 0;
  const exists = Boolean(manifest || sqliteStat);
  return {
    cacheDir: paths.cacheDir,
    exists,
    indexed: Boolean(manifest?.indexedAt && sqliteBytes > 0),
    embedded: Boolean(manifest?.indexedAt && sqliteBytes > 0 && manifest.embedded),
    ...(manifest?.indexedAt ? { indexedAt: manifest.indexedAt } : {}),
    ...(manifest?.embedModel ? { embedModel: manifest.embedModel } : {}),
    fileCount: manifest ? Object.keys(manifest.files).length : 0,
    docCount: manifest ? Object.keys(manifest.docs).length : 0,
    sqliteBytes,
  };
}

/** Remove all derived message search projections and SQLite index for this workspace without touching original YAML archives. */
export function clearMessageSearchCache(realRoot: string): Promise<{ cacheDir: string; cleared: boolean }> {
  const paths = messageSearchCachePaths(realRoot);
  return withSearchCacheLock(paths, () => {
    const existed = Boolean(lstatSync(paths.cacheDir, { throwIfNoEntry: false }));
    if (existed) {
      rmSync(paths.cacheDir, { recursive: true, force: true });
    }
    return { cacheDir: paths.cacheDir, cleared: existed };
  });
}
