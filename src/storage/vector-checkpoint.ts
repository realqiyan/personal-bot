import { createHash } from "node:crypto";
import {
  closeSync, constants, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { object } from "../common/json.js";
import { requireThat } from "../common/validation.js";
import { internalPath, readJsonFile, syncDirectory, writeJsonFile } from "./atomic-json.js";

export interface VectorProgress {
  /** The published snapshot that a confirmed rebuild is replacing. */
  rebuildFrom?: string;
  totalChunks: number;
  completedChunks: number;
  resumedChunks: number;
  embeddedChunks: number;
  elapsedMs: number;
  estimatedRemainingMs?: number;
}

const progressFile = "progress.json";
const checkpointFile = "checkpoint.bin";

function checkpointScope(root: string, url: string, model: string): string {
  return createHash("sha256").update(JSON.stringify([root, url, model])).digest("hex");
}

export function readVectorProgress(dir: string, root: string, url: string, model: string): VectorProgress | undefined {
  try {
    return readJsonFile(dir, progressFile, value => {
      if (!object(value) || value.scope !== checkpointScope(root, url, model)) return undefined;
      const { totalChunks, completedChunks, resumedChunks, embeddedChunks, elapsedMs, estimatedRemainingMs } = value;
      const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
      if (!count(totalChunks) || !count(completedChunks) || !count(resumedChunks) || !count(embeddedChunks)
        || !count(elapsedMs) || completedChunks > totalChunks || resumedChunks + embeddedChunks > completedChunks) return undefined;
      return { totalChunks, completedChunks, resumedChunks, embeddedChunks, elapsedMs,
        ...(typeof value.rebuildFrom === "string" ? { rebuildFrom: value.rebuildFrom } : {}),
        ...(count(estimatedRemainingMs) ? { estimatedRemainingMs } : {}) };
    });
  } catch { return undefined; }
}

export function clearVectorCheckpoint(dir: string): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of [checkpointFile, progressFile]) rmSync(join(dir, name), { force: true });
}

// Each batch is two uint32s (count, dimensions), followed by (96-bit content hash,
// Float32 row) pairs and a SHA-256 digest bound to the workspace and provider.
const hashBytes = 12;
const digestBytes = 32;

/** Only the index lock owner opens this append log. Searches read the published matrix. */
export function openVectorCheckpoint(dir: string, root: string, url: string, model: string, dimensions: number) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scope = checkpointScope(root, url, model);
  const digest = (data: Buffer) => createHash("sha256").update(scope).update(data).digest();
  const fd = openSync(internalPath(dir, checkpointFile),
    constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const rows = new Map<string, Float32Array>();
  let pos = 0;
  try {
    const bytes = readFileSync(fd);
    while (pos + 8 <= bytes.length) {
      const count = bytes.readUInt32LE(pos);
      const dim = bytes.readUInt32LE(pos + 4);
      if (!count || !dim || (dimensions && dimensions !== dim)) break;
      const end = pos + 8 + count * (hashBytes + dim * 4);
      if (end + digestBytes > bytes.length ||
        !digest(bytes.subarray(pos, end)).equals(bytes.subarray(end, end + digestBytes))) break;
      dimensions = dim;
      for (let p = pos + 8; p < end; p += hashBytes + dim * 4) {
        rows.set(bytes.toString("hex", p, p + hashBytes), new Float32Array(bytes.buffer, bytes.byteOffset + p + hashBytes, dim));
      }
      pos = end + digestBytes;
    }
    if (pos !== bytes.length) ftruncateSync(fd, pos);
    syncDirectory(dir);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return {
    rows,
    // A partial refresh published its own batches but skipped some older rows.
    // Keep the original prefix without accumulating later refreshes in the log.
    retainPrevious() {
      ftruncateSync(fd, pos);
      rmSync(join(dir, progressFile), { force: true });
    },
    progress(value: VectorProgress) {
      writeJsonFile(dir, progressFile, { scope, ...value }, data => data);
    },
    append(hashes: string[], vectors: Float32Array[]) {
      dimensions ||= vectors[0]!.length;
      const stride = hashBytes + dimensions * 4;
      const batch = Buffer.alloc(8 + vectors.length * stride);
      batch.writeUInt32LE(vectors.length);
      batch.writeUInt32LE(dimensions, 4);
      for (const [i, vector] of vectors.entries()) {
        requireThat(vector.length === dimensions, "向量维度不一致，请使用 --rebuild 重建索引。");
        const offset = 8 + i * stride;
        requireThat(batch.write(hashes[i]!, offset, hashBytes, "hex") === hashBytes, "分块摘要无效。");
        Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).copy(batch, offset + hashBytes);
      }
      writeFileSync(fd, Buffer.concat([batch, digest(batch)]));
      fsyncSync(fd);
    },
    close() { closeSync(fd); },
  };
}
