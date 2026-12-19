import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { object } from "../common/json.js";
import { requireThat } from "../common/validation.js";
import { syncDirectory, writeJsonFile } from "./atomic-json.js";

const indexVersion = 1;
const staleLockMs = 60_000;

export type VectorChunkMeta =
  | {
    kind: "doc";
    key: string;
    path: string;
    startLine: number;
    title: string;
    contentHash: string;
  }
  | {
    kind: "message";
    key: string;
    relPath: string;
    archiveId: string;
    exchangeId: string;
    host: string;
    from: string;
    to: string;
    chunk: number;
    contentHash: string;
  };

export interface VectorFileEntry {
  kind: "doc" | "message";
  mtimeMs: number;
  size: number;
  archiveId?: string;
  chunkIndices: number[];
}

export interface VectorIndexMeta {
  version: number;
  workspaceRoot: string;
  embedUrl: string;
  embedModel: string;
  dimensions: number;
  vectorsSha256: string;
  indexedAt: string;
  files: Record<string, VectorFileEntry>;
  chunks: VectorChunkMeta[];
}

export interface LoadedVectorIndex {
  meta: VectorIndexMeta;
  vectors: Float32Array;
}

export interface VectorIndexPaths {
  cacheDir: string;
  metaFile: string;
  vectorsFile: string;
  lockDir: string;
}

export interface VectorIndexStatus {
  refreshing: boolean;
  lastStartupFailure?: string;
  cacheDir: string;
  exists: boolean;
  indexed: boolean;
  indexedAt?: string;
  embedUrl?: string;
  embedModel?: string;
  dimensions: number;
  docsFiles: number;
  messageFiles: number;
  totalChunks: number;
  bytes: number;
}

export interface VectorSearchRow {
  index: number;
  chunk: VectorChunkMeta;
  score: number;
}

function workspaceCacheHash(realRoot: string): string {
  return createHash("sha256").update(realRoot).digest("hex").slice(0, 16);
}

/** Resolve the isolated out-of-repo vector cache directory for a workspace. */
export function vectorIndexPaths(realRoot: string): VectorIndexPaths {
  const hash = workspaceCacheHash(realRoot);
  const overrideBase = process.env.PBOT_SEARCH_CACHE_DIR?.trim();
  const base = overrideBase
    ? resolve(overrideBase)
    : join(process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"), "pbot", "vectors");
  const cacheDir = join(base, hash);
  return {
    cacheDir,
    metaFile: join(cacheDir, "meta.json"),
    vectorsFile: join(cacheDir, "vectors.bin"),
    lockDir: join(base, `.lock-${hash}`),
  };
}

function ensurePrivateDir(dir: string): void {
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

/** Exclusive directory lock serializing vector index sync and clear operations per workspace. */
export async function withVectorIndexLock<T>(
  paths: VectorIndexPaths,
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
      throw Object.assign(new Error("工作区语义索引正在更新中，请稍后再试。"), { code: "PBOT_SEARCH_INDEX_BUSY" });
    }
    try {
      acquire();
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === "EEXIST") {
        throw Object.assign(new Error("工作区语义索引正在更新中，请稍后再试。"), { code: "PBOT_SEARCH_INDEX_BUSY" });
      }
      throw retryError;
    }
  }
  try {
    try {
      writeFileSync(
        join(paths.lockDir, "owner.json"),
        JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }),
        { mode: 0o600 },
      );
    } catch { /* Lock directory already grants mutual exclusion. */ }
    return await operation();
  } finally {
    const owner = readLockOwner(paths.lockDir);
    if (!owner || owner.token === token) {
      rmSync(paths.lockDir, { recursive: true, force: true });
    }
  }
}

function isChunkMeta(value: unknown): value is VectorChunkMeta {
  if (!object(value) || typeof value.key !== "string" || typeof value.contentHash !== "string") return false;
  if (value.kind === "doc") {
    return typeof value.path === "string"
      && typeof value.startLine === "number" && Number.isInteger(value.startLine) && value.startLine >= 1
      && typeof value.title === "string";
  }
  if (value.kind === "message") {
    return typeof value.relPath === "string"
      && typeof value.archiveId === "string"
      && typeof value.exchangeId === "string"
      && typeof value.host === "string" && typeof value.from === "string" && typeof value.to === "string"
      && typeof value.chunk === "number" && Number.isInteger(value.chunk) && value.chunk >= 0;
  }
  return false;
}

function isFileEntry(value: unknown, chunkCount: number): value is VectorFileEntry {
  if (!object(value)) return false;
  if (value.kind !== "doc" && value.kind !== "message") return false;
  if (typeof value.mtimeMs !== "number" || !Number.isFinite(value.mtimeMs)) return false;
  if (typeof value.size !== "number" || !Number.isInteger(value.size) || value.size < 0) return false;
  if (value.archiveId !== undefined && typeof value.archiveId !== "string") return false;
  if (!Array.isArray(value.chunkIndices)) return false;
  for (const idx of value.chunkIndices) {
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= chunkCount) return false;
  }
  return true;
}

function validateVectorIndexMeta(value: unknown): VectorIndexMeta {
  if (
    !object(value)
    || value.version !== indexVersion
    || typeof value.workspaceRoot !== "string"
    || typeof value.embedUrl !== "string"
    || typeof value.embedModel !== "string"
    || typeof value.dimensions !== "number"
    || !Number.isInteger(value.dimensions)
    || value.dimensions < 0
    || typeof value.vectorsSha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(value.vectorsSha256)
    || typeof value.indexedAt !== "string"
    || !object(value.files)
    || !Array.isArray(value.chunks)
  ) {
    throw new Error("无效的向量索引元数据。");
  }
  if (value.chunks.length > 0 && value.dimensions === 0) {
    throw new Error("向量索引维度无效。");
  }
  for (const chunk of value.chunks) {
    if (!isChunkMeta(chunk)) throw new Error("向量索引分片元数据无效。");
  }
  for (const entry of Object.values(value.files)) {
    if (!isFileEntry(entry, value.chunks.length)) throw new Error("向量索引文件元数据无效。");
  }
  return value as unknown as VectorIndexMeta;
}

function readRegularFileNoFollow(filePath: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    return readFileSync(fd);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function readVectorIndexMeta(
  paths: VectorIndexPaths,
  expectedWorkspaceRoot?: string,
): VectorIndexMeta | undefined {
  const buf = readRegularFileNoFollow(paths.metaFile);
  if (!buf) return undefined;
  try {
    const meta = validateVectorIndexMeta(JSON.parse(buf.toString("utf8")));
    if (expectedWorkspaceRoot !== undefined && meta.workspaceRoot !== expectedWorkspaceRoot) {
      return undefined;
    }
    return meta;
  } catch {
    return undefined;
  }
}

function bufferToFloat32Array(buf: Buffer): Float32Array {
  if (buf.byteLength === 0) return new Float32Array(0);
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  }
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(copy);
}

/** Read and integrity-check both `meta.json` and `vectors.bin` for a workspace. */
export function readVectorIndex(
  paths: VectorIndexPaths,
  expectedWorkspaceRoot: string,
): LoadedVectorIndex | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    const statBefore = lstatSync(paths.metaFile, { throwIfNoEntry: false });
    if (!statBefore || !statBefore.isFile() || statBefore.isSymbolicLink()) return undefined;
    const meta = readVectorIndexMeta(paths, expectedWorkspaceRoot);
    if (!meta) return undefined;

    const vecBuf = readRegularFileNoFollow(paths.vectorsFile);
    if (!vecBuf) return undefined;

    const statAfter = lstatSync(paths.metaFile, { throwIfNoEntry: false });
    if (
      !statAfter
      || statAfter.ino !== statBefore.ino
      || statAfter.mtimeMs !== statBefore.mtimeMs
      || statAfter.size !== statBefore.size
    ) {
      // A concurrent index update replaced meta.json while we were reading vectors.bin; retry once.
      continue;
    }

    const expectedBytes = meta.chunks.length * meta.dimensions * 4;
    if (vecBuf.byteLength !== expectedBytes) continue;
    const actualSha = createHash("sha256").update(vecBuf).digest("hex");
    if (actualSha !== meta.vectorsSha256) {
      // A concurrent sync may have renamed vectors.bin before meta.json; retry once.
      continue;
    }
    return { meta, vectors: bufferToFloat32Array(vecBuf) };
  }
  return undefined;
}

/**
 * Atomically persist `vectors.bin` first and `meta.json` second so an interrupted write never
 * leaves a manifest pointing to missing or truncated binary vectors.
 */
export function writeVectorIndexAtomic(
  paths: VectorIndexPaths,
  meta: Omit<VectorIndexMeta, "vectorsSha256"> & { vectorsSha256?: string },
  vectors: Float32Array,
): void {
  const raw = Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength);
  const vectorsSha256 = createHash("sha256").update(raw).digest("hex");
  const validated = validateVectorIndexMeta({ ...meta, vectorsSha256 });
  requireThat(
    vectors.length === validated.chunks.length * validated.dimensions,
    "向量矩阵长度与元数据分片数量不匹配。",
  );
  ensurePrivateDir(paths.cacheDir);

  const tmpVectors = join(paths.cacheDir, `.tmp-vec-${randomUUID()}`);
  const fd = openSync(tmpVectors, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, raw);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const existing = lstatSync(paths.vectorsFile, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) rmSync(paths.vectorsFile, { force: true });
    renameSync(tmpVectors, paths.vectorsFile);
    syncDirectory(paths.cacheDir);
  } finally {
    try { unlinkSync(tmpVectors); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  writeJsonFile(paths.cacheDir, "meta.json", validated, validateVectorIndexMeta);
}

/** Exhaustive dot-product scan over L2-normalized Float32 vectors (~4ms for 1,500 x 2560). */
export function searchVectorRows(
  index: LoadedVectorIndex,
  queryVector: Float32Array,
  options: {
    kind: "doc" | "message";
    excludeKeys?: ReadonlySet<string>;
    filter?: (chunk: VectorChunkMeta) => boolean;
    minScore?: number;
    limit: number;
  },
): VectorSearchRow[] {
  const { chunks, dimensions } = index.meta;
  const { vectors } = index;
  if (dimensions <= 0 || queryVector.length !== dimensions || chunks.length === 0 || options.limit <= 0) {
    return [];
  }

  const minScore = options.minScore ?? 0;
  const exclude = options.excludeKeys;
  const filter = options.filter;
  const rows: VectorSearchRow[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (chunk.kind !== options.kind) continue;
    if (exclude?.has(chunk.key)) continue;
    if (filter && !filter(chunk)) continue;
    const base = i * dimensions;
    let dot = 0;
    for (let d = 0; d < dimensions; d++) {
      dot += vectors[base + d]! * queryVector[d]!;
    }
    if (dot >= minScore) {
      rows.push({ index: i, chunk, score: dot });
    }
  }

  rows.sort((a, b) => b.score - a.score || a.index - b.index);
  return rows.slice(0, options.limit);
}

/** Only store the failure time. Provider errors can contain private inputs or credentials. */
export function recordIndexFailure(paths: VectorIndexPaths, failed: boolean): void {
  const file = "startup-failure.json";
  if (failed) {
    ensurePrivateDir(paths.cacheDir);
    writeJsonFile(paths.cacheDir, file, { at: new Date().toISOString() }, value => value);
  } else {
    rmSync(join(paths.cacheDir, file), { force: true });
  }
}

export function inspectVectorIndex(realRoot: string): VectorIndexStatus {
  const paths = vectorIndexPaths(realRoot);
  const meta = readVectorIndexMeta(paths, realRoot);
  const owner = readLockOwner(paths.lockDir);
  const failure = lstatSync(join(paths.cacheDir, "startup-failure.json"), { throwIfNoEntry: false });
  const vecStat = lstatSync(paths.vectorsFile, { throwIfNoEntry: false });
  const metaStat = lstatSync(paths.metaFile, { throwIfNoEntry: false });
  const vecBytes = vecStat?.isFile() && !vecStat.isSymbolicLink() ? vecStat.size : 0;
  const metaBytes = metaStat?.isFile() && !metaStat.isSymbolicLink() ? metaStat.size : 0;
  const validVectors = Boolean(
    meta
    && vecStat?.isFile()
    && !vecStat.isSymbolicLink()
    && vecBytes === meta.chunks.length * meta.dimensions * 4,
  );

  let docsFiles = 0;
  let messageFiles = 0;
  if (meta) {
    for (const entry of Object.values(meta.files)) {
      if (entry.kind === "doc") docsFiles++;
      else if (entry.kind === "message") messageFiles++;
    }
  }

  return {
    refreshing: typeof owner?.pid === "number" && isProcessAlive(owner.pid),
    ...(failure?.isFile() ? { lastStartupFailure: failure.mtime.toISOString() } : {}),
    cacheDir: paths.cacheDir,
    exists: Boolean(metaStat || vecStat),
    indexed: validVectors,
    ...(meta?.indexedAt ? { indexedAt: meta.indexedAt } : {}),
    ...(meta?.embedUrl ? { embedUrl: meta.embedUrl } : {}),
    ...(meta?.embedModel ? { embedModel: meta.embedModel } : {}),
    dimensions: meta?.dimensions ?? 0,
    docsFiles,
    messageFiles,
    totalChunks: meta?.chunks.length ?? 0,
    bytes: vecBytes + metaBytes,
  };
}

/** Remove all derived vector cache files for this workspace without touching workspace sources. */
export function clearVectorIndex(realRoot: string): Promise<{ cacheDir: string; cleared: boolean }> {
  const paths = vectorIndexPaths(realRoot);
  return withVectorIndexLock(paths, () => {
    const existed = Boolean(lstatSync(paths.cacheDir, { throwIfNoEntry: false }));
    if (existed) {
      rmSync(paths.cacheDir, { recursive: true, force: true });
    }
    return { cacheDir: paths.cacheDir, cleared: existed };
  });
}
