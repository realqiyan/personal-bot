import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseMessageCommand } from "../../dist/extension/messages/command.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { indexMessages } from "../../dist/services/messages/message-index.js";
import {
  clearWorkspaceMessageIndex,
  inspectWorkspaceMessageIndex,
  syncWorkspaceMessageIndex,
} from "../../dist/services/search/message-qmd-backend.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { MessageFiles } from "../../dist/storage/message-files.js";
import {
  clearMessageSearchCache,
  messageSearchCachePaths,
  readSearchCacheManifest,
  syncMessageProjections,
  withSearchCacheLock,
  writeSearchCacheManifest,
} from "../../dist/storage/search-cache.js";

test("search-cache enforces workspace isolation, private permissions, workspaceRoot verification, and exclusive locking", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-cache-unit-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const wsA = join(base, "ws-a");
  const wsB = join(base, "ws-b");
  const cacheRoot = join(base, "cache-root");
  await Promise.all([mkdir(wsA), mkdir(wsB), mkdir(cacheRoot)]);

  const prevCacheDir = process.env.PBOT_SEARCH_CACHE_DIR;
  process.env.PBOT_SEARCH_CACHE_DIR = cacheRoot;
  t.after(() => {
    if (prevCacheDir === undefined) delete process.env.PBOT_SEARCH_CACHE_DIR;
    else process.env.PBOT_SEARCH_CACHE_DIR = prevCacheDir;
  });

  const pathsA = messageSearchCachePaths(wsA);
  const pathsB = messageSearchCachePaths(wsB);
  assert.notEqual(pathsA.cacheDir, pathsB.cacheDir);

  const archiveA = indexMessages({
    sessionId: "a1",
    name: "Workspace A",
    branches: [[{ entryIds: ["e1"], inputs: ["A secret"], assistant: "A reply", from: "2026-12-01T00:00:00Z", to: "2026-12-01T00:01:00Z", completed: true }]],
  }, undefined, "pi");
  const reportA = syncMessageProjections(wsA, pathsA, [{ relPath: "2026/12/pi-01-a1.yaml", mtimeMs: 1000, size: 100, archive: archiveA }]);
  // Projection alone must NOT advance manifest.json before qmd update succeeds.
  assert.equal(readSearchCacheManifest(pathsA, wsA), undefined);
  writeSearchCacheManifest(pathsA, { ...reportA.manifest, indexedAt: "2026-12-01T00:02:00Z", embedded: false });
  assert.ok(readSearchCacheManifest(pathsA, wsA));
  assert.equal(readSearchCacheManifest(pathsA, wsB), undefined);

  if (process.platform !== "win32") {
    assert.equal((await stat(pathsA.cacheDir)).mode & 0o777, 0o700);
    assert.equal((await stat(pathsA.manifestFile)).mode & 0o777, 0o600);
  }

  // Exclusive lock rejects concurrent writers on the same workspace while allowing other workspaces.
  await withSearchCacheLock(pathsA, async () => {
    await assert.rejects(() => withSearchCacheLock(pathsA, () => {}), /正在更新中/);
    const okB = await withSearchCacheLock(pathsB, () => "isolated-b");
    assert.equal(okB, "isolated-b");
  });

  // Clearing wsB never affects wsA.
  await clearMessageSearchCache(wsB);
  assert.ok(readSearchCacheManifest(pathsA, wsA));

  // parseMessageCommand handles index flags and rejects conflicting combinations.
  assert.deepEqual(parseMessageCommand("index"), { kind: "index", mode: "sync", rebuild: false, embed: true });
  assert.deepEqual(parseMessageCommand("index --rebuild --no-embed"), { kind: "index", mode: "sync", rebuild: true, embed: false });
  assert.deepEqual(parseMessageCommand("index --status"), { kind: "index", mode: "status" });
  assert.deepEqual(parseMessageCommand("index --clear"), { kind: "index", mode: "clear" });
  assert.throws(() => parseMessageCommand("index --status --clear"));
  assert.throws(() => parseMessageCommand("index --status --no-embed"));
  assert.throws(() => parseMessageCommand("index --clear --no-embed"));
});

test("isolated qmd message index supports semantic/BM25 recall, in-place edits, failure recovery, deletion hygiene, and clean rollback", async t => {
  const probe = spawnSync("qmd", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return t.skip("qmd CLI is not installed");

  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-msg-semantic-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const root = join(base, "workspace");
  const cacheRoot = join(base, "cache-root");
  await mkdir(join(root, ".pbot"), { recursive: true });
  await mkdir(cacheRoot, { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true }));

  const prevCacheDir = process.env.PBOT_SEARCH_CACHE_DIR;
  process.env.PBOT_SEARCH_CACHE_DIR = cacheRoot;
  t.after(() => {
    if (prevCacheDir === undefined) delete process.env.PBOT_SEARCH_CACHE_DIR;
    else process.env.PBOT_SEARCH_CACHE_DIR = prevCacheDir;
  });

  // Seed two conversations: one with a same-session reversal, one to be edited in-place and then deleted.
  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  const reversal = indexMessages({
    sessionId: "manual-policy",
    name: "工具手册策略",
    branches: [[
      {
        entryIds: ["e1"],
        inputs: ["把两个独立 CLI 的说明书合并到同一个文件里"],
        assistant: "好的，先按合并草案整理。",
        from: "2026-12-01T09:00:00.000Z",
        to: "2026-12-01T09:02:00.000Z",
        completed: true,
      },
      {
        entryIds: ["e2"],
        inputs: ["算了太乱了，还是分开各自维护吧"],
        assistant: "已改为独立维护。",
        from: "2026-12-01T09:10:00.000Z",
        to: "2026-12-01T09:12:00.000Z",
        completed: true,
      },
    ]],
  }, undefined, "pi");
  files.save(reversal);

  const mutable = indexMessages({
    sessionId: "mutable-sess",
    name: "可变记录",
    branches: [[{
      entryIds: ["d1"],
      inputs: ["记录一条旧方案 OLD_REPLACED_TOKEN"],
      assistant: "已暂存 OLD_REPLACED_TOKEN。",
      from: "2026-12-02T09:00:00.000Z",
      to: "2026-12-02T09:01:00.000Z",
      completed: true,
    }]],
  }, undefined, "pi");
  files.save(mutable);

  // Before indexing, workspace_search transparently uses stage-1 lexical backend.
  const beforeIndex = await searchWorkspace(root, { query: "合并", scope: "messages" });
  assert.equal(beforeIndex.summary.engines.messages, "lexical");
  assert.equal(inspectWorkspaceMessageIndex(root).indexed, false);

  // 1. BM25-only build (`embed: false`) sets embedded=false and searches via `qmd-search` without misleading query warnings.
  const bm25Sync = await syncWorkspaceMessageIndex(root, { embed: false });
  assert.equal(bm25Sync.embedded, false);
  assert.equal(inspectWorkspaceMessageIndex(root).embedded, false);
  const bm25Hit = await searchWorkspace(root, { query: "OLD_REPLACED_TOKEN", scope: "messages" });
  assert.equal(bm25Hit.summary.engines.messages, "qmd-search");
  assert.equal(bm25Hit.summary.warnings.length, 0);

  // 2. Full semantic build (attempts real local embed when available).
  const synced = await syncWorkspaceMessageIndex(root, { embed: true });
  assert.equal(synced.totalFiles, 2);
  assert.ok(synced.totalDocs >= 3);
  assert.ok(synced.sqliteBytes > 0);
  const status = inspectWorkspaceMessageIndex(root);
  assert.equal(status.indexed, true);
  assert.equal(status.embedded, synced.embedded);
  assert.equal(status.fileCount, 2);
  assert.ok(status.cacheDir.startsWith(cacheRoot));

  // Verify isolated qmd backend serves query, ranks the matching session highest, and preserves followUps reversal cues.
  const qmdHit = await searchWorkspace(root, { query: "说明书 合并", scope: "messages" });
  assert.ok(qmdHit.summary.engines.messages === "qmd-query" || qmdHit.summary.engines.messages === "qmd-search");
  const reversalConv = qmdHit.conversations.items.find(item => item.id === reversal.id);
  assert.ok(reversalConv);
  assert.ok(reversalConv.followUps?.[0]?.preview.includes("分开各自维护"));

  if (synced.embedded) {
    const paraphrase = await searchWorkspace(root, { query: "多款命令行指南应该放在一起还是拆分", scope: "messages" });
    assert.equal(paraphrase.summary.engines.messages, "qmd-query");
    assert.ok(paraphrase.conversations.items.some(item => item.id === reversal.id));
  }

  // Exact mode and search.engine="rg" bypass qmd cleanly.
  const exactRes = await searchWorkspace(root, { query: "OLD_REPLACED_TOKEN", scope: "messages", exact: true });
  assert.equal(exactRes.summary.engines.messages, "rg");
  assert.equal(exactRes.conversations.totalSessions, 1);

  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "rg" } }));
  const rgConfigRes = await searchWorkspace(root, { query: "OLD_REPLACED_TOKEN", scope: "messages" });
  assert.equal(rgConfigRes.summary.engines.messages, "lexical");
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true }));

  // 3. In-place edit of an ALREADY indexed YAML without re-sync: old token yields no ghost hit, new token is immediately visible.
  const updatedMutable = {
    ...mutable,
    exchanges: [{
      ...mutable.exchanges[0],
      inputs: ["已原地修改为 NEW_INPLACE_TOKEN 方案"],
      assistant: "已替换为 NEW_INPLACE_TOKEN。",
      to: "2026-12-02T09:05:00.000Z",
    }],
  };
  files.save(updatedMutable);
  const oldGhost = await searchWorkspace(root, { query: "OLD_REPLACED_TOKEN", scope: "messages" });
  assert.equal(oldGhost.conversations.items.some(item => item.id === mutable.id), false);
  const newInPlace = await searchWorkspace(root, { query: "NEW_INPLACE_TOKEN", scope: "messages" });
  assert.ok(newInPlace.conversations.items.some(item => item.id === mutable.id));

  // 4. Failed `qmd update` must NOT advance manifest watermark; new session stays visible via hot-tail and recovers on retry.
  await recordMessageCapture(root, "antigravity", {
    kind: "input",
    sessionId: "hot-tail-override",
    turnId: "t1",
    text: "最新推翻决定：关于 HOT_TAIL_OVERRIDE_TOKEN 立即改用新策略",
    timestamp: "2026-12-18T12:00:00.000Z",
  });
  await recordMessageCapture(root, "antigravity", {
    kind: "answer",
    sessionId: "hot-tail-override",
    turnId: "t1",
    assistantText: "已按 HOT_TAIL_OVERRIDE_TOKEN 新策略执行。",
    completed: true,
    timestamp: "2026-12-18T12:01:00.000Z",
  });
  const prevPath = process.env.PATH;
  process.env.PATH = join(base, "empty-bin");
  try {
    await assert.rejects(() => syncWorkspaceMessageIndex(root, { embed: false }), /qmd update/);
  } finally {
    process.env.PATH = prevPath;
  }
  const hotTailHit = await searchWorkspace(root, { query: "HOT_TAIL_OVERRIDE_TOKEN", scope: "messages" });
  assert.ok(hotTailHit.conversations.items.length >= 1);
  assert.equal(hotTailHit.conversations.items[0].host, "antigravity");

  // 5. Deletion hygiene BEFORE re-sync, followed by recovery sync.
  const deletedYaml = join(root, ".pbot/messages/2026/12", `${mutable.id}.yaml`);
  await rm(deletedYaml);
  const afterDelete = await searchWorkspace(root, { query: "NEW_INPLACE_TOKEN", scope: "messages" });
  assert.equal(afterDelete.conversations.items.some(item => item.id === mutable.id), false);

  const resynced = await syncWorkspaceMessageIndex(root, { embed: false });
  assert.equal(resynced.removedFiles, 1);
  assert.equal(resynced.changedFiles, 1);
  assert.equal(resynced.totalFiles, 2);

  // 6. Rebuild cleans old SQLite and regenerates cleanly.
  const rebuilt = await syncWorkspaceMessageIndex(root, { rebuild: true, embed: false });
  assert.equal(rebuilt.totalFiles, 2);
  assert.ok(rebuilt.sqliteBytes > 0);

  // 7. features.messages: false blocks search & sync, but still permits `--status` and `--clear` cleanup via CLI.
  const disabled = await searchWorkspace(root, { query: "HOT_TAIL_OVERRIDE_TOKEN" }, { includeMessages: false });
  assert.equal(disabled.conversations.totalSessions, 0);

  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { messages: false } }));
  const cli = resolve("bin/pbot.mjs");
  const runCli = args => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--workspace", root, "--json"], {
    cwd: root,
    env: { ...process.env, PBOT_SEARCH_CACHE_DIR: cacheRoot },
    encoding: "utf8",
  }));
  assert.throws(() => runCli(["message", "index", "--no-embed"]));
  const cliStatus = runCli(["message", "index", "--status"]);
  assert.equal(cliStatus.indexed, true);
  const cliClear = runCli(["message", "index", "--clear"]);
  assert.equal(cliClear.cleared, true);
  assert.equal(inspectWorkspaceMessageIndex(root).indexed, false);

  // Original YAML archives remain completely intact.
  const remainingYaml = join(root, ".pbot/messages/2026/12", `${reversal.id}.yaml`);
  assert.equal((await stat(remainingYaml)).isFile(), true);
  assert.equal((await clearWorkspaceMessageIndex(root)).cleared, false);
});
