import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { projectAntigravityTranscript } from "../../dist/integrations/hosts/antigravity/adapter.js";
import { schema } from "../../dist/common/schema.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { searchWorkspaceMessages } from "../../dist/services/messages/message-query.js";
import { readWorkspaceThread } from "../../dist/services/search/conversation-thread.js";
import { searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { searchResultSchema, threadResultSchema } from "../../dist/tools/search/contract.js";
import { McpClient } from "../helpers/mcp-client.mjs";

const validSearch = schema(searchResultSchema);
const validThread = schema(threadResultSchema);
const at = time => "2026-12-19T" + time + ":00.000Z";

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-evidence-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  return root;
}

function turn(id, time, text, assistant = "收到") {
  return {
    entryIds: [id], inputs: [text], ...(assistant ? { assistant } : {}),
    from: at(time), to: at(time), completed: !!assistant,
  };
}

async function save(root, sessionId, branches, host = "pi", name = "") {
  await recordMessageCapture(root, host, { kind: "session", session: { sessionId, branches, name } });
}

async function search(root, query, options = {}) {
  const result = await searchWorkspace(root, { scope: "messages", query, ...options });
  assert.ok(validSearch(result), JSON.stringify(validSearch.errors));
  return result.conversations;
}

test("a pending re-mention cannot hide intermediate changes, restrictions or reinstatement", async t => {
  const root = await workspace(t);
  const inputs = [
    "Use Orion for all releases", "Begin work", "Stop it", "Resume for staging only", "Is Orion still in use?",
  ];
  await save(root, "updates", [inputs.map((text, i) => turn(String(i), "10:0" + i, text, i === 4 ? "" : "OK"))]);
  for (const exact of [false, true]) {
    const result = await searchWorkspace(root, { scope: "messages", query: "Orion", exact });
    const item = result.conversations.items[0];
    const timeline = item.timelines[0];
    assert.equal(item.matchedTurns, 2);
    assert.equal(item.omittedMatches, 0);
    assert.equal(result.conversations.truncated, false);
    assert.deepEqual(timeline.turns.map(turn => turn.speaker), ["user", undefined, undefined, undefined, "user"]);
    assert.equal(timeline.turns.at(-1).completed, false);
    assert.deepEqual(timeline.gaps, []);
    for (const input of inputs) assert.ok(JSON.stringify(result).includes(input));
    assert.deepEqual(readWorkspaceThread(root, timeline.read).turns.flatMap(turn => turn.inputs), inputs);
  }
});

test("long timelines reserve the latest user hit and cover every skipped turn through executable continuations", async t => {
  const root = await workspace(t);
  const turns = Array.from({ length: 65 }, (_, index) => {
    const number = index + 1;
    const text = number === 52 ? "Orion 撤销" : number <= 12 ? "讨论 Orion" : "后续 " + number;
    return turn(String(number).padStart(3, "0"), (number <= 59 ? "10:" : "11:") + String(number % 60).padStart(2, "0"), text);
  });
  await save(root, "long", [turns]);
  for (const exact of [true, false]) {
    const group = await search(root, "Orion", { exact, to: at("11:03") });
    assert.equal(group.truncated, true);
    const item = group.items[0];
    const timeline = item.timelines[0];
    assert.equal(item.matchedTurns, 13);
    assert.equal(item.omittedMatches, 13 - timeline.turns.filter(turn => turn.speaker).length);
    assert.ok(timeline.turns.some(turn => turn.turn === 52 && turn.speaker === "user"));
    const covered = timeline.turns.map(turn => turn.turn);
    for (const gap of timeline.gaps) {
      for (let i = gap.fromTurn; i <= gap.toTurn; i++) covered.push(i);
    }
    assert.deepEqual(covered.sort((a, b) => a - b), turns.slice(0, 63).map((_, i) => i + 1));
    const focused = readWorkspaceThread(root, timeline.read);
    assert.ok(focused.turns.some(turn => turn.turn === 52));
    assert.equal(focused.turns[0].id, timeline.read.expectedTurnId);
    assert.equal(focused.hasMoreBefore, true);
    const page = readWorkspaceThread(root, {
      ...timeline.read, view: "user_only", fromTurn: 1, expectedTurnId: undefined, limit: undefined,
    });
    assert.ok(validThread(page));
    assert.equal(page.turns.length, 50);
    assert.deepEqual(page.next, { ...timeline.read, view: "user_only", fromTurn: 51, expectedTurnId: page.next.expectedTurnId, limit: 50 });
    const last = readWorkspaceThread(root, page.next);
    assert.equal(page.next.expectedTurnId, last.turns[0].id);
    assert.equal(last.turns[1].inputs[0], "Orion 撤销");
    assert.equal(last.turns.at(-1).turn, 63);
    assert.equal(last.next, undefined);
    const byAnchor = readWorkspaceThread(root, { ...page.next, id: timeline.turns[0].id });
    assert.deepEqual(byAnchor.turns, last.turns);
    assert.throws(() => readWorkspaceThread(root, { ...page.next, after: 3 }));
  }
});

test("the newest user match survives relevance selection and all sessions are reachable across pages", async t => {
  const root = await workspace(t);
  await save(root, "old", [[turn("a", "09:55", "你的建议呢？", "采用 Orion")]]);
  for (let i = 1; i <= 5; i++) {
    await save(root, "repeat" + i, [[turn("b", "10:0" + i, "Orion 提议"), turn("c", "10:1" + i, "Orion 讨论")]]);
  }
  await save(root, "latest", [[turn("d", "11:00", "Orion 撤销")]]);
  const first = await search(root, "Orion");
  assert.equal(first.items[0].id, "pi-19-latest");
  assert.equal(first.nextSessionOffset, 6);
  const last = await search(root, "Orion", { sessionOffset: first.nextSessionOffset });
  assert.equal(last.nextSessionOffset, undefined);
  assert.deepEqual(last.items.map(item => item.id), ["pi-19-old"]);
  for (const limit of [1, 2, 3, 6]) {
    const ids = [];
    let sessionOffset = 0;
    do {
      const page = await search(root, "Orion", { limit, sessionOffset });
      ids.push(...page.items.map(item => item.id));
      sessionOffset = page.nextSessionOffset;
    } while (sessionOffset !== undefined && ids.length <= 7);
    assert.equal(ids.length, 7);
    assert.equal(new Set(ids).size, 7);
    assert.equal(ids[0], "pi-19-latest");
  }
});

test("a new query can use topic terms or a time range to locate a different session", async t => {
  const root = await workspace(t);
  await save(root, "proposal", [[turn("a", "10:00", "我想用 Orion，把两份手册合并起来。"), turn("b", "10:30", "开始执行")]]);
  const update = turn("c", "11:00", "上午合并两份手册的做法撤销，还是分开维护。");
  await save(root, "update", [[update]], "claude");
  const group = await search(root, "Orion");
  assert.equal(group.totalSessions, 1);
  assert.equal(JSON.stringify(group).includes(update.inputs[0]), false);
  for (const query of ["手册", ""]) {
    const page = await search(root, query, { from: at("10:45") });
    assert.equal(page.items[0].host, "claude");
    assert.equal(page.items[0].timelines[0].turns[0].snippet.includes(update.inputs[0]), true);
  }
  await save(root, "update", [[update, turn("d", "11:30", "Orion 现在还有效吗？", "")]], "claude");
  const second = (await search(root, "Orion")).items.find(item => item.host === "claude");
  const timeline = second.timelines[0];
  assert.deepEqual(timeline.turns.map(turn => turn.speaker), [undefined, "user"]);
  assert.ok(timeline.turns[0].snippet.includes(update.inputs[0]));
  assert.deepEqual(readWorkspaceThread(root, timeline.read).turns[0].inputs, update.inputs);
});

test("same-turn steering is separately dated and cannot leak across event cutoffs through search, CLI or stdio", async t => {
  const root = await workspace(t);
  const record = (time, event) => recordMessageCapture(root, "codex", {
    sessionId: "steering", turnId: "t", timestamp: at(time), ...event,
  });
  const initial = "Orion " + "details ".repeat(120).trim();
  await record("10:00", { kind: "input", text: initial });
  await record("10:30", { kind: "input", text: "开始执行" });
  await record("11:00", { kind: "input", text: "立刻停止" });
  await record("11:01", { kind: "answer", assistantText: "已回滚", completed: true });
  const full = await search(root, "Orion");
  const shown = full.items[0].timelines[0].turns[0];
  assert.equal(shown.truncated, true);
  assert.ok(shown.snippet.includes("立刻停止"));
  const to = at("10:45");
  for (const query of ["立刻停止", "已回滚"]) assert.equal((await search(root, query, { to })).totalSessions, 0);
  const cutoff = await search(root, "Orion", { to });
  assert.equal(cutoff.timeSpan.latest, at("10:30"));
  assert.equal(cutoff.items[0].timelines[0].turns[0].completed, false);
  const read = cutoff.items[0].timelines[0].read;
  assert.equal(read.to, to);
  const result = readWorkspaceThread(root, { ...read, view: "turns" });
  assert.deepEqual(result.turns[0].inputs, [initial, "开始执行"]);
  assert.deepEqual(result.turns[0].inputTimes, [at("10:00"), at("10:30")]);
  assert.equal(result.turns[0].assistant, undefined);
  assert.equal((await search(root, "Orion", { from: at("10:20") })).totalSessions, 0);
  assert.equal((await search(root, "", { from: at("10:31"), to: at("10:59") })).totalSessions, 0);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), ...args, "--json"], { cwd: root }));
  assert.deepEqual(cli("message", "thread", read.id, "--from-turn", String(read.fromTurn), "--to", to).turns, result.turns);
  assert.equal(cli("search", "Orion", "--session-offset", "1").conversations.items.length, 0);
  const child = spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, PBOT_WORKSPACE_ROOT: root },
  });
  const client = new McpClient(child);
  t.after(() => client.close());
  await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "timeline", version: "1" } });
  const hit = await client.call("workspace_search", { query: "Orion", to, sessionOffset: 0, full: true });
  assert.deepEqual(hit.data.conversations, cutoff);
  const replay = await client.call("workspace_thread", { ...hit.data.conversations.items[0].timelines[0].read, view: "turns" });
  assert.deepEqual(replay.data, result);
});

test("branch choice uses actual instants, hides future forks and never combines sibling-only evidence", async t => {
  const root = await workspace(t);
  const shared = turn("s", "09:00", "共同出发点");
  const later = turn("a", "11:00", "Bluebird 暂停");
  const earlier = { ...turn("b", "10:30", "Redbird 继续"), from: "2026-12-19T18:30:00+08:00", to: "2026-12-19T18:30:00+08:00" };
  await save(root, "fork", [[shared, later], [shared, earlier]], "pi", "后来的标题");
  const recent = await search(root, "");
  assert.equal(recent.items[0].timelines[0].branch, 1);
  assert.ok(recent.items[0].timelines[0].turns.at(-1).snippet.includes("暂停"));
  assert.equal((await search(root, "Bluebird Redbird Saffron")).totalSessions, 0);
  const to = at("10:00");
  const historical = await search(root, "共同出发点", { to });
  assert.equal(historical.items[0].branches, 1);
  assert.equal(JSON.stringify(historical).includes("后来的标题"), false);
  const replay = readWorkspaceThread(root, historical.items[0].timelines[0].read);
  assert.equal(replay.totalBranches, 1);
  assert.equal(replay.branchesSummary, undefined);
  assert.equal(replay.turns.length, 1);
});

test("incremental hooks cannot splice sibling histories, and a future sibling leaves no extra branch at the cutoff", async t => {
  const root = await workspace(t);
  const first = turn("p", "09:00", "Start");
  const active = turn("codex:turn:one", "10:00", "Alpha route", "");
  const future = turn("codex:turn:two", "11:00", "Beta route");
  await save(root, "parallel", [[first, active], [first, future]], "codex");
  await recordMessageCapture(root, "codex", {
    kind: "answer", sessionId: "parallel", turnId: "one", timestamp: at("10:30"), assistantText: "Alpha complete", completed: true,
  });
  const item = (await search(root, "Alpha")).items[0];
  assert.equal(item.branches, 2);
  const branch = item.timelines[0];
  const replay = readWorkspaceThread(root, { ...branch.read, view: "turns", fromTurn: 1 });
  assert.deepEqual(replay.turns.flatMap(turn => turn.inputs), ["Start", "Alpha route"]);
  assert.equal(replay.turns[1].assistant, "Alpha complete");
  const early = await search(root, "Start", { to: at("10:45") });
  assert.equal(early.items[0].branches, 1);
  const other = readWorkspaceThread(root, { id: item.id, branch: 2, view: "user_only" });
  assert.deepEqual(other.turns.flatMap(turn => turn.inputs), ["Start", "Beta route"]);
});

test("undated interventions never acquire a guessed timestamp at a partial cutoff", async t => {
  const root = await workspace(t);
  const event = turn("x", "09:00", "Initial payload", "Final reply");
  event.inputs.push("Intervention of unknown time");
  event.to = at("11:00");
  await save(root, "incomplete", [[event]]);
  const result = await searchWorkspace(root, { query: "Initial", to: at("10:00") });
  const read = result.conversations.items[0].timelines[0].read;
  assert.ok(result.summary.warnings.length > 0);
  const page = readWorkspaceThread(root, { ...read, view: "turns" });
  assert.deepEqual(page.turns[0].inputs, ["Initial payload"]);
  assert.ok(page.warnings.length > 0);
  assert.equal(page.turns[0].assistant, undefined);
  assert.equal((await search(root, "Intervention", { to: at("10:00") })).totalSessions, 0);
  assert.equal((await search(root, "Intervention", { to: at("11:00") })).totalSessions, 1);
});

test("pages split at exchange boundaries and bound workspace routing survives MCP continuation", async t => {
  const root = await workspace(t);
  const inputs = ["Topic " + "a".repeat(13000), "b".repeat(13000), "end"];
  await save(root, "pages", [inputs.map((text, i) => turn(String(i), "10:0" + i, text))]);
  const child = spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, PBOT_MCP_STANDALONE: "1" },
  });
  const client = new McpClient(child);
  t.after(() => client.close());
  await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "timeline", version: "1" } });
  const response = await client.call("workspace_search", { workspace: root, query: "Topic", scope: "messages", to: at("10:02") });
  const first = response.data.conversations.items[0].timelines[0].read;
  assert.equal(first.workspace, root);
  const page = (await client.call("workspace_thread", first)).data;
  assert.equal(page.turns.length, 1);
  assert.equal(page.next.workspace, root);
  assert.equal(page.next.to, at("10:02"));
  const next = (await client.call("workspace_thread", page.next)).data;
  assert.deepEqual([...page.turns, ...next.turns].flatMap(turn => turn.inputs), inputs);
  assert.equal(next.hasMoreAfter, false);
});

test("direct and distributed same-branch matches coexist, even after a new question", async t => {
  const root = await workspace(t);
  const turns = [turn("a", "10:00", "Orion"), turn("b", "11:00", "Suspend staging")];
  const query = "Orion release staging";
  await save(root, "combined", [turns]);
  assert.equal((await search(root, query)).items[0].matchedTurns, 2);
  await save(root, "combined", [[...turns, turn("c", "11:30", query + "?", "")]]);
  assert.equal((await search(root, query)).items[0].matchedTurns, 3);
});

test("a shared token in the question cannot turn an assistant match into a recent user hit", async t => {
  const root = await workspace(t);
  await save(root, "stop", [[turn("a", "10:00", "Orion release staging canceled")]]);
  await save(root, "ask", [[turn("b", "11:00", "Release status?", "Orion release staging approved")]]);
  const query = "Orion release staging";
  const first = await search(root, query, { limit: 1 });
  assert.equal(first.items[0].id, "pi-19-stop");
  const second = await search(root, query, { limit: 1, sessionOffset: first.nextSessionOffset });
  const replay = readWorkspaceThread(root, second.items[0].timelines[0].read);
  assert.equal(replay.turns[0].assistant, "Orion release staging approved");
});

test("exact phrases never span separate inputs or speakers", async t => {
  const root = await workspace(t);
  const exchange = turn("a", "10:00", "first", "right");
  exchange.inputs.push("left");
  await save(root, "fields", [[exchange, turn("b", "11:00", "a real\nphrase")]]);
  for (const query of ["first\nleft", "left\nright"]) {
    assert.equal((await search(root, query, { exact: true })).totalSessions, 0);
  }
  assert.equal((await search(root, "real\nphrase", { exact: true })).totalSessions, 1);
});

test("read and next fail closed when the old branch number now points elsewhere", async t => {
  const root = await workspace(t);
  const start = turn("a", "10:00", "Start");
  const old = [start, turn("b", "10:01", "Orion"), turn("c", "10:02", "Continue")];
  await save(root, "moving", [old]);
  const { read } = (await search(root, "Orion")).items[0].timelines[0];
  const { next } = readWorkspaceThread(root, { ...read, limit: 1 });
  await save(root, "moving", [[start, turn("x", "10:03", "Elsewhere")], [...old, turn("d", "10:04", "Finish")]]);
  assert.throws(() => readWorkspaceThread(root, read));
  assert.throws(() => readWorkspaceThread(root, next));
  const fresh = (await search(root, "Orion")).items[0].timelines[0].read;
  assert.deepEqual(readWorkspaceThread(root, fresh).turns.flatMap(turn => turn.inputs), ["Start", "Orion", "Continue", "Finish"]);
});

test("intervention after an interrupted reply preserves both timestamps and routes the new reply", async t => {
  const root = await workspace(t);
  const record = (time, event) => recordMessageCapture(root, "codex", {
    sessionId: "intervene", turnId: "same", timestamp: at(time), ...event,
  });
  await record("10:00", { kind: "input", text: "Proceed" });
  await record("10:12", { kind: "answer", assistantText: "Orion started", completed: false });
  await record("11:00", { kind: "input", text: "Pause" });
  await record("11:01", { kind: "answer", assistantText: "Paused", completed: true });
  const early = await search(root, "Orion", { to: at("10:30") });
  const page = readWorkspaceThread(root, early.items[0].timelines[0].read);
  assert.equal(page.turns[0].assistant, "Orion started");
  assert.equal(page.to, at("10:12"));
  assert.equal((await search(root, "Orion", { from: at("10:55") })).totalSessions, 0);
  const later = readWorkspaceThread(root, { id: page.id, from: at("10:55") });
  assert.equal(later.turns.length, 1);
  assert.deepEqual(later.turns[0].inputs, ["Pause"]);
  assert.equal(later.turns[0].assistant, "Paused");
});

test("Antigravity import preserves an unknown input time instead of stamping it with import time", async t => {
  const root = await workspace(t);
  const transcript = [
    { type: "USER_INPUT", content: "Start", created_at: at("10:00") },
    { type: "USER_INPUT", content: "Additional" },
    { type: "PLANNER_RESPONSE", content: "Done", created_at: at("10:02") },
  ].map(entry => JSON.stringify(entry)).join("\n");
  const session = projectAntigravityTranscript("unknown", transcript);
  assert.deepEqual(session.branches[0][0].inputTimes, [at("10:00"), ""]);
  await recordMessageCapture(root, "antigravity", { kind: "session", session });
  assert.equal((await search(root, "Additional", { to: at("10:01") })).totalSessions, 0);
  assert.equal((await search(root, "Additional", { to: at("10:02") })).totalSessions, 1);
  assert.equal((await search(root, "Additional", { from: at("10:03") })).totalSessions, 0);
});

test("default read includes assistant evidence even when the preview skips it", async t => {
  const root = await workspace(t);
  const turns = Array.from({ length: 16 }, (_, i) =>
    turn(String(i), "10:" + String(i).padStart(2, "0"), "Orion", "OK"));
  turns[7] = turn("7", "10:07", "Status?", "Orion failed");
  await save(root, "mixed", [turns]);
  const timeline = (await search(root, "Orion", { exact: true })).items[0].timelines[0];
  const gap = timeline.gaps.find(range => range.fromTurn <= 8 && range.toTurn >= 8);
  assert.ok(gap);
  const result = readWorkspaceThread(root, { ...timeline.read, expectedTurnId: undefined, fromTurn: gap.fromTurn });
  assert.equal(result.turns.find(item => item.turn === 8).assistant, "Orion failed");
});

test("thread continuation rejects a shifted position when a transcript fills an earlier gap", async t => {
  const root = await workspace(t);
  async function importTurns(numbers) {
    const rows = numbers.flatMap(i => [
      { type: "USER_INPUT", step_index: i * 2, created_at: at("10:0" + i), content: "Step " + i },
      { type: "PLANNER_RESPONSE", step_index: i * 2 + 1, created_at: at("10:0" + i), content: "Done" },
    ]);
    const session = projectAntigravityTranscript("partial", rows.map(row => JSON.stringify(row)).join("\n"));
    await recordMessageCapture(root, "antigravity", { kind: "session", session });
  }
  await importTurns([2, 3]);
  const hit = (await search(root, "Step")).items[0];
  const first = readWorkspaceThread(root, { id: hit.id, limit: 1 });
  assert.deepEqual(first.turns[0].inputs, ["Step 2"]);
  const next = first.next;
  const cli = () => JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "message", "thread", next.id,
    "--from-turn", String(next.fromTurn), "--expected-turn-id", next.expectedTurnId, "--json"],
    { cwd: root, stdio: "pipe" }));
  assert.equal(cli().turns[0].id, next.expectedTurnId);
  await importTurns([1, 2, 3]);
  assert.throws(() => readWorkspaceThread(root, next));
  assert.throws(() => readWorkspaceThread(root, hit.timelines[0].read));
  assert.throws(cli);
  assert.deepEqual(readWorkspaceThread(root, { id: hit.id, fromTurn: 2 }).turns[0].inputs, ["Step 2"]);
});

test("session, branch and browse order include all known inputs without dating an unknown answer", async t => {
  const root = await workspace(t);
  await save(root, "other", [[turn("middle", "10:30", "other")]]);
  const transcript = [
    { type: "USER_INPUT", content: "Undated" },
    { type: "USER_INPUT", content: "Start", created_at: at("10:00") },
    { type: "USER_INPUT", content: "Later", created_at: "2026-12-19T19:00:00+08:00" },
    { type: "PLANNER_RESPONSE", content: "Done" },
  ].map(entry => JSON.stringify(entry)).join("\n");
  const session = projectAntigravityTranscript("missing", transcript);
  await recordMessageCapture(root, "antigravity", { kind: "session", session });
  const result = await search(root, "");
  const hit = result.items[0];
  assert.equal(hit.host, "antigravity");
  assert.equal(hit.from, at("10:00"));
  assert.equal(Date.parse(hit.to), Date.parse(at("11:00")));
  assert.deepEqual(result.timeSpan, { earliest: hit.from, latest: hit.to });
  const page = readWorkspaceThread(root, hit.timelines[0].read);
  assert.equal(page.from, hit.from);
  assert.equal(page.to, hit.to);
  assert.equal(page.turns[0].to, "");
  assert.equal((await search(root, "Done", { to: at("11:30") })).totalSessions, 0);
});

test("rg configuration and filename separators cannot hide message hits", async t => {
  const root = await workspace(t);
  await save(root, "first", [[turn("a", "09:00", "needle")]]);
  await save(root, "second", [[turn("b", "10:00", "needle")]]);
  const config = join(root, "rg-config");
  await writeFile(config, "--null\n");
  for (const PATH of [process.env.PATH, root]) {
    const result = JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "search", "--exact", "needle", "--json"],
      { cwd: root, env: { HOME: root, PATH, RIPGREP_CONFIG_PATH: config }, encoding: "utf8" }));
    assert.equal(result.conversations.totalSessions, 2);
  }
});

test("a search citation identifies the visible utterance even when other fields repeat its keyword", async t => {
  const root = await workspace(t);
  const record = (time, event) => recordMessageCapture(root, "codex", {
    sessionId: "orion", turnId: "orion", timestamp: at(time), ...event,
  });
  await record("10:00", { kind: "input", text: "orion cancelled" });
  await record("10:01", { kind: "input", text: "unrelated\norion reconsidered" });
  await record("10:02", { kind: "answer", assistantText: "result\norion restored", completed: true });
  for (const [time, speaker, text] of [
    ["10:00", "user", "orion cancelled"],
    ["10:01", "user", "orion reconsidered"],
    ["10:02", "assistant", "orion restored"],
  ]) {
    const window = { from: at(time), to: at(time) };
    const [hit] = (await search(root, "orion", { exact: true, ...window })).items;
    const [turn] = hit.timelines[0].turns;
    assert.equal(turn.speaker, speaker);
    const lines = (await readFile(join(root, hit.path), "utf8")).split(/\r?\n/);
    assert.ok(lines[turn.line - 1]?.includes(text), String(turn.line));
    const [row] = searchWorkspaceMessages(root, { query: "orion", ...window }).matches;
    assert.equal(row.line, turn.line);
    assert.equal(row.snippet.replace(/\s+/g, " "), turn.snippet);
  }
});

test("a title hit cannot cite a partial keyword in an unrelated utterance", async t => {
  const root = await workspace(t);
  await save(root, "title-only", [[turn("a", "10:00", "Orion")]], "pi", "Orion release planning");
  const { items } = await search(root, "Orion release planning");
  const [hit] = items[0].timelines[0].turns;
  assert.equal(hit.speaker, "title");
  assert.equal(hit.line, undefined);
});

test("recent matches use the latest dated matching input, even with undated historical follow-ups", async t => {
  const root = await workspace(t);
  const transcript = [
    { type: "USER_INPUT", content: "start", created_at: at("09:00") },
    { type: "USER_INPUT", content: "needle", created_at: "2026-12-19T06:00:00-08:00" },
    { type: "USER_INPUT", content: "needle again" },
  ].map(entry => JSON.stringify(entry)).join("\n");
  await recordMessageCapture(root, "antigravity", { kind: "session", session: projectAntigravityTranscript("latest", transcript) });
  await save(root, "middle", [[turn("middle", "12:00", "needle", "")]]);
  const undated = turn("unrelated", "15:00", "start", "");
  undated.inputs.push("needle");
  await save(root, "undated", [[undated]]);
  for (const exact of [false, true]) {
    const group = await search(root, "needle", { exact, limit: 1 });
    assert.equal(group.items[0].host, "antigravity");
    const all = await search(root, "needle", { exact });
    assert.deepEqual(all.items.map(item => item.id), ["antigravity-19-latest", "pi-19-middle", "pi-19-undated"]);
  }
});

test("each question, intervention and reply gets the same fixed preview, including surrounding inputs", async t => {
  const root = await workspace(t);
  const text = "Orion " + "x".repeat(250);
  const first = turn("initial", "10:00", text, text);
  first.inputs.push("y".repeat(250));
  await save(root, "budget", [[first, turn("follow", "10:02", "z".repeat(250))]]);
  const { turns } = (await search(root, "Orion")).items[0].timelines[0];
  assert.equal(turns[0].speaker, "both");
  assert.equal(turns[1].speaker, undefined);
  const lines = turns.flatMap(t => t.snippet.split("\n").map(line => line.replace(/^[QA](?: \[.*?\])?: /, "")));
  assert.deepEqual(lines, [text.slice(0, 180), "y".repeat(180), text.slice(0, 180), "z".repeat(180)].map(v => v + "…"));
});

test("a page of long prior inputs cannot hide the selected hit from its read", async t => {
  const root = await workspace(t);
  await save(root, "page", [[turn("a", "10:00", "a".repeat(13000)), turn("b", "10:01", "b".repeat(13000)),
    turn("c", "10:02", "Orion"), turn("d", "10:03", "Continue")]]);
  const { read } = (await search(root, "Orion")).items[0].timelines[0];
  const page = readWorkspaceThread(root, read);
  assert.equal(page.turns[0].id, read.expectedTurnId);
  assert.ok(page.turns.some(turn => turn.inputs.includes("Orion")));
});
