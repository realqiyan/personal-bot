import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { workspaceMessageFiles } from "../../dist/services/messages/workspace-messages.js";
import { chunkDocument, chunkMessageArchive, inspectWorkspaceSearchIndex, syncWorkspaceSearchIndex } from "../../dist/services/search/semantic-index.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { openVectorCheckpoint } from "../../dist/storage/vector-checkpoint.js";
import { clearVectorIndex, readVectorIndex, vectorDataPath, vectorIndexPaths, writeVectorIndexAtomic } from "../../dist/storage/vector-index.js";

async function fixture(t, dimensions = 4, count = 1) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-snapshot-")));
  const previous = process.env.PBOT_SEARCH_CACHE_DIR;
  process.env.PBOT_SEARCH_CACHE_DIR = join(root, ".cache");
  t.after(async () => {
    if (previous === undefined) delete process.env.PBOT_SEARCH_CACHE_DIR;
    else process.env.PBOT_SEARCH_CACHE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const paths = vectorIndexPaths(root);
  const url = "http://127.0.0.1:0/v1", model = "offline";
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { embedding: { url, model } } }));
  const path = "guide.md";
  await writeFile(join(root, path), "query material");
  const { mtimeMs, size } = await stat(join(root, path));
  const key = "doc:" + path;
  const meta = {
    version: 1, workspaceRoot: root, embedUrl: url, embedModel: model, dimensions, indexedAt: new Date().toISOString(),
    files: { [key]: { kind: "doc", mtimeMs, size, chunkIndices: Array.from({ length: count }, (_, i) => i) } },
    chunks: Array.from({ length: count }, (_, i) => ({ kind: "doc", key, path, startLine: 1, title: path, contentHash: String(i) })),
  };
  const matrix = new Float32Array(count * dimensions);
  for (let i = 0; i < count; i++) matrix[i * dimensions] = 1;
  writeVectorIndexAtomic(paths, meta, matrix);
  return { root, paths, meta, matrix };
}

test("concurrent stale lock recovery admits only one writer and excludes clear", async t => {
  const { paths, root } = await fixture(t);
  await mkdir(paths.lockDir);
  await writeFile(join(paths.lockDir, "owner.json"), JSON.stringify({ pid: 99999999 }));
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const workers = Array.from({ length: 6 }, () =>
    new Worker(new URL("../helpers/vector-lock-worker.mjs", import.meta.url), { workerData: { paths, gate } }));
  const exits = workers.map(worker => once(worker, "exit"));
  const open = i => { Atomics.store(gate, i, 1); Atomics.notify(gate, i); };
  try {
    await Promise.all(workers.map(worker => once(worker, "message")));
    const results = Promise.all(workers.map(worker => once(worker, "message")));
    open(0);
    const outcomes = (await results).flat();
    assert.equal(outcomes.filter(result => result === "acquired").length, 1);
    assert.equal(outcomes.filter(result => result === "PBOT_SEARCH_INDEX_BUSY").length, 5);
    await assert.rejects(clearVectorIndex(root), { code: "PBOT_SEARCH_INDEX_BUSY" });
  } finally {
    open(0);
    open(1);
    await Promise.all(exits);
  }
  assert.ok(readVectorIndex(paths, root));
  assert.equal((await clearVectorIndex(root)).cleared, true);
});

test("an interrupted owner record only expires after the stale interval", async t => {
  const { root, paths } = await fixture(t);
  await mkdir(paths.lockDir);
  await writeFile(join(paths.lockDir, "owner.json"), "{");
  await assert.rejects(clearVectorIndex(root), { code: "PBOT_SEARCH_INDEX_BUSY" });
  await utimes(paths.lockDir, new Date(0), new Date(0));
  assert.equal((await clearVectorIndex(root)).cleared, true);
});

test("a failed manifest publication preserves the old matrix, and a later commit retires it", async t => {
  const { paths, root, meta, matrix } = await fixture(t);
  const backup = join(paths.cacheDir, "previous.json");
  const original = readVectorIndex(paths, root);
  await rename(paths.metaFile, backup);
  await symlink(backup, paths.metaFile);
  const replacement = matrix.slice().reverse();
  assert.throws(() => writeVectorIndexAtomic(paths, meta, replacement));
  await unlink(paths.metaFile);
  await rename(backup, paths.metaFile);
  assert.deepEqual(readVectorIndex(paths, root).vectors, matrix);
  writeVectorIndexAtomic(paths, meta, replacement);
  assert.deepEqual(readVectorIndex(paths, root).vectors, replacement);
  assert.equal((await readdir(paths.cacheDir)).filter(name => name.endsWith(".bin")).length, 1);
  await assert.rejects(stat(vectorDataPath(paths, original.meta)), { code: "ENOENT" });
});

test("same-length corruption disables hybrid status and reports lexical fallback", async t => {
  const { paths, root, matrix } = await fixture(t);
  assert.equal(inspectWorkspaceSearchIndex(root).mode, "hybrid");
  await writeFile(vectorDataPath(paths, readVectorIndex(paths, root).meta), Buffer.from(matrix.reverse().buffer));
  await utimes(paths.metaFile, new Date(), new Date());
  assert.equal(inspectWorkspaceSearchIndex(root).indexed, false);
  const result = await searchWorkspace(root, { scope: "docs", query: "material" });
  assert.equal(result.docs.total, 1);
  assert.ok(result.summary.warnings.length);
});

test("checkpoint recovery accepts only intact batches for the same workspace, provider and dimensions", async t => {
  const { root, paths, meta, matrix } = await fixture(t);
  const [one, two] = chunkDocument("guide.md", "# One\n# Two").map(item => item.contentHash);
  const path = join(paths.cacheDir, "checkpoint.bin");
  const open = (url = meta.embedUrl, model = meta.embedModel, dim = meta.dimensions, workspace = root) =>
    openVectorCheckpoint(paths.cacheDir, workspace, url, model, dim);
  const initial = open();
  try {
    initial.append([one], [matrix]);
    initial.append([two], [matrix.slice().reverse()]);
  } finally { initial.close(); }
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const bytes = await readFile(path);
  await truncate(path, bytes.length - 1);
  const restored = open();
  try {
    assert.deepEqual(restored.rows.get(one), matrix);
    assert.equal(restored.rows.has(two), false);
    restored.append([two], [matrix.slice().reverse()]);
  } finally { restored.close(); }
  assert.deepEqual(await readFile(path), bytes);
  for (const args of [["http://localhost:1"], [undefined, "other"], [undefined, undefined, 2],
    [undefined, undefined, undefined, root + "-other"]]) {
    await writeFile(path, bytes);
    const incompatible = open(...args);
    try { assert.equal(incompatible.rows.size, 0); } finally { incompatible.close(); }
  }
  bytes[bytes.length - 1] ^= 1;
  await writeFile(path, bytes);
  const damaged = open();
  try { assert.deepEqual([...damaged.rows.keys()], [one]); } finally { damaged.close(); }
  await clearVectorIndex(root);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("idle refresh avoids allocating a full matrix", async t => {
  const { root, matrix, meta } = await fixture(t, 2560, 4096);
  const before = process.memoryUsage().arrayBuffers;
  const result = await syncWorkspaceSearchIndex(root);
  const delta = process.memoryUsage().arrayBuffers - before;
  t.diagnostic("idle ArrayBuffer delta: " + delta + " bytes");
  assert.equal(result.indexedAt, meta.indexedAt);
  assert.equal(result.embeddedChunks, 0);
  assert.equal(result.reusedChunks, meta.chunks.length);
  assert.ok(delta < matrix.byteLength);
});

test("an unreadable archive directory aborts publication and keeps the last snapshot", async t => {
  if (process.getuid?.() === 0) return t.skip("root bypasses file permissions");
  const { root, paths, meta } = await fixture(t);
  const dir = join(root, ".pbot/messages/2026/10");
  await mkdir(dir, { recursive: true });
  await unlink(join(root, "guide.md"));
  await chmod(dir, 0);
  try {
    await assert.rejects(syncWorkspaceSearchIndex(root, { startup: true }), { code: "EACCES" });
    assert.equal(readVectorIndex(paths, root).meta.indexedAt, meta.indexedAt);
    assert.ok(inspectWorkspaceSearchIndex(root).lastStartupFailure);
  } finally { await chmod(dir, 0o700); }
});

test("disabled search reports a retained cache separately from active search and startup refresh", async t => {
  const { root, meta } = await fixture(t);
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, features: { search: false },
    search: { refreshOnStart: true, embedding: { url: meta.embedUrl, model: meta.embedModel } },
  }));
  const state = inspectWorkspaceSearchIndex(root);
  assert.equal(state.indexed, true);
  assert.equal(state.mode, "disabled");
  assert.equal(state.refreshOnStart, false);
  assert.equal(state.nextStep, undefined);
  await assert.rejects(syncWorkspaceSearchIndex(root));
});

test("an unavailable cache does not break status or lexical fallback", async t => {
  const { root } = await fixture(t);
  process.env.PBOT_SEARCH_CACHE_DIR = join(root, "guide.md");
  assert.equal(inspectWorkspaceSearchIndex(root).unavailable, true);
  const result = await searchWorkspace(root, { query: "material" });
  assert.equal(result.docs.total, 1);
  assert.equal(result.summary.warnings.length, 1);
});

test("invalid credentials and changed embedding settings fall back without exposing secrets", async t => {
  const { root, meta } = await fixture(t);
  const secret = "test-value\nprivate-part";
  const configure = (embedding, engine = "auto") => writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, search: { engine, embedding: { url: meta.embedUrl, model: meta.embedModel, ...embedding } },
  }));
  const search = (exact = false) => searchWorkspace(root, { query: "material", exact });
  await configure({ apiKey: secret });
  const result = await search();
  assert.equal(result.docs.total, 1);
  assert.ok(result.summary.warnings.length);
  assert.doesNotMatch(JSON.stringify(result), /test-value|private-part/);
  assert.deepEqual((await search(true)).summary.warnings, []);
  await configure({ apiKey: secret }, "lexical");
  assert.deepEqual((await search()).summary.warnings, []);
  await configure({ model: "replacement" });
  assert.equal(inspectWorkspaceSearchIndex(root).mode, "lexical");
  assert.ok((await search()).summary.warnings.length);
  await assert.rejects(syncWorkspaceSearchIndex(root));
  assert.equal(inspectWorkspaceSearchIndex(root).indexedAt, meta.indexedAt);
});

test("removing document extensions purges old rows without requiring the embedding service", async t => {
  const { root, meta } = await fixture(t);
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, search: { extensions: [], embedding: { url: meta.embedUrl, model: meta.embedModel } },
  }));
  const result = await searchWorkspace(root, { scope: "docs", query: "material" });
  assert.deepEqual(result.summary.warnings, []);
  assert.equal(result.docs.total, 0);
  const report = await syncWorkspaceSearchIndex(root);
  assert.equal(report.removedFiles, 1);
  assert.equal(report.totalChunks, 0);
  assert.equal(report.embeddedChunks, 0);
});

test("narrowing include or exclude purges old doc rows without requiring the embedding service", async t => {
  for (const patch of [{ include: [] }, { exclude: ["guide.md"] }]) {
    const { root, meta } = await fixture(t);
    await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
      enabled: true, search: { ...patch, embedding: { url: meta.embedUrl, model: meta.embedModel } },
    }));
    const report = await syncWorkspaceSearchIndex(root);
    assert.equal(report.removedFiles, 1);
    assert.equal(report.totalChunks, 0);
    assert.equal(report.embeddedChunks, 0);
  }
});

test("an oversized legacy heading stays searchable while new embedding inputs need a refresh", async t => {
  const { root, paths, meta, matrix } = await fixture(t, 4, 3);
  const title = "A".repeat(800_000);
  const doc = join(root, "guide.md");
  await writeFile(doc, "# " + title + "\nsearchmark");
  const { mtimeMs, size } = await stat(doc);
  Object.assign(meta.files["doc:guide.md"], { mtimeMs, size });
  for (const chunk of meta.chunks) chunk.title = title;
  writeVectorIndexAtomic(paths, meta, matrix);
  for (const query of ["", "searchmark"]) {
    const result = await searchWorkspace(root, { scope: "docs", query, exact: true });
    assert.ok(result.docs.items[0].title.length <= 160);
    assert.equal(result.docs.items[0].path, "guide.md");
    assert.ok(JSON.stringify(result).length < 1500);
  }
  await assert.rejects(syncWorkspaceSearchIndex(root));
  const state = inspectWorkspaceSearchIndex(root);
  assert.ok(state.progress.totalChunks > 64);
  assert.equal(state.progress.completedChunks, 0);
  const index = readVectorIndex(paths, root);
  assert.deepEqual(index.vectors, matrix);
  assert.equal(index.meta.indexedAt, meta.indexedAt);
  assert.equal((await stat(doc)).size, size);
});

test("a complete legacy 64-section document reuses every row and is checked only once", async t => {
  const { root, paths, meta, matrix } = await fixture(t, 4, 64);
  const path = "guide.md";
  const source = Array.from({ length: 64 }, (_, i) => "## Plan " + i).join("\n");
  await writeFile(join(root, path), source);
  const { mtimeMs, size } = await stat(join(root, path));
  Object.assign(meta.files["doc:" + path], { mtimeMs, size });
  const pieces = chunkDocument(path, source);
  for (const [i, { startLine, contentHash }] of pieces.entries()) {
    Object.assign(meta.chunks[i], { startLine, contentHash });
  }
  writeVectorIndexAtomic(paths, meta, matrix);
  const verified = await syncWorkspaceSearchIndex(root);
  assert.equal(verified.reusedChunks, 64);
  assert.equal(verified.embeddedChunks, 0);
  assert.deepEqual(readVectorIndex(paths, root).vectors, matrix);
  assert.equal((await syncWorkspaceSearchIndex(root)).indexedAt, verified.indexedAt);
});

test("unreadable message candidates are isolated and retained until a complete refresh or deletion", async t => {
  const { root, paths, meta, matrix } = await fixture(t);
  await recordMessageCapture(root, "pi", { kind: "input", sessionId: "read-error", text: "archive only" });
  const files = workspaceMessageFiles(root);
  const [{ archive, relPath }] = files.listWithPaths();
  const file = join(files.directory, relPath);
  const key = "msg:" + relPath;
  const { mtimeMs, size } = await stat(file);
  const [chunk] = chunkMessageArchive(archive);
  const [{ from, to }] = archive.exchanges;
  meta.files[key] = { kind: "message", mtimeMs, size, archiveId: archive.id, chunkIndices: [1] };
  meta.chunks.push({ kind: "message", key, relPath, host: archive.host, from, to, archiveId: archive.id,
    exchangeId: chunk.exchangeId, chunk: chunk.chunk, contentHash: chunk.contentHash });
  writeVectorIndexAtomic(paths, meta, new Float32Array([...matrix, ...matrix]));

  const original = await readFile(file, "utf8");
  await writeFile(file, ": [invalid yaml");
  const candidates = files.searchCandidateAnyWithPaths(["other"], [relPath, relPath]);
  assert.equal(candidates.items.length, 0);
  assert.equal(files.warnings.length, 1);
  await unlink(join(root, "guide.md"));
  const partial = await syncWorkspaceSearchIndex(root, { startup: true });
  assert.equal(partial.warnings.length, 1);
  assert.equal(partial.removedFiles, 1);
  assert.equal(partial.messageFiles, 1);
  assert.ok(inspectWorkspaceSearchIndex(root).lastStartupFailure);
  const saved = readVectorIndex(paths, root);
  assert.equal(saved.meta.files[key].size, size);
  assert.deepEqual(saved.vectors, matrix);
  await assert.rejects(syncWorkspaceSearchIndex(root, { rebuild: true }));
  assert.equal(readVectorIndex(paths, root).meta.indexedAt, saved.meta.indexedAt);
  await writeFile(file, original + "\n");
  const retry = await syncWorkspaceSearchIndex(root);
  assert.equal(retry.reusedChunks, 1);
  assert.equal(retry.warnings.length, 0);
  assert.equal(readVectorIndex(paths, root).meta.files[key].size, size + 1);
  assert.equal(inspectWorkspaceSearchIndex(root).lastStartupFailure, undefined);
  await unlink(file);
  assert.equal((await syncWorkspaceSearchIndex(root)).removedFiles, 1);
});
