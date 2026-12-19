import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { embedTexts, inspectWorkspaceSearchIndex, syncWorkspaceSearchIndex } from "../../dist/services/search/semantic-index.js";

const url = "http://127.0.0.1:11434/v1";
const model = "qwen3-embedding:4b";

async function restartFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-restart-")));
  const previous = process.env.PBOT_SEARCH_CACHE_DIR;
  process.env.PBOT_SEARCH_CACHE_DIR = join(root, ".cache");
  t.after(async () => {
    if (previous === undefined) delete process.env.PBOT_SEARCH_CACHE_DIR;
    else process.env.PBOT_SEARCH_CACHE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { embedding: { url, model } } }));
  return root;
}

async function interruptAfterBatch(root, rebuild = false) {
  const controller = new AbortController();
  await assert.rejects(syncWorkspaceSearchIndex(root, {
    rebuild,
    signal: controller.signal,
    onProgress(progress) {
      const live = inspectWorkspaceSearchIndex(root);
      assert.equal(live.refreshing, true);
      assert.deepEqual(live.progress, progress);
      if (progress.embeddedChunks > 0) controller.abort();
    },
  }), { name: "AbortError" });
}

test("local Ollama: cancelling between batches preserves the snapshot and resumes unchanged chunks", async t => {
  const root = await restartFixture(t);
  await writeFile(join(root, "first.md"), "Original");
  const first = await syncWorkspaceSearchIndex(root);
  const chapters = Array.from({ length: 19 }, (_, i) => "## Section " + i);
  const write = () => writeFile(join(root, "second.md"), chapters.join("\n"));
  await write();
  await interruptAfterBatch(root);
  const interrupted = inspectWorkspaceSearchIndex(root);
  assert.equal(interrupted.indexedAt, first.indexedAt);
  assert.equal(interrupted.refreshing, false);
  assert.equal(interrupted.progress.completedChunks, 17);
  assert.equal(interrupted.progress.totalChunks, 20);
  chapters[0] += "\nNew information";
  await write();
  const resumed = await syncWorkspaceSearchIndex(root, { startup: true });
  assert.equal(resumed.resumedChunks, 15);
  assert.equal(resumed.reusedChunks, 16);
  assert.equal(resumed.embeddedChunks, 4);
  assert.equal(inspectWorkspaceSearchIndex(root).progress, undefined);
  assert.equal((await readdir(first.cacheDir)).length, 2);
});

test("local Ollama: an interrupted rebuild replaces the old snapshot on normal retry", async t => {
  const root = await restartFixture(t);
  await writeFile(join(root, "notes.md"), Array.from({ length: 17 }, (_, i) => "## Section " + i).join("\n"));
  const first = await syncWorkspaceSearchIndex(root);
  await interruptAfterBatch(root, true);
  assert.equal(inspectWorkspaceSearchIndex(root).indexedAt, first.indexedAt);
  const retry = await syncWorkspaceSearchIndex(root);
  assert.equal(retry.resumedChunks, 16);
  assert.equal(retry.embeddedChunks, 1);
  assert.notEqual(retry.indexedAt, first.indexedAt);
  assert.equal((await syncWorkspaceSearchIndex(root)).indexedAt, retry.indexedAt);
});

test("local Ollama: skipping the active session retains its rows across idle and changed refreshes", async t => {
  const root = await restartFixture(t);
  const first = await syncWorkspaceSearchIndex(root);
  const sessionId = "active";
  for (let i = 0; i < 17; i++) {
    const turn = { sessionId, turnId: "turn-" + i };
    await recordMessageCapture(root, "pi", { ...turn, kind: "input", text: "Question " + i });
    await recordMessageCapture(root, "pi", { ...turn, kind: "answer", assistantText: "Answer " + i, completed: true });
  }
  await interruptAfterBatch(root);
  const startup = { startup: true, skipSession: { host: "pi", sessionId } };
  const idle = await syncWorkspaceSearchIndex(root, startup);
  assert.equal(idle.indexedAt, first.indexedAt);
  assert.equal(inspectWorkspaceSearchIndex(root).progress.completedChunks, 16);
  await writeFile(join(root, "notes.md"), "New document");
  const partial = await syncWorkspaceSearchIndex(root, startup);
  assert.equal(partial.messageFiles, 0);
  assert.equal(partial.embeddedChunks, 1);
  const retry = await syncWorkspaceSearchIndex(root);
  assert.equal(retry.resumedChunks, 16);
  assert.equal(retry.embeddedChunks, 1);
  assert.equal(retry.totalChunks, 18);
  assert.equal((await readdir(first.cacheDir)).length, 2);
});

test("local Ollama: real hybrid retrieval, extension changes, incremental reuse and current source boundaries", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-real-search-")));
  const root = join(base, "workspace");
  const previous = process.env.PBOT_SEARCH_CACHE_DIR;
  process.env.PBOT_SEARCH_CACHE_DIR = join(base, "cache");
  const requests = channel("undici:request:create");
  let count = 0;
  const observe = ({ request }) => { if (request.path === "/v1/embeddings") count++; };
  requests.subscribe(observe);
  t.after(async () => {
    requests.unsubscribe(observe);
    if (previous === undefined) delete process.env.PBOT_SEARCH_CACHE_DIR;
    else process.env.PBOT_SEARCH_CACHE_DIR = previous;
    await rm(base, { recursive: true, force: true });
  });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "search", ...args, "--json"], {
    cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: base, PBOT_SEARCH_CACHE_DIR: process.env.PBOT_SEARCH_CACHE_DIR },
  }));
  await mkdir(join(root, ".pbot"), { recursive: true });
  const config = join(root, ".pbot/config.json");
  const write = (path, text) => writeFile(join(root, path), text);
  const search = (query, options = {}) => searchWorkspace(root, { query, ...options });
  const record = (sessionId, turnId, minute, text, answer) => recordMessageCapture(root, "pi", {
    sessionId, turnId, timestamp: "2026-12-19T10:" + minute + ":00Z",
    ...(answer ? { kind: "answer", assistantText: text, completed: true } : { kind: "input", text }),
  });
  await write("release.md", "# 新功能发布\n生产环境故障后必须回滚到上一个稳定版本。");
  await write("travel.md", "# 旅游报销\n出差需要提交纸质火车票和住宿发票。");
  await write("food.md", "# 烘焙\n面团放入烤箱，180度烤15分钟。");
  await write("renewal.md", "# 会员权限\n到期前30天会提醒续费。");
  await write("dev.md", "# 开发机\n本地 PostgreSQL 只接收套接字连接。");
  await write("salt.md", "用盐水泡菠萝，三十分钟后捞出来");
  await write("source.js", 'const token = "IDENTIFIER_7Y2";');
  await write("settings.json", '{"topic":"数据库迁移"}');
  await write("binary.md", Buffer.from([0, 1, 2, 3]));
  await record("release", "first", "00", "生产服务器发布失败后，需要回滚到稳定版本");
  await record("release", "first", "02", "已恢复旧版本", true);
  await record("release", "second", "05", "下一次先在测试环境演练。");
  await writeFile(config, JSON.stringify({ enabled: true, features: { messages: false }, search: { extensions: ["md"] } }));
  const applied = cli("setup", "--url", url, "--model", model, "--manual", "--apply");
  assert.equal(applied.applied, true);
  const saved = JSON.parse(await readFile(config, "utf8"));
  assert.deepEqual(saved.search.extensions, ["md"]);
  const first = cli("index");
  assert.equal(first.docsFiles, 6);
  assert.equal(first.messageFiles, 1);
  assert.equal(first.reusedChunks, 0);
  assert.ok(first.dimensions > 0);
  assert.ok(first.cacheDir.startsWith(join(base, "cache")));
  const idle = await syncWorkspaceSearchIndex(root);
  assert.equal(idle.embeddedChunks, 0);
  assert.equal(idle.indexedAt, first.indexedAt);
  assert.equal(count, 0);

  const paraphrase = "上线失败怎么撤销";
  const both = await search(paraphrase);
  assert.equal(count, 1);
  assert.equal(both.summary.engines.docs, "vector");
  assert.equal(both.docs.items[0].path, "release.md");
  assert.ok(both.conversations.items[0].timelines[0].turns.some(turn => turn.snippet.includes("演练")));
  const hybrid = await search("回滚");
  assert.equal(hybrid.summary.engines.docs, "hybrid");
  assert.equal(hybrid.summary.engines.messages, "hybrid");
  const beforeExact = count;
  assert.equal((await search("回滚", { exact: true })).docs.total, 1);
  assert.equal(count, beforeExact);

  const fromMessages = { scope: "messages", to: "2026-12-19T10:01:00Z" };
  assert.equal((await search("恢复旧版本", fromMessages)).conversations.totalSessions, 0);
  const partial = await search("回滚", fromMessages);
  assert.equal(partial.conversations.items[0].timelines[0].turns[0].completed, false);
  assert.equal((await search("回滚", { scope: "messages", host: "dsh" })).conversations.totalSessions, 0);

  if (process.getuid?.() !== 0) {
    const archive = join(root, both.conversations.items[0].path);
    await chmod(archive, 0);
    try {
      const isolated = cli(paraphrase);
      assert.equal(isolated.docs.items[0].path, "release.md");
      assert.equal(isolated.conversations.totalSessions, 0);
      assert.equal(isolated.summary.warnings.length, 1);
    } finally { await chmod(archive, 0o600); }

    await appendFile(archive, "\n");
    await chmod(archive, 0);
    try {
      const update = cli("index");
      assert.equal(update.removedFiles, 0);
      assert.equal(update.messageFiles, 1);
      assert.equal(update.warnings.length, 1);
      assert.equal(cli(paraphrase).conversations.totalSessions, 0);
    } finally { await chmod(archive, 0o600); }
    const recovered = cli("index");
    assert.equal(recovered.embeddedChunks, 0);
    assert.equal(recovered.reusedChunks, first.totalChunks);
    assert.equal(cli(paraphrase).conversations.totalSessions, 1);
  }

  const positive = [[paraphrase, "release.md"], ["差旅费需要哪些凭证", "travel.md"], ["做面包的温度和时间", "food.md"]];
  const negative = ["量子纠缠实验", "飞行员执照", "xyzzy_987XYZ"];
  let top = 0;
  for (const [query, expected] of positive) {
    const docs = (await search(query, { scope: "docs" })).docs;
    if (docs.items[0]?.path === expected) top++;
    t.diagnostic(JSON.stringify({ query, expected, first: docs.items[0]?.path, results: docs.total }));
  }
  t.diagnostic("paraphrases top-1: " + top + "/" + positive.length);
  for (const query of negative) {
    const docs = (await search(query, { scope: "docs" })).docs;
    t.diagnostic(JSON.stringify({ query, unrelated: docs.total, characters: docs.items.reduce((n, hit) => n + hit.snippet.length, 0) }));
  }

  await record("release", "third", "10", "新增记录 HOT_TAIL");
  assert.equal((await search("HOT_TAIL", { scope: "messages" })).conversations.totalSessions, 1);
  const edited = await syncWorkspaceSearchIndex(root);
  assert.equal(edited.embeddedChunks, 1);
  assert.equal(edited.reusedChunks, first.totalChunks);
  await write("release.md", "FRESH_ONLY");
  await unlink(join(root, "travel.md"));
  const fresh = await search(paraphrase, { scope: "docs" });
  assert.ok(fresh.docs.items.every(item => !["release.md", "travel.md"].includes(item.path)));
  assert.equal((await search("FRESH_ONLY")).docs.items[0].path, "release.md");

  saved.search.extensions = ["js", "json"];
  await writeFile(config, JSON.stringify(saved));
  assert.equal((await search("烘焙", { scope: "docs" })).docs.total, 0);
  const replaced = cli("index");
  assert.equal(replaced.docsFiles, 2);
  assert.equal(replaced.messageFiles, 1);
  assert.equal(replaced.removedFiles, 6);
  assert.equal(replaced.embeddedChunks, 2);
  assert.equal((await search("IDENTIFIER_7Y2")).docs.items[0].path, "source.js");
  assert.equal((await search("数据库迁移")).docs.items[0].path, "settings.json");
  assert.equal(cli("index", "--status").mode, "hybrid");
  assert.equal(cli("index", "--rebuild", "--yes").reusedChunks, 0);

  saved.search.embedding.model = "missing-local-test-model";
  await writeFile(config, JSON.stringify(saved));
  const mismatch = await search("IDENTIFIER_7Y2");
  assert.ok(mismatch.summary.warnings.length);
  assert.equal(mismatch.docs.items[0].path, "source.js");
  const secret = "private-sample";
  await assert.rejects(embedTexts({ url, model: saved.search.embedding.model }, [secret], { timeoutMs: 15000 }),
    error => /HTTP 4\d\d/.test(error.message) && !error.message.includes(secret) && !error.message.includes(saved.search.embedding.model));
  saved.features.search = false;
  await writeFile(config, JSON.stringify(saved));
  assert.equal(cli("index", "--status").mode, "disabled");
  assert.equal(cli("index", "--clear").cleared, true);
});
