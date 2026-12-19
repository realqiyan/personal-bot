import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { object } from "../common/json.js";
import { requireThat, validEmbeddingUrl } from "../common/validation.js";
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
  fullCoverage?: boolean;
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
  vectorsCtimeNs?: string;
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
  lockDir: string;
}

export interface VectorIndexStatus {
  unavailable?: boolean;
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

function readLockOwner(lockDir: string): { marker: string; pid?: number } | undefined {
  try {
    const stat = lstatSync(lockDir);
    if (!stat.isDirectory()) return undefined;
    const [marker] = readdirSync(lockDir);
    if (!marker || !/^owner(?:-[a-f0-9-]+)?\.json$/.test(marker)) return undefined;
    const data = readRegularFileNoFollow(join(lockDir, marker));
    if (data) {
      try {
        const owner: unknown = JSON.parse(data.toString("utf8"));
        if (object(owner) && typeof owner.pid === "number") return { marker, pid: owner.pid };
      } catch { /* An interrupted owner record expires with the lock. */ }
    }
    return Date.now() - stat.mtimeMs > staleLockMs ? { marker } : undefined;
  } catch {
    return undefined;
  }
}

/** Publish an already populated directory. POSIX rename cannot replace a
 * non-empty directory. A stale observer may unlink only its exact marker. */
export async function withVectorIndexLock<T>(
  paths: VectorIndexPaths,
  operation: () => Promise<T> | T,
): Promise<T> {
  const { lockDir } = paths;
  ensurePrivateDir(dirname(lockDir));
  const token = randomUUID();
  const staging = lockDir + "." + token;
  const marker = "owner-" + token + ".json";
  mkdirSync(staging, { mode: 0o700 });
  function publish() {
    try { renameSync(staging, lockDir); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return false;
      throw error;
    }
  }
  try {
    writeFileSync(join(staging, marker), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    if (!publish()) {
      const owner = readLockOwner(lockDir);
      if (owner && (!owner.pid || !isProcessAlive(owner.pid))) {
        rmSync(join(lockDir, owner.marker), { force: true });
      }
      if (!publish()) {
        throw Object.assign(new Error("工作区语义索引正在更新中，请稍后再试。"), { code: "PBOT_SEARCH_INDEX_BUSY" });
      }
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  try {
    return await operation();
  } finally {
    unlinkSync(join(lockDir, marker));
    // A new publisher can already own the path. Never recursively remove it.
    try { rmdirSync(lockDir); }
    catch (error) {
      if (!["ENOENT", "EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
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
  if (value.fullCoverage !== undefined && typeof value.fullCoverage !== "boolean") return false;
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
    || !validEmbeddingUrl(value.embedUrl)
    || typeof value.embedModel !== "string"
    || typeof value.dimensions !== "number"
    || !Number.isInteger(value.dimensions)
    || value.dimensions < 0 || !Number.isSafeInteger(value.dimensions)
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

export function vectorDataPath(paths: VectorIndexPaths, meta: VectorIndexMeta): string {
  return join(paths.cacheDir, "vectors-" + meta.vectorsSha256 + ".bin");
}

/** Check the existing checksum with bounded memory when an on-disk file
 * might have been modified since publication. No matrix allocation on idle sync. */
export function verifiedVectorMeta(paths: VectorIndexPaths, root: string): VectorIndexMeta | undefined {
  const meta = readVectorIndexMeta(paths, root);
  if (!meta) return undefined;
  const file = vectorDataPath(paths, meta);
  const data = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!data?.isFile() || data.size !== BigInt(meta.chunks.length * meta.dimensions * 4)) return undefined;
  if (String(data.ctimeNs) === meta.vectorsCtimeNs) return meta;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const hash = createHash("sha256");
    const block = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const length = readSync(fd, block);
      if (!length) break;
      hash.update(block.subarray(0, length));
    }
    return hash.digest("hex") === meta.vectorsSha256 ? meta : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readVectorIndex(paths: VectorIndexPaths, expectedWorkspaceRoot: string): LoadedVectorIndex | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    const meta = readVectorIndexMeta(paths, expectedWorkspaceRoot);
    if (!meta) return undefined;
    const bytes = readRegularFileNoFollow(vectorDataPath(paths, meta));
    // A newer manifest may have retired the previous data file.
    if (!bytes) continue;
    if (bytes.length !== meta.chunks.length * meta.dimensions * 4 ||
      createHash("sha256").update(bytes).digest("hex") !== meta.vectorsSha256) return undefined;
    return { meta, vectors: bufferToFloat32Array(bytes) };
  }
  return undefined;
}

/** Install the immutable matrix first. Publishing meta.json is the only commit point. */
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

  const dataPath = vectorDataPath(paths, validated);
  const tmpVectors = join(paths.cacheDir, `.tmp-vec-${randomUUID()}`);
  const fd = openSync(tmpVectors, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, raw);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpVectors, dataPath);
    syncDirectory(paths.cacheDir);
  } finally {
    try { unlinkSync(tmpVectors); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  validated.vectorsCtimeNs = String(lstatSync(dataPath, { bigint: true }).ctimeNs);
  writeJsonFile(paths.cacheDir, "meta.json", validated, validateVectorIndexMeta);
  // A failed publication can leave an unreferenced matrix. Retire it only
  // after the next successful commit, while still holding the writer lock.
  try {
    for (const name of readdirSync(paths.cacheDir)) {
      if (!/^vectors(?:-[0-9a-f]{64})?\.bin$/.test(name)) continue;
      const file = join(paths.cacheDir, name);
      if (file !== dataPath) unlinkSync(file);
    }
  } catch { /* Cache housekeeping is best effort. */ }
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
  try { return inspectCache(paths, realRoot); }
  catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error;
    return {
      cacheDir: paths.cacheDir, unavailable: true, refreshing: false, exists: false, indexed: false,
      dimensions: 0, docsFiles: 0, messageFiles: 0, totalChunks: 0, bytes: 0,
    };
  }
}

function inspectCache(paths: VectorIndexPaths, realRoot: string): VectorIndexStatus {
  const meta = verifiedVectorMeta(paths, realRoot);
  const owner = readLockOwner(paths.lockDir);
  const failure = lstatSync(join(paths.cacheDir, "startup-failure.json"), { throwIfNoEntry: false });
  const vecStat = meta && lstatSync(vectorDataPath(paths, meta), { throwIfNoEntry: false });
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
