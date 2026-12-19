import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { workspaceMessageFiles } from "../../dist/services/messages/workspace-messages.js";
import { chunkDocument, chunkMessageArchive } from "../../dist/services/search/semantic-index.js";
import {
  inspectVectorIndex,
  readVectorIndex,
  searchVectorRows,
  vectorIndexPaths,
  vectorDataPath,
  withVectorIndexLock,
  writeVectorIndexAtomic,
} from "../../dist/storage/vector-index.js";

test("vector-index storage enforces private permissions, workspace isolation, integrity checks, and exclusive locks", async t => {
  const prevCache = process.env.PBOT_SEARCH_CACHE_DIR;
  const cacheBase = await realpath(await mkdtemp(join(tmpdir(), "pbot-vec-cache-")));
  const wsA = await realpath(await mkdtemp(join(tmpdir(), "pbot-vec-ws-a-")));
  const wsB = await realpath(await mkdtemp(join(tmpdir(), "pbot-vec-ws-b-")));
  process.env.PBOT_SEARCH_CACHE_DIR = cacheBase;
  t.after(async () => {
    if (prevCache === undefined) delete process.env.PBOT_SEARCH_CACHE_DIR;
    else process.env.PBOT_SEARCH_CACHE_DIR = prevCache;
    await rm(cacheBase, { recursive: true, force: true });
    await rm(wsA, { recursive: true, force: true });
    await rm(wsB, { recursive: true, force: true });
  });

  const pathsA = vectorIndexPaths(wsA);
  const pathsB = vectorIndexPaths(wsB);
  assert.notEqual(pathsA.cacheDir, pathsB.cacheDir);

  const metaA = {
    version: 1,
    workspaceRoot: wsA,
    embedUrl: "http://127.0.0.1:11434/v1",
    embedModel: "test-model",
    dimensions: 4,
    indexedAt: new Date().toISOString(),
    files: {
      "doc:guide.md": { kind: "doc", mtimeMs: 100, size: 50, chunkIndices: [0] },
      "msg:2026/04/s1.yaml": { kind: "message", mtimeMs: 200, size: 80, archiveId: "s1", chunkIndices: [1] },
    },
    chunks: [
      { kind: "doc", key: "doc:guide.md", path: "guide.md", startLine: 1, title: "Guide", contentHash: "h1" },
      { kind: "message", key: "msg:2026/04/s1.yaml", relPath: "2026/04/s1.yaml", archiveId: "s1", exchangeId: "ex-1", host: "pi", from: "", to: "", chunk: 0, contentHash: "h2" },
    ],
  };
  const vectorsA = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]);
  writeVectorIndexAtomic(pathsA, metaA, vectorsA);
  const matrix = vectorDataPath(pathsA, readVectorIndex(pathsA, wsA).meta);

  // Permissions are 0700 for directory and 0600 for files.
  assert.equal((await stat(pathsA.cacheDir)).mode & 0o777, 0o700);
  assert.equal((await stat(pathsA.metaFile)).mode & 0o777, 0o600);
  assert.equal((await stat(matrix)).mode & 0o777, 0o600);

  // Reading with correct workspaceRoot succeeds; wrong workspaceRoot is rejected.
  const loaded = readVectorIndex(pathsA, wsA);
  assert.ok(loaded);
  assert.equal(loaded.meta.chunks.length, 2);
  assert.equal(readVectorIndex(pathsA, wsB), undefined);

  // Kind separation and excludeKeys filtering work cleanly.
  const docRows = searchVectorRows(loaded, new Float32Array([1, 0, 0, 0]), { kind: "doc", minScore: 0.5, limit: 5 });
  assert.equal(docRows.length, 1);
  assert.equal(docRows[0].chunk.path, "guide.md");
  const excludedDocRows = searchVectorRows(loaded, new Float32Array([1, 0, 0, 0]), {
    kind: "doc",
    excludeKeys: new Set(["doc:guide.md"]),
    minScore: 0.5,
    limit: 5,
  });
  assert.equal(excludedDocRows.length, 0);

  // Exclusive lock blocks concurrent writer and reclaims dead-PID stale lock.
  await withVectorIndexLock(pathsA, async () => {
    await assert.rejects(
      () => withVectorIndexLock(pathsA, () => "nope"),
      error => error.code === "PBOT_SEARCH_INDEX_BUSY",
    );
  });
  await mkdir(pathsA.lockDir, { mode: 0o700 });
  await writeFile(join(pathsA.lockDir, "owner.json"), JSON.stringify({ pid: 99999999, startedAt: Date.now(), token: "dead" }));
  assert.equal(await withVectorIndexLock(pathsA, () => "reclaimed"), "reclaimed");

  // Same-byte-length vectors.bin tampering fails vectorsSha256 integrity check cleanly.
  writeVectorIndexAtomic(pathsA, metaA, vectorsA);
  const tampered = Buffer.from(new Float32Array([0, 1, 0, 0, 1, 0, 0, 0]).buffer);
  await writeFile(matrix, tampered);
  assert.equal(readVectorIndex(pathsA, wsA), undefined);

  assert.equal(inspectVectorIndex(wsA).indexed, false);

  // Truncated vectors.bin fails byte-length integrity check cleanly.
  await writeFile(matrix, Buffer.alloc(4));
  assert.equal(readVectorIndex(pathsA, wsA), undefined);
  assert.equal(inspectVectorIndex(wsA).indexed, false);
});

test("document budgets include headings, paths and overlap without dropping source lines", () => {
  const title = "x".repeat(50_000);
  const chunks = chunkDocument("directory/".repeat(200) + "export.md", "# " + title + "\nbody");
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.text.length <= 1500 && chunk.title.length <= 160 && chunk.title.endsWith("…")));
  assert.ok(chunks.every(chunk => chunk.text.startsWith("# " + chunk.title + "\npath: directory/")
    && chunk.text.includes("/export.md\n\n")));
  assert.equal(chunks.at(-1).startLine, 2);
  assert.ok(chunks.at(-1).text.endsWith("body"));
  const lines = ["# Guide", "a".repeat(1100), "b".repeat(100), "c".repeat(1450), "d".repeat(900)];
  const normal = chunkDocument("guide.md", lines.join("\n"));
  assert.ok(normal.every(chunk => chunk.text.length <= 1500));
  for (const line of lines) assert.ok(normal.some(chunk => chunk.text.includes(line)));
});

test("later chapters retain the full title preview and relative path", () => {
  const path = "projects/" + "design/".repeat(15) + "guide.md";
  const title = "跨平台文档".repeat(26);
  const chapters = Array.from({ length: 80 }, (_, i) => "## Chapter " + i + "\n内容 " + i);
  const chunks = chunkDocument(path, ["# " + title, ...chapters].join("\n"));
  assert.equal(chunks.length, 81);
  assert.equal(chunks.at(-1).text, "# " + title + "\npath: " + path + "\n\n" + chapters.at(-1));
  assert.equal(chunks.at(-1).startLine, 160);
});

test("a captured long question and answer both include their final parts", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-long-exchange-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const turn = { sessionId: "notes", turnId: "one" };
  const text = "用户输入".repeat(3400) + "问题结尾";
  const assistantText = "长回答".repeat(8800) + "最终结论";
  await recordMessageCapture(root, "pi", { ...turn, kind: "input", text });
  await recordMessageCapture(root, "pi", { ...turn, kind: "answer", assistantText, completed: true });
  const [{ archive }] = workspaceMessageFiles(root).listWithPaths();
  const chunks = chunkMessageArchive(archive);
  assert.ok(chunks.some(chunk => chunk.text.endsWith("问题结尾")));
  assert.ok(chunks.at(-1).text.endsWith("最终结论"));
  const extra = length => Math.ceil((length - 1800) / 1650);
  assert.equal(chunks.length, 1 + extra(text.length) + extra(assistantText.length));
  assert.ok(chunks.every((item, i) => item.chunk === i && item.exchangeId === chunks[0].exchangeId));
});
