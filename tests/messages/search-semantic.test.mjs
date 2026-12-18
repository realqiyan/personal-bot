import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { indexMessages } from "../../dist/services/messages/message-index.js";
import {
  clearWorkspaceMessageIndex,
  inspectWorkspaceMessageIndex,
  syncWorkspaceMessageIndex,
} from "../../dist/services/search/message-qmd-backend.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { MessageFiles } from "../../dist/storage/message-files.js";

test("isolated qmd message index supports semantic/BM25 recall, zero-lag hot-tail merge, deletion hygiene, and clean rollback", async t => {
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

  // Seed two conversations: one with a same-session reversal, one to be deleted later.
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

  const deletable = indexMessages({
    sessionId: "to-delete",
    name: "临时记录",
    branches: [[{
      entryIds: ["d1"],
      inputs: ["记录一条临时的 GHOST_DELETED_TOKEN 方案"],
      assistant: "已暂存 GHOST_DELETED_TOKEN。",
      from: "2026-12-02T09:00:00.000Z",
      to: "2026-12-02T09:01:00.000Z",
      completed: true,
    }]],
  }, undefined, "pi");
  files.save(deletable);

  // Before indexing, workspace_search transparently uses stage-1 lexical backend.
  const beforeIndex = await searchWorkspace(root, { query: "合并", scope: "messages" });
  assert.equal(beforeIndex.summary.engines.messages, "lexical");
  assert.equal(inspectWorkspaceMessageIndex(root).indexed, false);

  // Build isolated message index (attempts real local embed when available, falls back cleanly to BM25 otherwise).
  const synced = await syncWorkspaceMessageIndex(root, { embed: true });
  assert.equal(synced.changedFiles, 2);
  assert.equal(synced.removedFiles, 0);
  assert.equal(synced.totalFiles, 2);
  assert.ok(synced.totalDocs >= 3);
  assert.ok(synced.sqliteBytes > 0);
  const status = inspectWorkspaceMessageIndex(root);
  assert.equal(status.indexed, true);
  assert.equal(status.fileCount, 2);
  assert.ok(status.cacheDir.startsWith(cacheRoot));

  // Verify isolated qmd backend serves query, ranks the matching session highest, and preserves followUps reversal cues.
  const qmdHit = await searchWorkspace(root, { query: "说明书 合并", scope: "messages" });
  assert.ok(qmdHit.summary.engines.messages === "qmd-query" || qmdHit.summary.engines.messages === "qmd-search");
  const reversalConv = qmdHit.conversations.items.find(item => item.id === reversal.id);
  assert.ok(reversalConv);
  assert.ok(reversalConv.followUps?.[0]?.preview.includes("分开各自维护"));
  const deletableConv = qmdHit.conversations.items.find(item => item.id === deletable.id);
  if (deletableConv) {
    assert.ok((reversalConv.score ?? 0) > (deletableConv.score ?? 0));
  }

  // When real embeddings succeeded, a paraphrased query with minimal literal overlap also recalls the discussion.
  if (synced.embedded) {
    const paraphrase = await searchWorkspace(root, { query: "多款命令行指南应该放在一起还是拆分", scope: "messages" });
    assert.equal(paraphrase.summary.engines.messages, "qmd-query");
    assert.ok(paraphrase.conversations.items.some(item => item.id === reversal.id));
  }

  // Exact mode bypasses qmd and uses rg strictly.
  const exactRes = await searchWorkspace(root, { query: "GHOST_DELETED_TOKEN", scope: "messages", exact: true });
  assert.equal(exactRes.summary.engines.messages, "rg");
  assert.equal(exactRes.conversations.totalSessions, 1);

  // Hot-tail real-time merge: write a brand-new cross-host override WITHOUT re-syncing index.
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
  const hotTailHit = await searchWorkspace(root, { query: "HOT_TAIL_OVERRIDE_TOKEN", scope: "messages" });
  assert.ok(hotTailHit.conversations.items.length >= 1);
  assert.equal(hotTailHit.conversations.items[0].host, "antigravity");

  // Deletion hygiene BEFORE re-sync: deleting a YAML removes it from search results immediately (no ghost hits).
  const deletedYaml = join(root, ".pbot/messages/2026/12", `${deletable.id}.yaml`);
  await rm(deletedYaml);
  const afterDelete = await searchWorkspace(root, { query: "GHOST_DELETED_TOKEN", scope: "messages" });
  assert.equal(afterDelete.conversations.items.some(item => item.id === deletable.id), false);

  // Incremental re-sync reflects the deletion and hot-tail addition cleanly.
  const resynced = await syncWorkspaceMessageIndex(root, { embed: false });
  assert.equal(resynced.removedFiles, 1);
  assert.equal(resynced.changedFiles, 1);
  assert.equal(resynced.totalFiles, 2);

  // features.messages: false blocks message recall even when derived index exists.
  const disabled = await searchWorkspace(root, { query: "HOT_TAIL_OVERRIDE_TOKEN" }, { includeMessages: false });
  assert.equal(disabled.conversations.totalSessions, 0);

  // CLI `pbot message index --status` and `--clear` work end-to-end without touching original YAML files.
  const cli = resolve("bin/pbot.mjs");
  const runCli = args => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--workspace", root, "--json"], {
    cwd: root,
    env: { ...process.env, PBOT_SEARCH_CACHE_DIR: cacheRoot },
    encoding: "utf8",
  }));
  const cliStatus = runCli(["message", "index", "--status"]);
  assert.equal(cliStatus.indexed, true);
  const cliClear = runCli(["message", "index", "--clear"]);
  assert.equal(cliClear.cleared, true);
  assert.equal(inspectWorkspaceMessageIndex(root).indexed, false);
  // Original YAML archives remain completely intact.
  const remainingYaml = join(root, ".pbot/messages/2026/12", `${reversal.id}.yaml`);
  assert.equal((await stat(remainingYaml)).isFile(), true);

  // Clear helper is idempotent.
  assert.equal(clearWorkspaceMessageIndex(root).cleared, false);
});
