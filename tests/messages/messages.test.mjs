import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseMessageCommand } from "../../dist/extension/messages/command.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { indexMessages } from "../../dist/services/messages/message-index.js";
import { checkMessageMigrationNotice, inspectWorkspaceMessages, migrateWorkspaceMessages } from "../../dist/services/messages/message-migrate.js";
import { readWorkspaceMessages, searchWorkspaceMessages } from "../../dist/services/messages/message-query.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { readWorkspaceThread } from "../../dist/services/search/conversation-thread.js";
import { readWorkspaceConfig, workspaceSearchConfig } from "../../dist/services/workspace/workspace-config.js";
import { MessageFiles } from "../../dist/storage/message-files.js";
import { splitLegacyExchangeText } from "../../dist/storage/message-format.js";

test("messages store structured inputs and assistant fields in .pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-messages-yaml-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "sess-a",
    turnId: "t1",
    text: "第一行问题\n第二行补充说明",
    timestamp: "2026-11-27T10:00:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "sess-a",
    turnId: "t1",
    text: "追加约束：不要单行转义",
    timestamp: "2026-11-27T10:00:30.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "answer",
    sessionId: "sess-a",
    turnId: "t1",
    assistantText: "结论第一段。\n\n结论第二段含 `code` 与关键标记 YAML_SENTINEL。",
    completed: true,
    timestamp: "2026-11-27T10:01:00.000Z",
  });

  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  const [archive] = files.list();
  assert.ok(archive);
  assert.equal(archive.id, "pi-27-sess-a");
  assert.equal(archive.exchanges.length, 1);
  assert.deepEqual(archive.exchanges[0].inputs, ["第一行问题\n第二行补充说明", "追加约束：不要单行转义"]);
  assert.equal(archive.exchanges[0].assistant, "结论第一段。\n\n结论第二段含 `code` 与关键标记 YAML_SENTINEL。");

  const bucketDir = join(root, ".pbot/messages/2026/11");
  const names = await readdir(bucketDir);
  assert.deepEqual(names, ["pi-27-sess-a.yaml"]);

  const yamlText = await readFile(join(bucketDir, names[0]), "utf8");
  assert.equal(yamlText.includes("用户："), false);
  assert.equal(yamlText.includes("助手："), false);
  assert.equal(yamlText.includes("\\n"), false);
  assert.ok(yamlText.includes("第一行问题\n"));
  assert.ok(yamlText.includes("结论第二段含 `code` 与关键标记 YAML_SENTINEL。"));

  // Next-day turn in the same session stays in the original <host>-<dd>-<sessionId>.yaml file.
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "sess-a",
    turnId: "t2",
    text: "次日继续追问",
    timestamp: "2026-11-28T09:00:00.000Z",
  });
  assert.deepEqual(await readdir(bucketDir), ["pi-27-sess-a.yaml"]);
  assert.equal(files.read("pi-27-sess-a")?.exchanges.length, 2);

  const status = inspectWorkspaceMessages(root);
  assert.equal(status.count, 1);
  assert.equal(status.legacyCount, 0);
  assert.deepEqual(status.warnings, []);
});

test("splitLegacyExchangeText splits 0.4 user/assistant markers cleanly across edge cases", () => {
  assert.deepEqual(splitLegacyExchangeText("用户：\n你好\n\n助手：\n收到"), {
    inputs: ["你好"],
    assistant: "收到",
  });
  assert.deepEqual(splitLegacyExchangeText("用户：\n问题1\n\n用户：\n补充2\n\n助手：\n最终答复"), {
    inputs: ["问题1", "补充2"],
    assistant: "最终答复",
  });
  assert.deepEqual(splitLegacyExchangeText("用户：\n尚未回复的问题"), {
    inputs: ["尚未回复的问题"],
  });
  assert.deepEqual(splitLegacyExchangeText("助手：\n仅助手续跑"), {
    inputs: [],
    assistant: "仅助手续跑",
  });
});

test("migrate converts legacy .pbot/history/raw JSON into .pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-messages-migrate-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const defaults = workspaceSearchConfig(undefined);
  assert.equal(defaults.engine, "auto");
  assert.equal(defaults.refreshOnStart, false);
  assert.ok(defaults.extensions.includes("md"));
  assert.equal(defaults.include, undefined);
  assert.deepEqual(defaults.exclude, ["scratch"]);

  await mkdir(join(root, ".pbot/history/raw/2026/10"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "invalid" } }));
  const badSearchCfg = await readWorkspaceConfig(root);
  assert.equal(badSearchCfg.enabled, false);
  assert.ok(badSearchCfg.error?.includes("search.engine"));

  // Seed a legacy 0.4 monthly JSON file and a legacy 0.4 flat JSON file under .pbot/history/raw/.
  const monthlyJsonId = "legacy-monthly-1";
  const flatJsonId = "legacy-flat-2";
  await writeFile(
    join(root, ".pbot/history/raw/2026/10", `${monthlyJsonId}.json`),
    JSON.stringify({
      host: "pi",
      id: monthlyJsonId,
      sessionId: "s-monthly",
      name: "旧月度会话",
      exchanges: [{
        id: `${monthlyJsonId}:0:e1`,
        entryIds: ["e1"],
        text: "用户：\n第一问\n\n用户：\n追问\n\n助手：\n旧版回答\n第二行",
        from: "2026-10-15T08:00:00.000Z",
        to: "2026-10-15T08:01:00.000Z",
        completed: true,
      }],
      branches: [[`${monthlyJsonId}:0:e1`]],
    }),
  );
  await writeFile(
    join(root, ".pbot/history/raw", `${flatJsonId}.json`),
    JSON.stringify({
      host: "dsh",
      id: flatJsonId,
      sessionId: "s-flat",
      name: "",
      exchanges: [{
        id: `${flatJsonId}:0:e2`,
        entryIds: ["e2"],
        text: "用户：\n旧版顶层问题\n\n助手：\n旧版顶层回答",
        from: "2026-11-02T09:00:00.000Z",
        to: "2026-11-02T09:01:00.000Z",
        completed: true,
      }],
      branches: [[`${flatJsonId}:0:e2`]],
    }),
  );

  const configBefore = JSON.stringify({ enabled: true });
  await writeFile(join(root, ".pbot/config.json"), configBefore);

  assert.equal(inspectWorkspaceMessages(root).count, 0);
  assert.equal(inspectWorkspaceMessages(root).legacyCount, 2);
  assert.ok(checkMessageMigrationNotice(root)?.includes("pbot message migrate"));

  const dryRun = migrateWorkspaceMessages(root, { dryRun: true });
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.moved.length, 2);
  assert.equal(dryRun.skipped.length, 0);
  assert.equal(dryRun.errors.length, 0);

  const migrated = migrateWorkspaceMessages(root);
  assert.equal(migrated.dryRun, false);
  assert.deepEqual(migrated.moved, dryRun.moved);
  assert.equal(migrated.skipped.length, 0);
  assert.equal(migrated.errors.length, 0);
  assert.equal(await readFile(join(root, ".pbot/config.json"), "utf8"), configBefore);
  // Migrate-only: legacy source files are preserved untouched and repeated runs are idempotent.
  assert.deepEqual(await readdir(join(root, ".pbot/history/raw/2026/10")), [`${monthlyJsonId}.json`]);
  assert.ok((await readdir(join(root, ".pbot/history/raw"))).includes(`${flatJsonId}.json`));
  assert.equal(checkMessageMigrationNotice(root), undefined);
  assert.equal(inspectWorkspaceMessages(root).count, 2);
  assert.equal(inspectWorkspaceMessages(root).legacyCount, 0);

  const repeat = migrateWorkspaceMessages(root);
  assert.deepEqual(repeat.moved, []);
  assert.deepEqual(repeat.skipped, []);
  assert.deepEqual(repeat.errors, []);

  assert.deepEqual(await readdir(join(root, ".pbot/messages/2026/10")), ["pi-15-s-monthly.yaml"]);
  assert.deepEqual(await readdir(join(root, ".pbot/messages/2026/11")), ["dsh-02-s-flat.yaml"]);

  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  const converted = files.read("pi-15-s-monthly");
  assert.ok(converted);
  assert.equal(converted.id, "pi-15-s-monthly");
  assert.equal(converted.exchanges[0].id, "pi-15-s-monthly:0:e1");
  assert.deepEqual(converted.exchanges[0].inputs, ["第一问", "追问"]);
  assert.equal(converted.exchanges[0].assistant, "旧版回答\n第二行");
});

test("workspace_search returns grouped docs and conversations, respects scope/exact/filters, and supports workspace_thread", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-workspace-search-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, ".pbot"), { recursive: true });
  await mkdir(join(root, "knowledge/options"), { recursive: true });
  await mkdir(join(root, "projects/alpha"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "lexical" } }));
  await writeFile(join(root, "knowledge/options/wheel.md"), [
    "# Wheel 策略手册",
    "",
    "卖出看跌期权被行权后进入持仓阶段。",
    "目标关键字：SHARED_TOPIC_TOKEN 与行权处理。",
  ].join("\n"));
  await writeFile(join(root, "projects/alpha/README.md"), "# Alpha 项目\n\n仅在项目文档中的 ALPHA_ONLY_TOKEN。\n");

  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "cross-month",
    text: "讨论 SHARED_TOPIC_TOKEN 在十月底的方案",
    timestamp: "2026-10-31T23:50:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "answer",
    sessionId: "cross-month",
    assistantText: "十月初步方案已定。\n补充多行说明。",
    completed: true,
    timestamp: "2026-10-31T23:55:00.000Z",
  });
  await recordMessageCapture(root, "claude", {
    kind: "input",
    sessionId: "nov-sess",
    text: "十一月独立任务 MSG_ONLY_TOKEN",
    timestamp: "2026-11-05T10:00:00.000Z",
  });
  await recordMessageCapture(root, "claude", {
    kind: "answer",
    sessionId: "nov-sess",
    assistantText: "十一月任务完成。",
    completed: true,
    timestamp: "2026-11-05T10:05:00.000Z",
  });
  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  files.save(indexMessages({
    sessionId: "undated",
    name: "无时间戳会话",
    branches: [[{ entryIds: ["u1", "a1"], inputs: ["无时间问题"], assistant: "无时间回答", from: "", to: "", completed: true }]],
  }, undefined, "pi"));
  assert.deepEqual(await readdir(join(root, ".pbot/messages/unknown")), ["pi-undated.yaml"]);

  // Default scope ("all") searches both docs and messages in separate groups with timestamps.
  const combined = await searchWorkspace(root, { query: "SHARED_TOPIC_TOKEN" });
  assert.equal(combined.summary.scope, "all");
  assert.equal(combined.docs.total, 1);
  assert.equal(combined.docs.items[0].path, "knowledge/options/wheel.md");
  assert.equal(combined.docs.items[0].line, 4);
  assert.ok(!Number.isNaN(Date.parse(combined.docs.items[0].updatedAt)));
  assert.equal(combined.conversations.totalSessions, 1);
  const convHit = combined.conversations.items[0];
  assert.ok(convHit);
  assert.equal(convHit.path, ".pbot/messages/2026/10/pi-31-cross-month.yaml");
  assert.equal(convHit.matchedTurns, 1);
  assert.equal(convHit.timelines[0].turns[0].speaker, "user");
  assert.ok(typeof convHit.timelines[0].turns[0].line === "number" && convHit.timelines[0].turns[0].line > 1);
  const yamlLines = (await readFile(join(root, convHit.path), "utf8")).split(/\r?\n/);
  assert.ok(yamlLines[convHit.timelines[0].turns[0].line - 1].includes("SHARED_TOPIC_TOKEN"));

  // pathPrefix narrows automatically to docs.
  const prefixed = await searchWorkspace(root, { query: "ALPHA_ONLY_TOKEN", pathPrefix: "projects/" });
  assert.equal(prefixed.summary.scope, "docs");
  assert.equal(prefixed.docs.total, 1);
  assert.equal(prefixed.docs.items[0].path, "projects/alpha/README.md");
  assert.equal(prefixed.conversations.totalSessions, 0);

  // host filter narrows automatically to messages.
  const hostFiltered = await searchWorkspace(root, { query: "MSG_ONLY_TOKEN", host: "claude" });
  assert.equal(hostFiltered.summary.scope, "messages");
  assert.equal(hostFiltered.docs.total, 0);
  assert.equal(hostFiltered.conversations.totalSessions, 1);
  assert.equal(hostFiltered.conversations.items[0].host, "claude");
  assert.equal(hostFiltered.conversations.items[0].path, ".pbot/messages/2026/11/claude-05-nov-sess.yaml");

  // Multi-token match in default mode vs exact mode.
  const multiToken = await searchWorkspace(root, { query: "SHARED_TOPIC_TOKEN 补充多行说明", scope: "messages" });
  assert.equal(multiToken.conversations.totalSessions, 1);
  assert.equal(multiToken.conversations.items[0].timelines[0].turns[0].speaker, "both");
  const exactMiss = await searchWorkspace(root, { query: "SHARED_TOPIC_TOKEN 补充多行说明", scope: "messages", exact: true });
  assert.equal(exactMiss.conversations.totalSessions, 0);

  const docsOnly = await searchWorkspace(root, { query: "SHARED_TOPIC_TOKEN", scope: "docs" });
  assert.equal(docsOnly.docs.total, 1);
  assert.equal(docsOnly.conversations.totalSessions, 0);

  // workspace_thread reads by archiveId or exchangeId.
  const thread = readWorkspaceThread(root, { id: convHit.timelines[0].turns[0].id });
  assert.equal(thread.id, convHit.id);
  assert.equal(thread.turns.length, 1);
  assert.equal(thread.turns[0].isAnchor, true);

  // CLI `pbot search`, `pbot message thread`, and `pbot message status` work from both standalone and bundled plugin CLI.
  const bundled = fileURLToPath(new URL("../../lib/antigravity-plugin/lib/extension/cli.js", import.meta.url));
  const standalone = fileURLToPath(new URL("../../bin/pbot.mjs", import.meta.url));
  const run = (entry, args) => JSON.parse(execFileSync(process.execPath, [entry, ...args, "--workspace", root, "--json"],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const cliSearch = run(bundled, ["search", "SHARED_TOPIC_TOKEN"]);
  assert.equal(cliSearch.docs.total, 1);
  assert.equal(cliSearch.conversations.totalSessions, 1);
  const cliThread = run(standalone, ["message", "thread", convHit.id, "--view", "user_only"]);
  assert.equal(cliThread.view, "user_only");
  assert.equal(cliThread.turns[0].assistant, undefined);
  const cliStatus = run(standalone, ["message", "status"]);
  assert.equal(cliStatus.count, 3);
  assert.equal(cliStatus.legacyCount, 0);

  // Internal message reader still supports dsh Web UI session/exchange reading.
  const msgList = searchWorkspaceMessages(root, { host: "claude" });
  assert.equal(msgList.total, 1);
  const sessionNode = readWorkspaceMessages(root, msgList.matches[0].id);
  assert.equal(sessionNode.kind, "session");
  assert.equal(sessionNode.children.length, 1);
  const exchangeNode = readWorkspaceMessages(root, sessionNode.children[0].id);
  assert.equal(exchangeNode.kind, "exchange");
  assert.deepEqual(exchangeNode.inputs, ["十一月独立任务 MSG_ONLY_TOKEN"]);
  assert.equal(exchangeNode.assistant, "十一月任务完成。");
});

test("parseMessageCommand handles status, migrate, search, thread, and JSON message search", () => {
  assert.deepEqual(parseMessageCommand(""), { kind: "status" });
  assert.deepEqual(parseMessageCommand("status"), { kind: "status" });
  assert.deepEqual(parseMessageCommand("migrate"), { kind: "migrate", dryRun: false });
  assert.deepEqual(parseMessageCommand("migrate --dry-run"), { kind: "migrate", dryRun: true });
  assert.deepEqual(parseMessageCommand("search"), { kind: "search", input: {} });
  assert.deepEqual(parseMessageCommand("search 关键决策"), { kind: "search", input: { query: "关键决策" } });
  assert.deepEqual(parseMessageCommand("thread pi-01-abc"), { kind: "thread", input: { id: "pi-01-abc" } });
  assert.deepEqual(parseMessageCommand('{"query":"abc"}'), { kind: "search", input: { query: "abc" } });
  assert.throws(() => parseMessageCommand("migrate --unknown"));
  assert.throws(() => parseMessageCommand("summary"));
  assert.throws(() => parseMessageCommand("invalid"));
});
