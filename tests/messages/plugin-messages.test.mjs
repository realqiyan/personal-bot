import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseYaml } from "../../dist/common/yaml.js";
import { searchWorkspaceMessages } from "../../dist/services/messages/message-query.js";
import { inspectWorkspaceMessages } from "../../dist/services/messages/message-migrate.js";

const exec = promisify(execFile);
const claudeEntry = resolve("dist/claude.js");
const agyBundle = resolve("lib/antigravity-plugin");

class McpClient {
  #nextId = 1;
  #pending = new Map();
  #buffer = "";
  constructor(child) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      this.#buffer += chunk;
      for (;;) {
        const nl = this.#buffer.indexOf("\n");
        if (nl < 0) break;
        const line = this.#buffer.slice(0, nl).trim();
        this.#buffer = this.#buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined) continue;
        const resolver = this.#pending.get(msg.id);
        if (resolver) {
          this.#pending.delete(msg.id);
          resolver(msg);
        }
      }
    });
  }
  request(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolveResponse, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("MCP request timeout: " + method));
      }, 25_000);
      this.#pending.set(id, response => { clearTimeout(timer); resolveResponse(response); });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async call(name, args = {}) {
    const response = await this.request("tools/call", { name, arguments: args });
    assert.equal(response.error, undefined, JSON.stringify(response));
    return {
      isError: Boolean(response.result.isError),
      text: response.result.content[0].text,
      data: response.result.isError ? undefined : JSON.parse(response.result.content[0].text),
    };
  }
  async close() {
    this.child.stdin.end();
    await new Promise(resolveExit => {
      const timer = setTimeout(() => { this.child.kill("SIGKILL"); resolveExit(); }, 5000);
      this.child.once("close", () => { clearTimeout(timer); resolveExit(); });
    });
  }
}

test("Claude and Antigravity hooks record structured YAML messages and MCP workspace_search queries docs and messages", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-plugin-messages-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const pluginDir = join(root, "agy-plugin");
  const controlDir = join(root, "subagents");
  const logsDir = join(root, "agy-logs");
  await Promise.all([
    mkdir(join(workspace, ".pbot"), { recursive: true }),
    mkdir(join(workspace, "knowledge"), { recursive: true }),
    mkdir(logsDir, { recursive: true }),
    cp(agyBundle, pluginDir, { recursive: true }),
  ]);
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  await writeFile(join(workspace, "knowledge/guide.md"), "# 空间知识\n\n这里是 WORKSPACE_DOC_FACT。\n");

  const env = { PATH: process.env.PATH, HOME: join(root, "home"), CLAUDE_PROJECT_DIR: workspace, PLUGIN_ROOT: pluginDir };
  const claudeHook = async (hook_event_name, values = {}) => {
    const child = exec(process.execPath, [claudeEntry, "hook"], { cwd: workspace, env, timeout: 30_000 });
    child.child.stdin.end(JSON.stringify({ hook_event_name, cwd: workspace, ...values }));
    return JSON.parse((await child).stdout);
  };
  const agyHook = async (hookEventName, values = {}) => {
    const child = exec(process.execPath, [join(pluginDir, "lib/plugin.js"), "antigravity", "hook"], { cwd: pluginDir, env, timeout: 30_000 });
    child.child.stdin.end(JSON.stringify({ hookEventName, workspacePaths: [workspace], cwd: workspace, ...values }));
    return JSON.parse((await child).stdout);
  };

  for (let i = 1; i <= 4; i++) {
    await claudeHook("UserPromptSubmit", { session_id: "claude-sess-1", prompt: `Claude 问题 ${i}` });
    await claudeHook("Stop", { session_id: "claude-sess-1", last_assistant_message: `Claude 答复 ${i}` });
  }
  await claudeHook("Stop", { session_id: "claude-sess-1", last_assistant_message: "Claude 续跑最终答复 4", stop_hook_active: true });
  await claudeHook("UserPromptSubmit", { session_id: "claude-sub-1", agent_id: "sub-1", prompt: "不应记录的子代理问题" });
  await claudeHook("Stop", { session_id: "claude-sub-1", agent_id: "sub-1", last_assistant_message: "不应记录的子代理答复" });

  const transcriptPath = join(logsDir, "transcript.jsonl");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  const sessionDay = searchWorkspaceMessages(workspace, { host: "claude" }).matches[0].from.slice(0, 10);
  const transcriptLines = [];
  for (let i = 1; i <= 4; i++) {
    const base = (i - 1) * 3;
    transcriptLines.push(JSON.stringify({
      step_index: base,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: `${sessionDay}T10:0${i}:00Z`,
      content: `<USER_REQUEST>\nAntigravity 问题 ${i}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>`,
    }));
    transcriptLines.push(JSON.stringify({
      step_index: base + 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: `${sessionDay}T10:0${i}:05Z`,
      content: "中间思考调用工具",
      tool_calls: [{ name: "read_file", args: { Path: "a.txt" } }],
    }));
    transcriptLines.push(JSON.stringify({
      step_index: base + 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: `${sessionDay}T10:0${i}:10Z`,
      content: `Antigravity 完整答复 ${i}`,
    }));
  }
  await writeFile(transcriptPath, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "truncated" }) + "\n");
  await writeFile(fullPath, transcriptLines[0] + "\n");
  await agyHook("Stop", { conversationId: "agy-conv-1", transcriptPath });
  await writeFile(fullPath, transcriptLines.join("\n") + "\n");
  assert.deepEqual(await agyHook("Stop", { conversationId: "agy-conv-1", transcriptPath, terminationReason: "NO_TOOL_CALL" }), {});
  assert.deepEqual(await agyHook("Stop", { conversationId: "agy-conv-1", transcriptPath, terminationReason: "NO_TOOL_CALL" }), {});

  assert.equal(searchWorkspaceMessages(workspace, { host: "antigravity", query: "Antigravity 问题 1" }).total, 1);

  const msgFiles = await readdir(join(workspace, ".pbot/messages"), { recursive: true });
  assert.equal(msgFiles.filter(name => /(?:^|\/)claude-\d{2}-claude-sess-1\.yaml$/.test(name)).length, 1);
  assert.equal(msgFiles.filter(name => /(?:^|\/)antigravity-\d{2}-agy-conv-1\.yaml$/.test(name)).length, 1);
  assert.equal(inspectWorkspaceMessages(workspace).count, 2);

  assert.equal(searchWorkspaceMessages(workspace, { host: "claude" }).total, 1);
  assert.equal(searchWorkspaceMessages(workspace, { host: "antigravity" }).total, 1);
  assert.equal(searchWorkspaceMessages(workspace, { query: "Claude 续跑最终答复 4" }).total, 1);
  assert.equal(searchWorkspaceMessages(workspace, { query: "Antigravity 完整答复 4" }).total, 1);
  assert.equal(searchWorkspaceMessages(workspace, { query: "不应记录" }).total, 0);
  assert.equal(searchWorkspaceMessages(workspace, { query: "中间思考调用工具" }).total, 0);

  const child = spawn(process.execPath, [join(pluginDir, "lib/extension/mcp.js")], {
    cwd: pluginDir,
    env: { PATH: process.env.PATH, HOME: join(root, "home"), PBOT_MCP_AGENT_DIR: controlDir, PBOT_MCP_STANDALONE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const mcp = new McpClient(child);
  t.after(() => mcp.close());
  await mcp.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });

  const listedTools = (await mcp.request("tools/list")).result.tools.map(tool => tool.name);
  assert.ok(listedTools.includes("workspace_search"));
  assert.ok(listedTools.includes("workspace_thread"));
  assert.equal(listedTools.some(name => name.startsWith("history_")), false);
  assert.equal(listedTools.includes("workspace_read"), false);

  const docHit = await mcp.call("workspace_search", { workspace, query: "WORKSPACE_DOC_FACT" });
  assert.equal(docHit.isError, false, docHit.text);
  assert.equal(docHit.data.docs.total, 1);
  assert.equal(docHit.data.docs.items[0].path, "knowledge/guide.md");
  assert.ok(!Number.isNaN(Date.parse(docHit.data.docs.items[0].updatedAt)));

  const agyHit = await mcp.call("workspace_search", { workspace, host: "antigravity", query: "Antigravity 完整答复 4", full: true });
  assert.equal(agyHit.isError, false, agyHit.text);
  assert.equal(agyHit.data.conversations.totalSessions, 1);
  assert.match(agyHit.data.conversations.items[0].path, /^\.pbot\/messages\/\d{4}\/\d{2}\/antigravity-\d{2}-agy-conv-1\.yaml$/);
  const yamlContent = await readFile(join(workspace, agyHit.data.conversations.items[0].path), "utf8");
  assert.ok(yamlContent.includes("Antigravity 完整答复 4"));

  const timeline = agyHit.data.conversations.items[0].timelines[0];
  const hit = timeline.turns.find(turn => turn.speaker && turn.snippet.includes("Antigravity 完整答复 4"));
  assert.ok(hit);
  const agyThread = await mcp.call("workspace_thread", { workspace, id: hit.id });
  assert.equal(agyThread.isError, false, agyThread.text);
  assert.equal(agyThread.data.id, agyHit.data.conversations.items[0].id);
  assert.ok(agyThread.data.turns.some(turn => turn.isAnchor && turn.assistant?.includes("Antigravity 完整答复 4")));

  // features.messages: false stops capture and preserves search and thread access.
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { messages: false } }));
  await claudeHook("UserPromptSubmit", { session_id: "claude-disabled", prompt: "关闭消息后的问题" });
  await claudeHook("Stop", { session_id: "claude-disabled", last_assistant_message: "关闭消息后的答复" });
  const filesAfterDisable = (await readdir(join(workspace, ".pbot/messages"), { recursive: true })).filter(name => name.endsWith(".yaml"));
  assert.equal(filesAfterDisable.length, 2);
  const stillDocHit = await mcp.call("workspace_search", { workspace, query: "WORKSPACE_DOC_FACT" });
  assert.equal(stillDocHit.isError, false);
  assert.equal(stillDocHit.data.docs.total, 1);
  const historical = await mcp.call("workspace_search", { workspace, query: "Antigravity 完整答复 4", exact: true });
  assert.equal(historical.isError, false);
  assert.equal(historical.data.conversations.totalSessions, 1);
  const historicalThread = await mcp.call("workspace_thread", { workspace, id: agyHit.data.conversations.items[0].id });
  assert.equal(historicalThread.isError, false);

  // features.search: false denies workspace_search and workspace_thread via MCP.
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { search: false } }));
  const denied = await mcp.call("workspace_search", { workspace });
  assert.equal(denied.isError, true);
  assert.ok(denied.text.includes(workspace));
  assert.ok(!denied.text.includes(".pbot"));
});

test("CLI searches quoted and multiline text from a real hook and returns readable YAML path", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-message-query-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cliEntry = resolve("bin/pbot.mjs");
  const options = { cwd: root, env: { HOME: root, PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root } };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [cliEntry, ...args, "--json"], options)).stdout);
  await cli("init");
  const prompt = 'Set "alpha" to\nline two.';
  const hook = exec(process.execPath, [cliEntry, "plugin", "claude", "hook"], options);
  hook.child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: root, session_id: "s", prompt }));
  await hook;

  for (const query of ['"alpha"', "to\nline"]) {
    const result = await cli("message", "search", query, "--exact", "--full");
    assert.equal(result.conversations.totalSessions, 1, query);
    assert.ok(result.conversations.items[0].path.startsWith(".pbot/messages/"));
    assert.match(result.conversations.items[0].path, /^\.pbot\/messages\/\d{4}\/\d{2}\/claude-\d{2}-s\.yaml$/);
  }
});

test("Antigravity reconciles repeated missing-transcript Stops with later native inputs in the same session", async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "pbot-agy-stop-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const plugin = join(workspace, "plugin");
  await cp(agyBundle, plugin, { recursive: true });
  await mkdir(join(workspace, ".pbot"));
  await writeFile(join(workspace, ".pbot/config.json"), '{"enabled":true}');
  const transcript = join(workspace, "transcript.jsonl");
  const prompt = "Find the oldest task";
  let sessionId = "project-1";
  const hook = async (lastUserInput = prompt) => {
    const child = exec(process.execPath, [join(plugin, "lib/plugin.js"), "antigravity", "hook"], {
      cwd: plugin, env: { HOME: workspace, PATH: process.env.PATH },
    });
    child.child.stdin.end(JSON.stringify({
      hookEventName: "Stop", conversationId: sessionId, workspacePaths: [workspace],
      transcriptPath: transcript, lastUserInput, terminationReason: "NO_TOOL_CALL",
    }));
    await child;
  };
  const matches = () => searchWorkspaceMessages(workspace, { host: "antigravity", query: prompt }).matches;
  const snapshot = async (...prompts) => {
    const steps = [];
    for (const [i, content] of prompts.entries()) {
      const created_at = `2026-11-15T00:00:0${i}Z`;
      steps.push({ type: "USER_INPUT", step_index: i * 2, content, created_at });
      steps.push({ type: "PLANNER_RESPONSE", step_index: i * 2 + 1, content: "Answer " + i, created_at });
    }
    await writeFile(transcript, steps.map(step => JSON.stringify(step)).join("\n"));
    await hook();
  };
  await hook();
  const [pending] = matches();
  assert.equal(pending.completed, false);
  await hook();
  assert.deepEqual(matches().map(row => row.id), [pending.id]);
  await snapshot(prompt);
  const [first] = matches();
  assert.equal(matches().length, 1);
  assert.equal(first.completed, true);

  await rm(transcript);
  await hook();
  await snapshot(prompt);
  assert.equal(matches().length, 2);
  assert.ok(matches().some(row => row.id === first.id && row.completed));
  assert.ok(matches().some(row => !row.completed));
  await snapshot(prompt, prompt);
  const final = matches();
  assert.equal(final.length, 2);
  assert.ok(final.every(row => row.completed));
  assert.ok(final.some(row => row.id === first.id));

  await rm(transcript);
  const delayed = "Which task is next?";
  const later = "When is it due?";
  await hook(delayed);
  await snapshot(prompt, prompt, delayed, later);
  for (const query of [delayed, later]) {
    const rows = searchWorkspaceMessages(workspace, { query }).matches;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].completed, true);
  }

  await rm(transcript);
  await hook("An input missing from the transcript");
  await snapshot(prompt, prompt, delayed, later, prompt);
  const unmatched = searchWorkspaceMessages(workspace, { query: "missing from the transcript" }).matches;
  assert.equal(unmatched.length, 1);
  assert.equal(unmatched[0].completed, false);
  assert.equal(matches().length, 3);

  sessionId = "another-session";
  await rm(transcript);
  await hook("Ambiguous");
  await hook("Unique");
  await snapshot("Ambiguous", "Ambiguous", "Unique", "Later");
  const states = query => searchWorkspaceMessages(workspace, { sessionId, query }).matches.map(row => row.completed).sort();
  assert.deepEqual(states("Ambiguous"), [false, true, true]);
  assert.deepEqual(states("Unique"), [true]);
  await snapshot("Ambiguous", "Ambiguous", "Unique", "Later");
  assert.deepEqual(states("Ambiguous"), [false, true, true]);
  assert.deepEqual(states("Unique"), [true]);

  await snapshot("Ambiguous", "Ambiguous", "Unique", "Later", "Ambiguous");
  assert.deepEqual(states("Ambiguous"), [false, true, true, true]);

  sessionId = "incremental-transcript";
  await rm(transcript);
  await hook("Earlier");
  await hook("Later");
  await snapshot("Earlier");
  assert.deepEqual(states("Earlier"), [true]);
  assert.deepEqual(states("Later"), [false]);
  await snapshot("Earlier", "Later");
  assert.deepEqual(states("Earlier"), [true]);
  assert.deepEqual(states("Later"), [true]);
});

test("live Stop keeps the first observation across missing timestamps, replay and native corrections", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-agy-clock-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
  const transcriptPath = join(root, "transcript.jsonl");
  const stop = async (steps, lastUserInput = "Start") => {
    if (steps) await writeFile(transcriptPath, steps.map((entry, step_index) => JSON.stringify({ step_index, ...entry })).join("\n"));
    const child = exec(process.execPath, [resolve("lib/plugin.js"), "antigravity", "hook"], {
      cwd: root, env: { HOME: root, PATH: process.env.PATH },
    });
    child.child.stdin.end(JSON.stringify({
      hookEventName: "Stop", conversationId: "clock", workspacePaths: [root], transcriptPath, lastUserInput,
    }));
    await child;
    const { path } = searchWorkspaceMessages(root).matches[0];
    return parseYaml(await readFile(join(root, path), "utf8")).exchanges;
  };
  const [original] = await stop();
  const steps = [
    { type: "USER_INPUT", content: "Start" },
    { type: "USER_INPUT", content: "Later", created_at: "invalid" },
    { type: "PLANNER_RESPONSE", content: "Finished" },
  ];
  const before = Date.now();
  const [recorded] = await stop(steps);
  assert.equal(recorded.from, original.from);
  assert.equal(recorded.inputTimes[0], original.from);
  assert.ok(Date.parse(recorded.inputTimes[1]) >= before);
  assert.ok(Date.parse(recorded.to) >= Date.parse(recorded.inputTimes[1]));
  assert.deepEqual(await stop(steps), [recorded]);
  const corrected = steps.map((entry, i) => ({ ...entry, created_at: "2026-11-15T00:00:0" + i + "Z" }));
  const [native] = await stop(corrected);
  assert.deepEqual(native.inputTimes, corrected.slice(0, 2).map(step => step.created_at));
  assert.equal(native.to, corrected[2].created_at);
  assert.deepEqual(await stop(steps), [native]);

  const delayed = [
    ...steps,
    { type: "USER_INPUT", content: "Previously unseen" },
    { type: "PLANNER_RESPONSE", content: "Old answer" },
  ];
  const [, historical] = await stop(delayed, "Still missing");
  assert.equal(historical.from, "");
  assert.equal(historical.to, "");
  const [, past, live] = await stop([...delayed, { type: "USER_INPUT", content: "Still missing" }], "Still missing");
  assert.deepEqual(past, historical);
  assert.ok(Number.isFinite(Date.parse(live.from)));
  assert.equal(live.to, live.from);
});
