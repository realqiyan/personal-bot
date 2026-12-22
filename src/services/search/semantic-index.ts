import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import type { MessageArchive } from "../../model/message.js";
import type {
  SemanticQueryCandidates,
  VectorDocCandidate,
  VectorMessageCandidate,
} from "../../model/search.js";
import type { ResolvedWorkspaceSearchConfig, WorkspaceEmbeddingConfig } from "../../model/workspace-config.js";
import {
  clearVectorCheckpoint, openVectorCheckpoint, readVectorProgress, type VectorProgress,
} from "../../storage/vector-checkpoint.js";
import {
  clearVectorIndex,
  inspectVectorIndex,
  readVectorIndex,
  readVectorIndexMeta,
  recordIndexFailure,
  searchVectorRows,
  vectorIndexPaths,
  verifiedVectorMeta,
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
import { withinWindow, type Bounds } from "../messages/message-window.js";
import { extractDocTitle } from "./docs-search.js";
import { documentScope, listWorkspaceDocRelPaths, readBoundedDocFile } from "./document-files.js";

const embedBatchSize = 16;
const queryEmbedTimeoutMs = 15_000;
const indexEmbedTimeoutMs = 120_000;
const docChunkMaxChars = 1_500;
const docChunkOverlapChars = 150;
const messageChunkChars = 1_800;
const messageChunkOverlapChars = 150;
const minVectorCosineScore = 0.25;
const maxDocVectorCandidates = 30;
const maxMessageVectorCandidates = 60;
export interface WorkspaceSearchIndexStatus extends VectorIndexStatus {
  progress?: VectorProgress;
  configured: boolean;
  refreshOnStart: boolean;
  mode: "disabled" | "lexical" | "hybrid";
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
  resumedChunks: number;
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

function messageTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > 80 ? cleaned.slice(0, 79) + "…" : cleaned;
}

function documentHeaderPath(path: string): string {
  const clean = path.replace(/[\r\n]/g, " ");
  if (clean.length <= 512) return clean;
  // Leave room for the body while keeping both the workspace directory and filename.
  return clean.slice(0, 255).replace(/[\uD800-\uDBFF]$/, "") + "…" + clean.slice(-256).replace(/^[\uDC00-\uDFFF]/, "");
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
  requireThat(/^[\x21-\x7e]*$/.test(expanded), "嵌入服务密钥格式无效。");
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
  options: { timeoutMs: number; signal?: AbortSignal; onBatch?: (offset: number, vectors: Float32Array[]) => void },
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
    const signal = combinedSignal(options.timeoutMs, options.signal);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST", headers, signal,
        body: JSON.stringify({ model: config.model, input: batch }),
      });
    } catch {
      signal.throwIfAborted();
      throw new Error("无法连接嵌入服务。");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`嵌入服务请求失败（HTTP ${response.status}）。`);
    }
    let payload: unknown;
    try { payload = await response.json(); }
    catch {
      signal.throwIfAborted();
      throw new Error("嵌入服务返回了无法解析的 JSON。");
    }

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
    options.onBatch?.(offset, results.slice(offset));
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
  const header = `# ${title.replace(/\s+/g, " ").trim()}\npath: ${documentHeaderPath(relPath)}\n\n`;
  const bodyBudget = docChunkMaxChars - header.length;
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
    if (!cleaned) return;
    const text = header + cleaned;
    chunks.push({ startLine, title, text, contentHash: hashText(text) });
  };

  for (const section of sections) {
    let buf: string[] = [];
    let bufChars = 0;
    let chunkStartLine = section.startLine;

    for (let i = 0; i < section.lines.length; i++) {
      const line = section.lines[i]!;
      const lineNo = section.startLine + i;

      if (line.length > bodyBudget) {
        if (buf.length > 0) {
          pushChunk(chunkStartLine, buf.join("\n"));
          buf = [];
          bufChars = 0;
        }
        for (const piece of splitLongText(line, bodyBudget, docChunkOverlapChars)) {
          pushChunk(lineNo, piece);
        }
        chunkStartLine = lineNo + 1;
        continue;
      }

      if (bufChars + line.length + 1 > bodyBudget && buf.length > 0) {
        pushChunk(chunkStartLine, buf.join("\n"));

        // Keep short tail overlap for continuity across split sections.
        const overlapLines: string[] = [];
        const overlapBudget = Math.min(docChunkOverlapChars, bodyBudget - line.length);
        let overlapLen = 0;
        for (let k = buf.length - 1; k >= 0; k--) {
          const candidate = buf[k]!;
          if (overlapLen + candidate.length + 1 > overlapBudget) break;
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

    if (buf.length > 0) {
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

    const title = messageTitle(userText || archive.id);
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
      for (let i = 0; i < extraUserSlices.length; i++) {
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

    if (assistantText.length > messageChunkChars) {
      const restSlices = splitLongText(
        assistantText.slice(Math.max(0, messageChunkChars - messageChunkOverlapChars)),
        messageChunkChars,
        messageChunkOverlapChars,
      );
      for (let i = 0; i < restSlices.length; i++) {
        const parts = [
          header,
          ...(userText ? [`User: ${title}\n`] : []),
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

function sliceVector(index: LoadedVectorIndex, chunkIndex: number): Float32Array {
  const dim = index.meta.dimensions;
  const start = chunkIndex * dim;
  return index.vectors.subarray(start, start + dim);
}

/** Revisit only files that could have hit the old limits, even when their stamps match. */
function coversSource(index: VectorIndexMeta, file: VectorFileEntry): boolean {
  if (file.fullCoverage) return true;
  if (file.kind === "message") {
    return !file.chunkIndices.some(i => {
      const chunk = index.chunks[i]!;
      return chunk.kind === "message" && chunk.chunk === 5;
    });
  }
  if (!file.chunkIndices.length) return true;
  const first = index.chunks[file.chunkIndices[0]!]!;
  return file.chunkIndices.length !== 64 && first.kind === "doc" && first.title.length <= 80
    && first.path.length <= 80 && first.path === first.path.replace(/\s+/g, " ").trim();
}

async function embedMissing(
  missing: PendingChunk[], totalChunks: number, embedding: WorkspaceEmbeddingConfig,
  checkpoint: ReturnType<typeof openVectorCheckpoint>, rebuildFrom: string | undefined,
  options: { signal?: AbortSignal; onProgress?: (progress: VectorProgress) => void },
) {
  for (const item of missing) {
    const row = checkpoint.rows.get(item.meta.contentHash);
    if (row) item.vector = row;
  }
  const needed = missing.filter(item => !item.vector);
  const resumedChunks = missing.length - needed.length;
  const started = Date.now();
  const update = (embeddedChunks: number) => {
    const elapsedMs = Date.now() - started;
    const remaining = needed.length - embeddedChunks;
    const progress = {
      ...(rebuildFrom ? { rebuildFrom } : {}),
      totalChunks, completedChunks: totalChunks - remaining, resumedChunks, embeddedChunks, elapsedMs,
      ...(embeddedChunks ? { estimatedRemainingMs: Math.round(elapsedMs * remaining / embeddedChunks) } : {}),
    };
    checkpoint.progress(progress);
    options.onProgress?.(progress);
  };
  update(0);
  await embedTexts(embedding, needed.map(item => item.text!), {
    timeoutMs: indexEmbedTimeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    onBatch(offset, batch) {
      const items = needed.slice(offset, offset + batch.length);
      checkpoint.append(items.map(item => item.meta.contentHash), batch);
      items.forEach((item, i) => { item.vector = batch[i]!; });
      update(offset + batch.length);
    },
  });
  return { embeddedChunks: needed.length, resumedChunks };
}

/** Build or incrementally refresh the unified out-of-repo vector index for workspace docs and messages. */
export async function syncWorkspaceSearchIndex(
  root: string,
  options: {
    rebuild?: boolean;
    confirmedSearch?: ResolvedWorkspaceSearchConfig;
    startup?: boolean;
    skipSession?: { host: string; sessionId: string };
    signal?: AbortSignal;
    onProgress?: (progress: VectorProgress) => void;
  } = {},
): Promise<WorkspaceSearchIndexReport> {
  const startedAt = Date.now();
  const realRoot = realpathSync(root);
  const searchConfig = readWorkspaceSearchConfigSync(realRoot);
  requireThat(searchConfig.enabled, "工作区搜索未启用。");
  requireThat(
    Boolean(searchConfig.embedding),
    "尚未配置语义检索。运行 pbot search setup 查看配置方案。",
  );
  if (options.confirmedSearch) {
    requireThat(isDeepStrictEqual(searchConfig, { ...options.confirmedSearch, enabled: true }), "搜索配置已变化，请重新确认重建。");
  }
  const embedding = searchConfig.embedding!;
  const paths = vectorIndexPaths(realRoot);

  let incomplete = false;
  let deferred = false;
  let checkpoint: ReturnType<typeof openVectorCheckpoint> | undefined;
  return withVectorIndexLock(paths, async () => {
    try {
      options.signal?.throwIfAborted();
      if (options.rebuild) clearVectorCheckpoint(paths.cacheDir);
      const result = await sync();
      if (!deferred || checkpoint?.rows.size === 0) {
        clearVectorCheckpoint(paths.cacheDir);
      } else {
        // An idle startup may have skipped the only source with unpublished rows.
        checkpoint?.retainPrevious();
      }
      if (!incomplete || options.startup) recordIndexFailure(paths, incomplete);
      return result;
    } catch (error) {
      if (options.startup) recordIndexFailure(paths, true);
      throw error;
    } finally {
      checkpoint?.close();
    }
  });

  async function sync() {
    const warnings: string[] = [];
    // An interrupted rebuild must not reuse the snapshot it was replacing.
    // A new publication invalidates the marker even if cleanup was interrupted.
    const existing = options.rebuild ? readVectorIndexMeta(paths, realRoot) : verifiedVectorMeta(paths, realRoot);
    const progress = existing && !options.rebuild
      ? readVectorProgress(paths.cacheDir, realRoot, embedding.url, embedding.model) : undefined;
    const rebuild = options.rebuild || Boolean(existing && progress?.rebuildFrom === existing.indexedAt);
    const configChanged = Boolean(
      existing
      && (existing.embedUrl !== embedding.url || existing.embedModel !== embedding.model),
    );
    const prev = rebuild || configChanged ? undefined : existing;
    if (configChanged && !rebuild) {
      warnings.push("检测到 embedding 配置变更，已自动全量重建向量索引。");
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
        pending.push({ meta: prev.chunks[index]! });
        return pending.length - 1;
      });
      nextFiles[key] = { ...entry, chunkIndices };
      if (entry.kind === "doc") docsFiles++;
      else messageFiles++;
    }

    let changed = !prev;

    // 1. Workspace documents
    const { paths: docRelPaths } = await listWorkspaceDocRelPaths(realRoot, undefined, options.signal, { indexing: true });
    for (const relPath of docRelPaths) {
      options.signal?.throwIfAborted();
      const absPath = join(realRoot, relPath);
      const stat = lstatSync(absPath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;

      const fileKey = `doc:${relPath}`;
      const prevFile = prev?.files[fileKey];
      if (prev && prevFile?.kind === "doc" && prevFile.mtimeMs === stat.mtimeMs
        && prevFile.size === stat.size && coversSource(prev, prevFile)) {
        reuseFile(fileKey, prevFile);
        continue;
      }

      const content = readBoundedDocFile(absPath, { indexing: true });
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
        chunkIndices.push(pending.length);
        pending.push({ meta, text: piece.text });
      }
      nextFiles[fileKey] = { kind: "doc", fullCoverage: true, mtimeMs: stat.mtimeMs, size: stat.size, chunkIndices };
      docsFiles++;
    }

    // 2. Workspace `.pbot/messages/` YAML archives
    const files = workspaceMessageFiles(realRoot);
    const yamlStats = files.listYamlStats();
    const changedYamlRels: string[] = [];

    for (const [relPath, stat] of yamlStats) {
      options.signal?.throwIfAborted();
      const fileKey = `msg:${relPath}`;
      const prevFile = prev?.files[fileKey];
      if (prev && prevFile?.kind === "message" && prevFile.mtimeMs === stat.mtimeMs
        && prevFile.size === stat.size && coversSource(prev, prevFile)) {
        reuseFile(fileKey, prevFile);
        continue;
      }
      changedYamlRels.push(relPath);
    }

    if (changedYamlRels.length > 0) {
      const loaded = new Map(files.listWithPaths(undefined, changedYamlRels).map(item => [item.relPath, item.archive]));
      warnings.push(...files.warnings);
      incomplete = loaded.size !== changedYamlRels.length;
      if (incomplete && (rebuild || configChanged)) {
        throw new Error(files.warnings[0] ?? "消息归档读取不完整，请重试。");
      }
      for (const relPath of changedYamlRels) {
        options.signal?.throwIfAborted();
        const stat = yamlStats.get(relPath);
        if (!stat) continue;
        const fileKey = `msg:${relPath}`;
        const archive = loaded.get(relPath);
        const skip = options.skipSession;
        // Only absence from the inventory means deletion. Retain the old
        // stamp on read failure so queries skip stale rows and sync retries.
        if (!archive || (skip && archive.host === skip.host && archive.sessionId === skip.sessionId)) {
          deferred = true;
          const old = prev?.files[fileKey];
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
          chunkIndices.push(pending.length);
          pending.push({ meta, text: piece.text });
        }
        nextFiles[fileKey] = {
          kind: "message",
          fullCoverage: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          archiveId: archive.id,
          chunkIndices,
        };
        messageFiles++;
      }
    }

    const removedFiles = Object.keys(prev?.files ?? {}).filter(key => !Object.hasOwn(nextFiles, key)).length;
    const report = (indexedAt: string, dimensions: number, embeddedChunks: number, resumedChunks = 0): WorkspaceSearchIndexReport => ({
      cacheDir: paths.cacheDir, indexedAt, embedUrl: embedding.url, embedModel: embedding.model, dimensions,
      docsFiles, messageFiles, totalChunks: pending.length, reusedChunks: pending.length - embeddedChunks,
      embeddedChunks, resumedChunks, removedFiles, bytes: inspectVectorIndex(realRoot).bytes,
      durationMs: Date.now() - startedAt, warnings: [...new Set(warnings)],
    });
    if (prev && !changed && !removedFiles) return report(prev.indexedAt, prev.dimensions, 0);

    // Delay reading the matrix and building the hash map until we know a
    // new snapshot is needed. All reused rows are views into the same buffer.
    if (prev && pending.length) {
      const rows = new Map<string, number>();
      prev.chunks.forEach((chunk, i) => rows.set(chunk.contentHash, i));
      let loaded: LoadedVectorIndex | undefined;
      for (const item of pending) {
        const row = rows.get(item.meta.contentHash);
        if (row === undefined) continue;
        loaded ??= readVectorIndex(paths, realRoot);
        requireThat(loaded && loaded.meta.vectorsSha256 === prev.vectorsSha256, "索引无法读取，请用 --rebuild 重建。");
        item.vector = sliceVector(loaded, row);
      }
    }

    // 3. Recover any unpublished rows, then request only the remaining inputs.
    const missing = pending.filter(item => !item.vector);
    let embeddedChunks = 0, resumedChunks = 0;
    if (missing.length) {
      checkpoint = openVectorCheckpoint(paths.cacheDir, realRoot, embedding.url, embedding.model, prev?.dimensions ?? 0);
      ({ embeddedChunks, resumedChunks } = await embedMissing(missing, pending.length, embedding,
        checkpoint, rebuild ? existing?.indexedAt : undefined, options));
      if (deferred) {
        for (const item of pending) checkpoint.rows.delete(item.meta.contentHash);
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
    return report(indexedAt, dimensions, embeddedChunks, resumedChunks);
  }
}

export function inspectWorkspaceSearchIndex(root: string): WorkspaceSearchIndexStatus {
  const realRoot = realpathSync(root);
  const searchConfig = readWorkspaceSearchConfigSync(realRoot);
  const status = inspectVectorIndex(realRoot);
  const progress = searchConfig.embedding && readVectorProgress(status.cacheDir, realRoot,
    searchConfig.embedding.url, searchConfig.embedding.model);
  const active = searchConfig.enabled && searchConfig.engine === "auto" && !!searchConfig.embedding;
  const ready = active && status.indexed && status.totalChunks > 0 &&
    status.embedUrl === searchConfig.embedding?.url && status.embedModel === searchConfig.embedding?.model;
  return {
    ...status,
    ...(progress ? { progress } : {}),
    mode: !searchConfig.enabled ? "disabled" : ready ? "hybrid" : "lexical",
    refreshOnStart: active && searchConfig.refreshOnStart,
    ...(!searchConfig.enabled ? {} : !active ? { nextStep: "pbot search setup" }
      : status.refreshing ? { nextStep: "pbot search index --status" }
      : !ready || progress || status.lastStartupFailure ? { nextStep: "pbot search index" } : {}),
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

function collectStaleFileKeys(
  realRoot: string,
  meta: VectorIndexMeta,
  docs: ReturnType<typeof documentScope> | undefined,
  wantMessages: boolean,
): { excludeDocs: Set<string>; excludeMessages: Set<string> } {
  const excludeDocs = new Set<string>();
  const excludeMessages = new Set<string>();
  const messageDir = wantMessages ? workspaceMessageFiles(realRoot).directory : "";

  for (const [key, entry] of Object.entries(meta.files)) {
    if (entry.kind === "doc") {
      if (!docs) continue;
      const relPath = key.startsWith("doc:") ? key.slice(4) : key;
      if (!docs.accepts(relPath)) {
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
  if (!searchConfig.enabled || searchConfig.engine === "lexical" || !searchConfig.embedding) return undefined;
  if (!options.wantMessages && (!searchConfig.extensions.length || searchConfig.include?.length === 0)) return undefined;

  const paths = vectorIndexPaths(realRoot);
  const index = readVectorIndex(paths, realRoot);
  if (!index) {
    const status = inspectVectorIndex(realRoot);
    if (status.unavailable) return { docs: [], messages: [], warnings: ["索引缓存目录不可用，已使用词法搜索。"] };
    if (!status.exists) return undefined;
    return { docs: [], messages: [], warnings: ["语义索引无法读取，已使用词法搜索。请运行 pbot search index --rebuild。"] };
  }
  if (!index.meta.chunks.length) return undefined;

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
    options.wantDocs ? documentScope(realRoot, options.pathPrefix, searchConfig) : undefined,
    options.wantMessages,
  );

  const docs: VectorDocCandidate[] = [];
  if (options.wantDocs) {
    const rows = searchVectorRows(index, queryVector, {
      kind: "doc",
      excludeKeys: excludeDocs,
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
        relPath: row.chunk.relPath,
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
