import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { callWorkspaceSearchTool } from "../../dist/extension/mcp/search.js";
import { runSearchCommand } from "../../dist/extension/messages/command.js";
import { projectAntigravityTranscript } from "../../dist/integrations/hosts/antigravity/adapter.js";
import { parsePromptEvent, promptHooks } from "../../dist/integrations/hosts/prompt-hooks.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { indexMessages } from "../../dist/services/messages/message-index.js";
import { checkMessageMigrationNotice, inspectWorkspaceMessages, migrateWorkspaceMessages } from "../../dist/services/messages/message-migrate.js";
import { searchWorkspaceMessages } from "../../dist/services/messages/message-query.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { initializeWorkspaceConfig, readWorkspaceConfig, workspaceFeatures } from "../../dist/services/workspace/workspace-config.js";
import { MessageFiles } from "../../dist/storage/message-files.js";
import { splitLegacyExchangeText } from "../../dist/storage/message-format.js";

test("legacy 0.4.19 features.history config stays compatible and upgrades cleanly on init", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-cfg-legacy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"), { recursive: true });

  // features.history: true is accepted without error and defaults all features to true.
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    features: { prompts: true, skills: true, mcp: true, history: true },
  }));
  const cfgTrue = await readWorkspaceConfig(root);
  assert.equal(cfgTrue.enabled, true);
  assert.equal(cfgTrue.error, undefined);
  assert.deepEqual(workspaceFeatures(cfgTrue), {
    prompts: true,
    skills: true,
    mcp: true,
    messages: true,
    workers: true,
    search: true,
  });

  // features.history: false maps to messages: false when messages is unset.
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    features: { history: false },
  }));
  const cfgFalse = await readWorkspaceConfig(root);
  assert.equal(cfgFalse.enabled, true);
  assert.equal(workspaceFeatures(cfgFalse).messages, false);
  assert.equal(workspaceFeatures(cfgFalse).search, true);

  // initializeWorkspaceConfig upgrades legacy features.history into features.messages cleanly.
  await initializeWorkspaceConfig(root);
  const upgraded = await readWorkspaceConfig(root);
  assert.equal(upgraded.enabled, true);
  assert.equal(upgraded.features?.messages, false);
  const saved = JSON.parse(await readFile(join(root, ".pbot/config.json"), "utf8"));
  assert.equal("history" in saved.features, false);
  assert.equal(saved.features.messages, false);

  // Invalid search.embedding configurations (non-HTTP URLs, empty model, bad apiKey) are rejected.
  for (const badEmbedding of [
    { url: "file:///etc/passwd", model: "test" },
    { url: "not-a-url", model: "test" },
    { url: "http://127.0.0.1:11434/v1", model: "   " },
    { url: "http://127.0.0.1:11434/v1", model: "test", apiKey: 123 },
    { url: "http://127.0.0.1:11434/v1", model: "test", extra: true },
  ]) {
    await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
      enabled: true,
      search: { embedding: badEmbedding },
    }));
    const bad = await readWorkspaceConfig(root);
    assert.equal(bad.enabled, false);
    assert.ok(bad.error?.includes("search.embedding"), `expected search.embedding error for ${JSON.stringify(badEmbedding)}`);
  }
});

test("MessageFiles reclaims stale locks and enforces mutual exclusion between host writes and migration", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-lock-stale-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, ".pbot/messages");
  await mkdir(dir, { recursive: true });
  const files = new MessageFiles(dir, "pi");

  // 1. Stale lock owned by a dead PID is reclaimed automatically.
  const deadLock = join(dir, ".write-pi");
  await mkdir(deadLock);
  await writeFile(join(deadLock, "owner.json"), JSON.stringify({ pid: 99999999, startedAt: Date.now() }));
  assert.equal(files.control(() => "reclaimed-dead-pid"), "reclaimed-dead-pid");

  // 2. Stale lock without owner.json but older than 30s is reclaimed automatically.
  await mkdir(deadLock);
  const oldTime = new Date(Date.now() - 60_000);
  await utimes(deadLock, oldTime, oldTime);
  assert.equal(files.control(() => "reclaimed-old-mtime"), "reclaimed-old-mtime");

  // 3. Live PID lock is NEVER reclaimed even when its directory mtime is older than 30s.
  await mkdir(deadLock);
  await writeFile(join(deadLock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() - 60_000, token: "live-test" }));
  await utimes(deadLock, oldTime, oldTime);
  assert.throws(() => files.control(() => "must-not-steal"), { code: "PBOT_MESSAGE_BUSY" });
  await rm(deadLock, { recursive: true, force: true });

  // 4. Live migration lock blocks host control(), and live host lock blocks controlMigration().
  files.controlMigration(() => {
    assert.throws(() => files.control(() => "blocked"), { code: "PBOT_MESSAGE_BUSY" });
  });
  files.control(() => {
    assert.throws(() => files.controlMigration(() => "blocked"), { code: "PBOT_MESSAGE_BUSY" });
  });
});

test("migration prefers .yaml over .json for the same session, isolates corrupt files, and preserves uncompleted text", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-migrate-edge-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Uncompleted legacy exchange text containing literal "\n\n助手：\n" stays inside inputs.
  assert.deepEqual(
    splitLegacyExchangeText("用户：\n提问正文\n\n助手：\n这是用户引用的片段", false),
    { inputs: ["提问正文\n\n助手：\n这是用户引用的片段"] },
  );
  assert.deepEqual(splitLegacyExchangeText("用户：\n", true), { inputs: [] });

  const rawDir = join(root, ".pbot/history/raw/2026/10");
  await mkdir(rawDir, { recursive: true });
  const ts = "2026-10-20T10:00:00.000Z";
  // Older .json and newer .yaml for the same session.
  await writeFile(join(rawDir, "dup-sess.json"), JSON.stringify({
    host: "pi",
    id: "dup-sess",
    sessionId: "same-session",
    name: "from-json",
    exchanges: [{
      id: "dup-sess:0:e1",
      entryIds: ["e1"],
      text: "用户：\n旧 JSON 问题\n\n助手：\n旧 JSON 回答",
      from: ts,
      to: ts,
      completed: true,
    }],
    branches: [["dup-sess:0:e1"]],
  }));
  await writeFile(join(rawDir, "dup-sess.yaml"), [
    "host: pi",
    "id: dup-sess",
    "sessionId: same-session",
    "name: from-yaml",
    "exchanges:",
    "  - id: dup-sess:0:e1",
    "    entryIds:",
    "      - e1",
    "    inputs:",
    "      - 新 YAML 问题",
    "    assistant: 新 YAML 回答",
    `    from: "${ts}"`,
    `    to: "${ts}"`,
    "    completed: true",
    "branches:",
    "  - - dup-sess:0:e1",
  ].join("\n") + "\n");
  // Corrupt legacy file should not abort the valid migration.
  await writeFile(join(rawDir, "corrupt.json"), "{not-valid-json");

  const dryRun = migrateWorkspaceMessages(root, { dryRun: true });
  assert.equal(dryRun.moved.length, 1);
  assert.equal(dryRun.skipped.length, 0);
  assert.equal(dryRun.errors.length, 1);

  const report = migrateWorkspaceMessages(root);
  assert.equal(report.moved.length, 1);
  assert.equal(report.skipped.length, 0);
  assert.equal(report.errors.length, 1);
  assert.ok(report.errors[0].path.endsWith("corrupt.json"));
  // Corrupt legacy file does not trigger a permanent startup migration notice.
  assert.equal(checkMessageMigrationNotice(root), undefined);

  const migrated = new MessageFiles(join(root, ".pbot/messages"), "pi").read("pi-20-same-session");
  assert.ok(migrated);
  assert.equal(migrated.name, "from-yaml");
  assert.deepEqual(migrated.exchanges[0].inputs, ["新 YAML 问题"]);
  assert.equal(migrated.exchanges[0].assistant, "新 YAML 回答");
  assert.equal(inspectWorkspaceMessages(root).count, 1);
});

test("time range filtering excludes undated records, line lookup ignores message body, and searchWorkspace respects AbortSignal", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-query-edge-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "lexical" } }));

  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  files.save(indexMessages({
    sessionId: "undated-filter",
    name: "无时间",
    branches: [[{ entryIds: ["u1"], inputs: ["FILTER_TOKEN"], from: "", to: "", completed: false }]],
  }, undefined, "pi"));
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "dated-filter",
    turnId: "t1",
    text: "包含伪造行\n  - id: fake-id\nAFTER_FAKE_ID_LINE",
    timestamp: "2026-11-15T10:00:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "answer",
    sessionId: "dated-filter",
    turnId: "t1",
    assistantText: "已答复 FILTER_TOKEN",
    completed: true,
    timestamp: "2026-11-15T10:01:00.000Z",
  });

  // Without time bounds both dated and undated records match; with from/to undated is excluded.
  assert.equal(searchWorkspaceMessages(root, { query: "FILTER_TOKEN" }).total, 2);
  const ranged = searchWorkspaceMessages(root, { query: "FILTER_TOKEN", from: "2026-11-01T00:00:00.000Z" });
  assert.equal(ranged.total, 1);
  assert.equal(ranged.matches[0].sessionId, "dated-filter");
  const yamlLines = (await readFile(join(root, ranged.matches[0].path), "utf8")).split(/\r?\n/);
  assert.ok(yamlLines[ranged.matches[0].line - 1].includes("FILTER_TOKEN"));

  // Pre-aborted AbortSignal rejects searchWorkspace immediately.
  const controller = new AbortController();
  controller.abort(new Error("cancelled-by-test"));
  await assert.rejects(
    searchWorkspace(root, { query: "FILTER_TOKEN" }, { signal: controller.signal }),
    /cancelled-by-test/,
  );

  // MCP search accepts empty query "" and runSearchCommand falls back to literal query for non-JSON brace text.
  const mcpEmpty = await callWorkspaceSearchTool(root, { query: "", scope: "messages" }, true);
  assert.equal(mcpEmpty.conversations.totalSessions, 2);
  const braceSearch = await runSearchCommand({ root, features: { messages: true, search: true } }, "{not-json}", new AbortController().signal);
  assert.equal(braceSearch.docs.total, 0);
  assert.equal(braceSearch.conversations.totalSessions, 0);
});

test("Antigravity missing step_index stays unique and prompt-hooks handles empty agent_id and interrupted Stop", async () => {
  const transcript = [
    JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>旧包装</USER_REQUEST>\n<USER_REQUEST>真实问题一</USER_REQUEST>", created_at: "2026-11-01T00:00:00.000Z" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "真实答复一", created_at: "2026-11-01T00:00:05.000Z" }),
    JSON.stringify({ type: "USER_INPUT", content: "真实问题二", created_at: "2026-11-01T00:01:00.000Z" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "真实答复二", created_at: "2026-11-01T00:01:05.000Z" }),
  ].join("\n");
  const session = projectAntigravityTranscript("agy-no-step", transcript);
  assert.equal(session.branches.length, 1);
  assert.equal(session.branches[0].length, 2);
  assert.deepEqual(session.branches[0][0].inputs, ["真实问题一"]);
  const allIds = session.branches[0].flatMap(ex => ex.entryIds);
  assert.equal(allIds.length, 4);
  assert.equal(new Set(allIds).size, 4);

  // Empty agent_id "" is NOT treated as a subagent; empty stop_reason "" is not treated as interrupted.
  const parsedMain = parsePromptEvent({ hook_event_name: "Stop", cwd: "/tmp", agent_id: "", session_id: "s1", last_assistant_message: "部分答复", interrupted: true });
  assert.equal(parsedMain.kind, "record-message");
  const captured = await promptHooks.extractMessages(parsedMain);
  assert.equal(captured?.kind, "answer");
  assert.equal(captured?.assistantText, "部分答复");
  assert.equal(captured?.completed, false);

  const parsedBlankReason = parsePromptEvent({ hook_event_name: "Stop", cwd: "/tmp", agent_id: "  ", session_id: "s1", last_assistant_message: "正常完成", stop_reason: "" });
  const capturedNormal = await promptHooks.extractMessages(parsedBlankReason);
  assert.equal(capturedNormal?.completed, true);

  // Non-empty agent_id is ignored as subagent.
  const parsedSub = parsePromptEvent({ hook_event_name: "Stop", cwd: "/tmp", agent_id: "sub-1", session_id: "s1" });
  assert.equal(parsedSub.kind, "ignore");
});

test("atomic YAML storage sanitizes lone UTF-16 surrogates via toWellFormed and round-trips cleanly", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-yaml-surrogate-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "surrogate-sess",
    turnId: "t1",
    text: "前置\uD800中段\uDC00后置",
    timestamp: "2026-12-18T10:00:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "answer",
    sessionId: "surrogate-sess",
    turnId: "t1",
    assistantText: "答复\uD83D结束",
    completed: true,
    timestamp: "2026-12-18T10:00:05.000Z",
  });

  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  const archive = files.findBySessionId("pi", "surrogate-sess");
  assert.ok(archive);
  assert.deepEqual(archive.exchanges[0].inputs, ["前置\uFFFD中段\uFFFD后置"]);
  assert.equal(archive.exchanges[0].assistant, "答复\uFFFD结束");
});

test("findBySessionId resolves truncated long session IDs and continues existing <dd>-<host>-<sessionId>.yaml archives", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-msg-id-compat-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const longSessionId = "session-" + "a".repeat(130);
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: longSessionId,
    turnId: "t1",
    text: "长 ID 第一问",
    timestamp: "2026-12-19T00:00:00.000Z",
  });
  await recordMessageCapture(root, "pi", {
    kind: "answer",
    sessionId: longSessionId,
    turnId: "t1",
    assistantText: "长 ID 第一答",
    completed: true,
    timestamp: "2026-12-19T00:00:05.000Z",
  });
  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  const longArchive = files.findBySessionId("pi", longSessionId);
  assert.ok(longArchive);
  assert.ok(longArchive.id.startsWith("pi-19-"));
  assert.ok(longArchive.id.length <= 128);
  assert.equal(longArchive.exchanges.length, 1);

  // Existing <dd>-<host>-<sessionId>.yaml archive continues appending to the same file without duplicating.
  await mkdir(join(root, ".pbot/messages/2026/12"), { recursive: true });
  await writeFile(join(root, ".pbot/messages/2026/12/18-pi-legacy-order.yaml"), [
    "host: pi",
    "id: 18-pi-legacy-order",
    "sessionId: legacy-order",
    'name: ""',
    "exchanges:",
    "  - id: 18-pi-legacy-order:0:pi:turn:t1",
    "    entryIds:",
    "      - pi:turn:t1",
    "    inputs:",
    "      - 旧顺序提问",
    "    assistant: 旧顺序回答",
    '    from: "2026-12-18T10:00:00.000Z"',
    '    to: "2026-12-18T10:00:05.000Z"',
    "    completed: true",
    "branches:",
    "  - - 18-pi-legacy-order:0:pi:turn:t1",
  ].join("\n") + "\n");
  await recordMessageCapture(root, "pi", {
    kind: "input",
    sessionId: "legacy-order",
    turnId: "t2",
    text: "续写提问",
    timestamp: "2026-12-19T00:10:00.000Z",
  });
  const continued = files.findBySessionId("pi", "legacy-order");
  assert.ok(continued);
  assert.equal(continued.id, "18-pi-legacy-order");
  assert.equal(continued.exchanges.length, 2);
});
