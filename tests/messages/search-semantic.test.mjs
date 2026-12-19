import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import {
  clearWorkspaceSearchIndex,
  inspectWorkspaceSearchIndex,
  syncWorkspaceSearchIndex,
} from "../../dist/services/search/semantic-index.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import {
  inspectVectorIndex,
  readVectorIndex,
  searchVectorRows,
  vectorIndexPaths,
  withVectorIndexLock,
  writeVectorIndexAtomic,
} from "../../dist/storage/vector-index.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cliBin = join(repoRoot, "bin/pbot.mjs");

const execFileAsync = promisify(execFile);

async function runCli(args, env = {}) {
  const { stdout } = await execFileAsync(process.execPath, [cliBin, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return JSON.parse(stdout);
}

function normalize(vec) {
  const norm = Math.sqrt(vec.reduce((sum, x) => sum + x * x, 0));
  return norm > 0 ? vec.map(x => x / norm) : vec;
}

/** Deterministic concept-space embedding function used by a real local HTTP /v1/embeddings server. */
function computeConceptVector(text) {
  const lower = String(text).toLowerCase();
  const concepts = [
    ["回撤", "止损", "对冲", "仓位控制", "风控", "drawdown", "hedging", "stop-loss", "risk control"],
    ["数据库", "索引", "分表", "sqlite", "postgresql", "schema", "query plan"],
    ["灰度", "发布", "回滚", "金丝雀", "canary", "rollout", "rollback", "deployment"],
    ["鉴权", "令牌", "登录", "oauth", "token", "auth", "permission"],
  ];
  const vec = [0, 0, 0, 0, 0, 0, 0, 0];
  let matched = false;
  for (let i = 0; i < concepts.length; i++) {
    let hits = 0;
    for (const kw of concepts[i]) {
      if (lower.includes(kw)) hits++;
    }
    if (hits > 0) {
      vec[i] = 1 + Math.min(2, hits * 0.25);
      matched = true;
    }
  }
  if (!matched) {
    // Place unrelated text onto an orthogonal axis so cosine similarity against concept queries stays 0.
    let hash = 0;
    for (let i = 0; i < lower.length; i++) hash = ((hash * 31) + lower.charCodeAt(i)) | 0;
    vec[4 + (Math.abs(hash) % 4)] = 1;
  }
  return normalize(vec);
}

async function startEmbeddingServer(t, options = {}) {
  let requestCount = 0;
  let lastAuth = undefined;
  let failNext = false;
  let lastModel = undefined;

  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/embeddings") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      requestCount++;
      lastAuth = req.headers.authorization;
      if (options.requiredToken && lastAuth !== `Bearer ${options.requiredToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unauthorized" } }));
        return;
      }
      if (failNext) {
        failNext = false;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "service unavailable" } }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      lastModel = body.model;
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const data = inputs.map((text, index) => ({
        object: "embedding",
        index,
        embedding: computeConceptVector(text),
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", model: body.model, data }));
    });
  });

  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise(resolveClose => server.close(() => resolveClose())));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    get requests() { return requestCount; },
    resetRequests() { requestCount = 0; },
    get lastAuth() { return lastAuth; },
    get lastModel() { return lastModel; },
    failOnce() { failNext = true; },
  };
}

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

  // Permissions are 0700 for directory and 0600 for files.
  assert.equal((await stat(pathsA.cacheDir)).mode & 0o777, 0o700);
  assert.equal((await stat(pathsA.metaFile)).mode & 0o777, 0o600);
  assert.equal((await stat(pathsA.vectorsFile)).mode & 0o777, 0o600);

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
  await writeFile(pathsA.vectorsFile, tampered);
  assert.equal(readVectorIndex(pathsA, wsA), undefined);

  // Truncated vectors.bin fails byte-length integrity check cleanly.
  await writeFile(pathsA.vectorsFile, Buffer.alloc(4));
  assert.equal(readVectorIndex(pathsA, wsA), undefined);
  assert.equal(inspectVectorIndex(wsA).indexed, false);
});

test("internal semantic search supports unified docs+messages recall, RRF fusion, incremental hash reuse, hot-tail edits, and CLI management", async t => {
  const prevCache = process.env.PBOT_SEARCH_CACHE_DIR;
  const prevApiKey = process.env.PBOT_TEST_EMBED_KEY;
  const cacheBase = await realpath(await mkdtemp(join(tmpdir(), "pbot-sem-cache-")));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-sem-ws-")));
  process.env.PBOT_SEARCH_CACHE_DIR = cacheBase;
  process.env.PBOT_TEST_EMBED_KEY = "secret-embed-token";
  t.after(async () => {
    if (prevCache === undefined) delete process.env.PBOT_SEARCH_CACHE_DIR;
    else process.env.PBOT_SEARCH_CACHE_DIR = prevCache;
    if (prevApiKey === undefined) delete process.env.PBOT_TEST_EMBED_KEY;
    else process.env.PBOT_TEST_EMBED_KEY = prevApiKey;
    await rm(cacheBase, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  const server = await startEmbeddingServer(t, { requiredToken: "secret-embed-token" });

  await mkdir(join(root, ".pbot"), { recursive: true });
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    search: {
      embedding: {
        url: server.url,
        model: "concept-embed-v1",
        apiKey: "${PBOT_TEST_EMBED_KEY}",
      },
    },
  }));

  // Doc about hedging / stop-loss (does NOT contain the query word "回撤").
  await writeFile(join(root, "notes/portfolio-rules.md"), [
    "# 组合对冲规则",
    "",
    "账户需要严格止损并控制杠杆比例，遇到大幅波动时及时对冲。",
  ].join("\n"));

  // Unrelated doc about database schema.
  await writeFile(join(root, "notes/db-schema.md"), [
    "# 数据库分表方案",
    "",
    "SQLite 与 PostgreSQL 索引结构说明。",
  ].join("\n"));

  // Conversation 1 (Pi): discusses stop-loss & hedging (no literal "回撤"), later reversed by user follow-up.
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "risk-session",
    turnId: "t1",
    text: "我们先把仓位控制和止损比例设在 5% 进行对冲",
    timestamp: "2026-10-10T09:00:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "answer",
    sessionId: "risk-session",
    turnId: "t1",
    assistantText: "好的，已记录 5% 的止损对冲方案。",
    completed: true,
    timestamp: "2026-10-10T09:01:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "risk-session",
    turnId: "t2",
    text: "改一下，不用 5% 了，直接改成按月复盘",
    timestamp: "2026-10-10T09:10:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "answer",
    sessionId: "risk-session",
    turnId: "t2",
    assistantText: "已更新为按月复盘。",
    completed: true,
    timestamp: "2026-10-10T09:11:00.000Z",
  });

  // Conversation 2 (Claude): canary rollout (later timestamp, different topic).
  await recordMessageCapture(root, "claude", {
    kind: "input",
    sessionId: "deploy-session",
    turnId: "d1",
    text: "周五做灰度发布，异常时立即回滚",
    timestamp: "2026-10-12T10:00:00.000Z",
  });
  await recordMessageCapture(root, "claude", {
    kind: "answer",
    sessionId: "deploy-session",
    turnId: "d1",
    assistantText: "灰度与回滚检查清单已准备好。",
    completed: true,
    timestamp: "2026-10-12T10:01:00.000Z",
  });

  // 1. Build unified index and verify ${ENV_VAR} auth header + out-of-repo storage.
  const firstSync = await syncWorkspaceSearchIndex(root);
  assert.equal(firstSync.docsFiles, 2);
  assert.equal(firstSync.messageFiles, 2);
  assert.equal(firstSync.dimensions, 8);
  assert.equal(firstSync.reusedChunks, 0);
  assert.ok(firstSync.embeddedChunks >= 5);
  assert.equal(server.lastAuth, "Bearer secret-embed-token");
  assert.ok(!firstSync.cacheDir.startsWith(root));

  // 2. Re-syncing unchanged workspace embeds 0 chunks.
  server.resetRequests();
  const secondSync = await syncWorkspaceSearchIndex(root);
  assert.equal(secondSync.embeddedChunks, 0);
  assert.equal(secondSync.reusedChunks, firstSync.totalChunks);
  assert.equal(server.requests, 0);

  // 3. Appending a new exchange to an existing archive reuses previous exchange vectors by contentHash.
  await recordMessageCapture(root, "claude", {
    kind: "input",
    sessionId: "deploy-session",
    turnId: "d2",
    text: "确认金丝雀发布只切 10% 流量",
    timestamp: "2026-10-12T10:20:00.000Z",
  });
  await recordMessageCapture(root, "claude", {
    kind: "answer",
    sessionId: "deploy-session",
    turnId: "d2",
    assistantText: "已限定 10% 金丝雀流量。",
    completed: true,
    timestamp: "2026-10-12T10:21:00.000Z",
  });
  server.resetRequests();
  const incSync = await syncWorkspaceSearchIndex(root);
  assert.equal(incSync.embeddedChunks, 1);
  assert.equal(incSync.reusedChunks, firstSync.totalChunks);
  assert.equal(server.requests, 1);

  // 4. Pure semantic paraphrase query ("回撤" never appears in docs or messages!) hits embedding API ONCE
  //    and recalls BOTH the doc (with filesystem timestamps) AND the conversation (including subsequent user inputs).
  server.resetRequests();
  const semanticRes = await searchWorkspace(root, { query: "回撤" });
  assert.equal(server.requests, 1);
  assert.equal(semanticRes.summary.engines.docs, "vector");
  assert.equal(semanticRes.summary.engines.messages, "vector");
  assert.equal(semanticRes.docs.items.length, 1);
  assert.equal(semanticRes.docs.items[0].path, "notes/portfolio-rules.md");
  assert.ok(semanticRes.docs.items[0].updatedAt);
  assert.equal(semanticRes.conversations.items.length, 1);
  assert.equal(semanticRes.conversations.items[0].id, "pi-10-risk-session");
  assert.ok(semanticRes.conversations.items[0].timelines[0].turns.some(f => f.snippet.includes("不用 5% 了")));

  // 5. Hybrid RRF fusion when query matches BOTH lexically and semantically.
  const hybridRes = await searchWorkspace(root, { query: "止损 对冲" });
  assert.equal(hybridRes.summary.engines.docs, "hybrid");
  assert.equal(hybridRes.summary.engines.messages, "hybrid");
  assert.equal(hybridRes.docs.items[0].path, "notes/portfolio-rules.md");
  assert.equal(hybridRes.conversations.items[0].id, "pi-10-risk-session");

  // 6. Historical cutoff (`to`) and `host` filter strictly bound vector recall.
  const cutoffRes = await searchWorkspace(root, {
    query: "回撤",
    scope: "messages",
    to: "2026-10-10T09:05:00.000Z",
  });
  assert.equal(cutoffRes.conversations.items.length, 1);
  assert.equal(cutoffRes.conversations.items[0].timelines[0].branchTurns, 1);
  assert.equal(cutoffRes.conversations.items[0].timelines[0].turns.length, 1);

  // A whole-exchange vector cannot certify a match inside a partial time window.
  const during = { scope: "messages", to: "2026-10-10T09:00:30.000Z" };
  assert.equal((await searchWorkspace(root, { query: "回撤", ...during })).conversations.totalSessions, 0);
  const partial = await searchWorkspace(root, { query: "止损", ...during });
  assert.equal(partial.summary.engines.messages, "lexical");
  assert.equal(partial.conversations.items[0].timelines[0].turns[0].completed, false);

  const wrongHost = await searchWorkspace(root, {
    query: "回撤",
    scope: "messages",
    host: "claude",
  });
  assert.equal(wrongHost.conversations.items.length, 0);

  // 7. Hot-tail edit WITHOUT re-sync: modified doc & modified YAML exclude stale vectors and immediately reflect fresh text.
  await writeFile(join(root, "notes/portfolio-rules.md"), "# 全新文档\n\n已彻底改为 FRESH_ONLY_CONTENT。\n");
  const afterDocEdit = await searchWorkspace(root, { query: "回撤", scope: "docs" });
  assert.equal(afterDocEdit.docs.items.length, 0);
  const freshDocHit = await searchWorkspace(root, { query: "FRESH_ONLY_CONTENT", scope: "docs" });
  assert.equal(freshDocHit.docs.items[0].path, "notes/portfolio-rules.md");

  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "risk-session",
    turnId: "t3",
    text: "新增热尾结论 HOT_TAIL_DECISION",
    timestamp: "2026-10-10T09:30:00.000Z",
  });
  const hotTailHit = await searchWorkspace(root, { query: "HOT_TAIL_DECISION", scope: "messages" });
  assert.equal(hotTailHit.conversations.items.length, 1);
  assert.equal(hotTailHit.conversations.items[0].id, "pi-10-risk-session");

  // 8. Deletion hygiene: deleted doc leaves zero ghost hits.
  await unlink(join(root, "notes/db-schema.md"));
  const deletedDocRes = await searchWorkspace(root, { query: "PostgreSQL", scope: "docs" });
  assert.equal(deletedDocRes.docs.items.length, 0);

  // 9. Exact mode and search.engine="lexical" bypass embedding server completely.
  server.resetRequests();
  const exactRes = await searchWorkspace(root, { query: "灰度发布", exact: true });
  assert.equal(server.requests, 0);
  assert.equal(exactRes.summary.engines.messages, "rg");

  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    search: {
      engine: "lexical",
      embedding: { url: server.url, model: "concept-embed-v1", apiKey: "${PBOT_TEST_EMBED_KEY}" },
    },
  }));
  server.resetRequests();
  const lexicalOnly = await searchWorkspace(root, { query: "灰度发布" });
  assert.equal(server.requests, 0);
  assert.equal(lexicalOnly.summary.engines.messages, "lexical");

  // 10. Embedding server outage gracefully degrades to lexical with a warning.
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    search: {
      embedding: { url: server.url, model: "concept-embed-v1", apiKey: "${PBOT_TEST_EMBED_KEY}" },
    },
  }));
  server.failOnce();
  const degraded = await searchWorkspace(root, { query: "灰度发布" });
  assert.ok(degraded.conversations.items.length >= 1);
  assert.ok(degraded.summary.warnings.some(w => w.includes("语义向量服务不可用")));

  // 11. Changing embedding model emits warning on search and auto-rebuilds on sync.
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    search: {
      embedding: { url: server.url, model: "concept-embed-v2", apiKey: "${PBOT_TEST_EMBED_KEY}" },
    },
  }));
  const mismatch = await searchWorkspace(root, { query: "灰度发布" });
  assert.ok(mismatch.summary.warnings.some(w => w.includes("配置不一致")));
  const rebuiltOnModelChange = await syncWorkspaceSearchIndex(root);
  assert.equal(rebuiltOnModelChange.embedModel, "concept-embed-v2");
  assert.equal(rebuiltOnModelChange.reusedChunks, 0);
  assert.ok(rebuiltOnModelChange.warnings.some(w => w.includes("自动全量重建")));

  // 12. CLI `pbot search index` status, rebuild, clear, and features.search=false boundary.
  const cliStatus = await runCli(["search", "index", "--status", "--workspace", root, "--json"]);
  assert.equal(cliStatus.indexed, true);
  assert.equal(cliStatus.configured, true);
  assert.equal(cliStatus.embedModel, "concept-embed-v2");

  const cliRebuild = await runCli(["search", "index", "--rebuild", "--workspace", root, "--json"]);
  assert.equal(cliRebuild.reusedChunks, 0);
  assert.equal(cliRebuild.docsFiles, 1);

  // When features.search is false, --status and --clear still work while sync is blocked.
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    features: { search: false },
    search: { embedding: { url: server.url, model: "concept-embed-v2", apiKey: "${PBOT_TEST_EMBED_KEY}" } },
  }));
  const disabledStatus = await runCli(["search", "index", "--status", "--workspace", root, "--json"]);
  assert.equal(disabledStatus.indexed, true);
  await assert.rejects(
    () => execFileAsync(process.execPath, [cliBin, "search", "index", "--workspace", root, "--json"], { encoding: "utf8" }),
  );
  const disabledClear = await runCli(["search", "index", "--clear", "--workspace", root, "--json"]);
  assert.equal(disabledClear.cleared, true);
  assert.equal(inspectWorkspaceSearchIndex(root).indexed, false);

  // 13. features.messages=false indexes docs only; long user input is safely chunked.
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "long-user-session",
    turnId: "lu1",
    text: "风控日志 " + "x".repeat(4500),
    timestamp: "2026-10-15T10:00:00.000Z",
  });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    features: { messages: false },
    search: { embedding: { url: server.url, model: "concept-embed-v2", apiKey: "${PBOT_TEST_EMBED_KEY}" } },
  }));
  const docsOnlySync = await syncWorkspaceSearchIndex(root, { includeMessages: false });
  assert.equal(docsOnlySync.docsFiles, 1);
  assert.equal(docsOnlySync.messageFiles, 0);
  const withLongUser = await syncWorkspaceSearchIndex(root, { includeMessages: true });
  assert.ok(withLongUser.messageFiles >= 3);
  assert.ok(withLongUser.warnings.every(w => !w.includes("自动全量重建")));
  const cleared = await clearWorkspaceSearchIndex(root);
  assert.equal(cleared.cleared, true);
});
