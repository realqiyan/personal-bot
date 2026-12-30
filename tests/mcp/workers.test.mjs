import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { mcpWorkerToolNames } from "../../dist/model/acp.js";
import { workspaceFeatures } from "../../dist/services/workspace/workspace-config.js";
import { McpWorkerRuntime, nativePbotServer, parseWorkerCommand, runWorkerCommand } from "../../dist/extension/mcp/workers.js";
import { McpClient } from "../helpers/mcp-client.mjs";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";

const workerTimeouts = { requestTimeout: 75_000, closeTimeout: 12_000 };
const builtBundle = resolve("lib/antigravity-plugin");

test("worker commands accept each published tool name and its short form", () => {
  for (const tool of mcpWorkerToolNames) {
    for (const name of [tool, tool.slice("worker_".length)]) {
      assert.deepEqual(parseWorkerCommand(name + " {}"), { tool, args: {} });
      assert.deepEqual(parseWorkerCommand(JSON.stringify({ tool: name })), { tool, args: {} });
    }
  }
  assert.throws(() => parseWorkerCommand("unknown {}"));
});

// Minimal real ACP v1 stdio process advertising models/thinking, permissions, form/url elicitations, optional resume, delays, and long reports.
const acpServerScript = `#!/usr/bin/env node
let buffer = "";
let turns = 0;
let pendingPerm = false;
let pendingElicit = null;
let clientCaps = {};
let currentModel = "acme-sonnet-4-5";
let currentThinking = "medium";
const supportsResume = process.env.TEST_SUPPORTS_RESUME === "1";
const configOptions = () => [
  {
    id: "model",
    category: "model",
    type: "select",
    name: "Model",
    currentValue: currentModel,
    options: [
      { value: "acme-sonnet-4-5", name: "Sonnet 4.5" },
      { value: "acme-opus-4-5", name: "Opus 4.5" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    type: "select",
    name: "Thinking",
    currentValue: currentThinking,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra High" },
    ],
  },
];
process.stdin.setEncoding("utf8");
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      clientCaps = msg.params?.clientCapabilities || {};
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { image: false },
            sessionCapabilities: { close: {}, ...(supportsResume ? { resume: {} } : {}) },
          },
        },
      });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "local-acp-session-1", configOptions: configOptions() } });
    } else if (msg.method === "session/resume" && supportsResume) {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    } else if (msg.method === "session/set_config_option") {
      if (msg.params.configId === "model") currentModel = msg.params.value;
      if (msg.params.configId === "thought_level") currentThinking = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    } else if (msg.method === "session/prompt") {
      turns++;
      const text = (msg.params.prompt || []).filter(b => b.type === "text").map(b => b.text).join("\\n");
      const delayMatch = text.match(/DELAY:(\\d+)/);
      const replyTurn = () => {
        if (text.includes("REQUEST_PERMISSION")) {
          pendingPerm = { promptId: msg.id, delayMs: Number(text.match(/AFTER_REPLY:(\\d+)/)?.[1] ?? 0) };
          send({
            jsonrpc: "2.0",
            id: "perm-" + turns,
            method: "session/request_permission",
            params: {
              sessionId: msg.params.sessionId,
              toolCall: { toolCallId: "tc-" + turns, title: "Edit src/app.ts", kind: "edit" },
              options: [
                { optionId: "allow", name: "Allow once", kind: "allow_once" },
                { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
                { optionId: "reject", name: "Reject once", kind: "reject_once" },
              ],
            },
          });
          return;
        }
        if (text.includes("REQUEST_FORM")) {
          if (!clientCaps?.elicitation?.form) {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m-noform-" + turns, content: { type: "text", text: "NO_FORM_CAP" } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            return;
          }
          pendingElicit = { promptId: msg.id, mode: "form" };
          send({
            jsonrpc: "2.0",
            id: "elicit-" + turns,
            method: "elicitation/create",
            params: {
              sessionId: msg.params.sessionId,
              mode: "form",
              message: "请选择实现方案",
              requestedSchema: {
                type: "object",
                properties: {
                  question_0: {
                    type: "string",
                    title: "实现方案",
                    oneOf: [
                      { const: "Plan A", title: "Plan A" },
                      { const: "Plan B", title: "Plan B" },
                    ],
                  },
                  question_0_custom: { type: "string", title: "补充说明" },
                },
              },
            },
          });
          return;
        }
        if (text.includes("REQUEST_URL")) {
          if (!clientCaps?.elicitation?.url) {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m-nourl-" + turns, content: { type: "text", text: "NO_URL_CAP" } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            return;
          }
          pendingElicit = { promptId: msg.id, mode: "url" };
          send({
            jsonrpc: "2.0",
            id: "elicit-" + turns,
            method: "elicitation/create",
            params: {
              sessionId: msg.params.sessionId,
              mode: "url",
              message: "请在浏览器完成授权确认",
              url: "https://example.test/auth",
              elicitationId: "url-auth-1",
            },
          });
          return;
        }
        const body = text === "REPORT_CWD" ? process.cwd() : text.includes("LONG_REPORT")
          ? "LONG_START:" + "X".repeat(17_000) + ":LONG_END"
          : "TURN=" + turns + " MODEL=" + currentModel + " THINKING=" + currentThinking + " ENV=" + (process.env.TEST_HARNESS_TAG || "") + "\\n" + text;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-" + turns,
              content: { type: "text", text: body },
            },
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      };
      if (delayMatch) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: "tool_call", toolCallId: "slow-" + turns, title: "slow_work", status: "in_progress" },
          },
        });
        setTimeout(replyTurn, Number(delayMatch[1]));
      } else {
        replyTurn();
      }
    } else if (typeof msg.id === "string" && msg.id.startsWith("perm-") && pendingPerm) {
      const { promptId, delayMs } = pendingPerm;
      pendingPerm = false;
      const outcome = msg.result.outcome;
      const summary = outcome.outcome === "selected" ? "selected:" + outcome.optionId : outcome.outcome;
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "local-acp-session-1", update: { sessionUpdate: "agent_message_chunk", messageId: "m-perm-" + turns, content: { type: "text", text: "PERM=" + summary } } } });
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }, delayMs);
    } else if (typeof msg.id === "string" && msg.id.startsWith("elicit-") && pendingElicit) {
      const { promptId, mode } = pendingElicit;
      pendingElicit = null;
      const prefix = mode === "url" ? "ELICIT_URL=" : "ELICIT=";
      const summary = msg.result.action + (msg.result.content ? ":" + JSON.stringify(msg.result.content) : "");
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "local-acp-session-1", update: { sessionUpdate: "agent_message_chunk", messageId: "m-elicit-" + turns, content: { type: "text", text: prefix + summary } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`;

test("a native chat command and its stdio mount resolve each other's workers in another enabled directory", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-native-acp-")));
  const target = join(root, "project");
  const control = join(root, ".pbot/worker/runtime");
  const program = join(root, "acp.mjs");
  await mkdir(join(root, ".pbot"));
  await mkdir(join(target, ".pbot"), { recursive: true });
  await writeFile(program, acpServerScript);
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
  const config = join(target, ".pbot/config.json");
  await writeFile(config, JSON.stringify({ enabled: true, features: { prompts: false }, acp: { local: { command: process.execPath, args: [program] } } }));
  const native = new McpWorkerRuntime(control, "native-session", "pi");
  const mount = await nativePbotServer(root, "pi", "native-session", workspaceFeatures());
  const mcp = new McpClient(spawn(mount.command, mount.args, {
    cwd: root, env: { PATH: process.env.PATH, ...mount.env }, stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(async () => {
    try { await mcp.close(); } finally {
      try { await native.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  });
  const signal = new AbortController().signal;
  const chat = command => runWorkerCommand({ root, workers: native }, command, signal);

  const input = { backend: "local", workspace: target };
  const first = await mcp.call("worker_create", input);
  assert.equal(first.isError, false, first.text);
  const status = await chat("status " + first.data.workerId);
  assert.equal(status.workers[0].workerId, first.data.workerId);
  const second = await chat("create " + JSON.stringify(input));
  const ids = [first.data.workerId, second.workerId].sort();
  const overview = await mcp.call("worker_discover", { target: "workers" });
  assert.deepEqual(overview.data.workers.map(worker => worker.workerId).sort(), ids);
  const secondRun = await mcp.call("worker_send", { workerId: second.workerId, message: "REPORT_CWD" });
  assert.equal(secondRun.data.report, target);
  const firstRun = await chat("send " + JSON.stringify({ workerId: first.data.workerId, message: "REPORT_CWD" }));
  assert.equal(firstRun.report, target);

  await writeFile(config, '{"enabled":false}');
  assert.deepEqual((await chat("status")).workers, []);
  assert.equal((await mcp.call("worker_result", { workerId: second.workerId })).isError, true);
  await assert.rejects(chat("close " + first.data.workerId));

  // The mount can disconnect on reload. Only the native session owns final cleanup.
  const other = new McpWorkerRuntime(control, "another-native-session", "pi");
  t.after(() => other.close());
  await writeFile(config, JSON.stringify({ enabled: true, acp: { local: { command: process.execPath, args: [program] } } }));
  const unrelated = await other.callTool("worker_create", input, undefined, root);
  const ownPids = await Promise.all(ids.map(async id => JSON.parse(await readFile(join(control, id, "worker.json"), "utf8")).pid));
  const otherPid = JSON.parse(await readFile(join(control, unrelated.workerId, "worker.json"), "utf8")).pid;
  await native.close(true);
  await mcp.close();
  for (const pid of ownPids) process.kill(-pid, 0);

  // Quit the restored native session before it has needed any worker tools.
  const restored = new McpWorkerRuntime(control, "native-session", "pi");
  await restored.close();
  for (const id of ids) await assert.rejects(access(join(control, id)), { code: "ENOENT" });
  for (const pid of ownPids) assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  process.kill(-otherPid, 0);
  await other.close();
  await assert.rejects(access(control), { code: "ENOENT" });
});

async function queuedWorker(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-queued-")));
  const program = join(root, "acp.mjs");
  await mkdir(join(root, ".pbot"));
  await writeFile(program, acpServerScript);
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, features: { prompts: false },
    acp: { local: { command: process.execPath, args: [program], env: { TEST_SUPPORTS_RESUME: "1" } } },
  }));
  const child = spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, PBOT_WORKSPACE_ROOT: root },
  });
  const mcp = new McpClient(child);
  t.after(async () => {
    try { await mcp.close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  const call = async (name, args) => {
    const result = await mcp.call(name, args);
    assert.equal(result.isError, false, result.text);
    return result.data;
  };
  const { workerId } = await call("worker_create", { backend: "local" });
  const directory = join(root, ".pbot/worker/runtime", workerId);
  const record = async name => JSON.parse(await readFile(join(directory, name), "utf8"));
  // Hold this fixture's worker at a known point while its MCP controller remains live.
  const pause = async (state, work) => {
    await t.waitFor(async () => assert.equal((await record("state.json")).state, state));
    const { pid, generation } = await record("worker.json");
    assert.ok(Number.isInteger(pid) && pid > 1);
    const ps = field => execFileSync("ps", ["-ww", "-p", String(pid), "-o", field + "="], { encoding: "utf8" }).trim();
    assert.equal(Number(ps("ppid")), child.pid);
    assert.ok(ps("args").endsWith(`acp-worker.js --pbot-acp-agent ${workerId} --generation ${generation} --directory ${directory}`));
    process.kill(pid, "SIGSTOP");
    try {
      await t.waitFor(() => assert.match(ps("stat"), /^T/));
      await work();
    } finally { process.kill(pid, "SIGCONT"); }
  };
  return { mcp, call, workerId, directory, record, pause };
}

test("worker queries hide the previous result while the next input awaits pickup", async t => {
  const { mcp, call, workerId, record, pause } = await queuedWorker(t);
  const empty = await call("worker_result", { workerId, waitMs: 0 });
  assert.equal(empty.settled, true);
  assert.equal(empty.cycle, undefined);
  assert.equal(empty.report, undefined);
  assert.equal((await mcp.call("worker_result", { workerId, offset: 1 })).isError, true);
  const first = await call("worker_send", { workerId, message: "first task" });
  assert.equal(first.cycle.state, "completed");
  assert.ok(first.report.includes("first task"));

  await pause("idle", async () => {
    const sent = await call("worker_send", { workerId, message: "second task", waitMs: 0 });
    const pending = await call("worker_result", { workerId, waitMs: 0 });
    assert.equal(pending.settled, false);
    assert.equal(pending.timedOut, true);
    const single = await call("worker_discover", { target: "workers", workerId });
    const list = await call("worker_discover", { target: "workers" });
    for (const view of [pending, sent, single.workers[0], list.workers[0]]) {
      assert.equal(view.state, "idle");
      assert.equal(view.cycle, undefined);
      assert.equal(view.report, undefined);
      assert.ok(view.activity);
      assert.notEqual(view.activity, first.cycle.state);
    }
    assert.equal((await record("state.json")).activity, first.cycle.state);
  });
  const second = await call("worker_result", { workerId });
  assert.equal(second.settled, true);
  assert.equal(second.cycle.state, "completed");
  assert.ok(second.report.includes("second task"));
  assert.equal(second.report.includes("first task"), false);
});

test("a default send queued behind an interaction yields control without claiming the earlier request", async t => {
  const { call, workerId } = await queuedWorker(t);
  await call("worker_send", { workerId, message: "REQUEST_PERMISSION", waitMs: 0 });
  const paused = await call("worker_result", { workerId });
  assert.equal(paused.needsResponse, true);
  const queued = await call("worker_send", { workerId, message: "continue after input" });
  assert.equal(queued.settled, false);
  assert.equal(queued.blockedByPriorRequest, true);
  for (const field of ["cycle", "report", "needsResponse", "pendingRequests", "timedOut"]) {
    assert.equal(queued[field], undefined, field);
  }
  const waiting = await call("worker_result", { workerId });
  assert.deepEqual(waiting.pendingRequests, paused.pendingRequests);
  const response = await call("worker_reply", { workerId, requestId: waiting.pendingRequests[0].requestId, action: "decline" });
  assert.ok(response.report.includes("PERM=selected:reject"));
  const next = await call("worker_result", { workerId });
  assert.match(next.report, /^TURN=2 .*\ncontinue after input$/);
});

test("worker_close retires a blocking interaction before the worker clears its queue", async t => {
  const { mcp, call, workerId, pause } = await queuedWorker(t);
  const waiting = await call("worker_send", { workerId, message: "REQUEST_PERMISSION" });
  const { requestId } = waiting.pendingRequests[0];
  await call("worker_send", { workerId, message: "queued task", waitMs: 0 });
  await pause("busy", async () => {
    const closing = await call("worker_close", { workerId });
    const result = await call("worker_result", { workerId, waitMs: 0 });
    const { workers } = await call("worker_discover", { target: "workers", workerId });
    for (const view of [closing, result, workers[0]]) {
      assert.equal(view.state, "stopping");
      assert.equal(view.pendingRequests, undefined);
    }
    assert.equal(result.needsResponse, undefined);
    assert.equal(result.timedOut, true);
    const late = await mcp.call("worker_reply", { workerId, requestId, action: "decline", waitMs: 0 });
    assert.equal(late.isError, true);
  });
  const cancelled = await call("worker_result", { workerId });
  assert.equal(cancelled.cycle.state, "cancelled");
  assert.equal(cancelled.report, "");
});

test("worker_close cancels unclaimed input, preserves report pages and resumes with only new work", async t => {
  const { call, workerId, directory, record, pause } = await queuedWorker(t);
  const stopped = async () => {
    const discover = async () => (await call("worker_discover", { target: "workers", workerId })).workers[0];
    await t.waitFor(async () => assert.equal((await discover()).alive, false), { timeout: 5000 });
    const result = await call("worker_result", { workerId, waitMs: 0 });
    assert.equal(result.state, "stopped");
    assert.equal(result.settled, true);
    assert.deepEqual((await discover()).cycle, result.cycle);
    return result;
  };
  const long = await call("worker_send", { workerId, message: "LONG_REPORT" });
  const page = () => call("worker_result", { workerId, cycleId: long.cycleId, offset: long.nextOffset });
  const previous = await call("worker_send", { workerId, message: "previous completed task" });
  assert.ok(previous.report.includes("previous completed task"));
  const { generation } = await record("worker.json");
  await pause("idle", async () => {
    await call("worker_send", { workerId, message: "never picked up", waitMs: 0 });
    const closing = await call("worker_close", { workerId });
    assert.equal(closing.state, "stopping");
    assert.notEqual(closing.activity, previous.cycle.state);
  });
  const cancelled = await stopped();
  assert.equal(cancelled.cycle?.state, "cancelled");
  assert.ok(!cancelled.report);
  assert.equal(cancelled.pendingRequests, undefined);
  await assert.rejects(access(join(directory, "inbox")), { code: "ENOENT" });
  const tail = await page();
  assert.equal(tail.cycle.state, "completed");
  assert.ok(tail.report.endsWith(":LONG_END"));

  const resumed = await call("worker_send", { workerId, message: "new task" });
  assert.notEqual((await record("worker.json")).generation, generation);
  assert.match(resumed.report, /^TURN=1 .*\nnew task$/);
  await call("worker_close", { workerId });
  const completed = await stopped();
  assert.equal(completed.cycle.state, "completed");
  assert.equal(completed.report, resumed.report);
  assert.equal((await page()).report, tail.report);
});

test("bundled MCP server exposes 6 split worker_* tools with strict schemas, annotations, elicitation, permissions, pagination, and parallel calls", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-mcp-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pluginDir = join(root, "plugin");
  const workspace = join(root, "workspace");
  const disabledWorkspace = join(root, "disabled");
  const controlDir = join(root, "control");
  const source = join(root, "coordinator");
  const acpBin = join(root, "local-acp.mjs");
  await Promise.all([
    cp(builtBundle, pluginDir, { recursive: true }),
    mkdir(join(workspace, ".pbot"), { recursive: true }),
    mkdir(join(workspace, "agents"), { recursive: true }),
    mkdir(disabledWorkspace, { recursive: true }),
    writeFile(acpBin, acpServerScript, { mode: 0o755 }),
  ]);
  await writeFile(join(workspace, "agents/general-purpose.md"), "CUSTOM_EXPERT_RULE\n");
  const sourceRole = "SOURCE_ROUTING_ONLY";
  const targetRole = "TARGET_ROUTING_ONLY";
  const templates = {
    review: { description: sourceRole, create: { workspace: "../workspace", backend: "local-acp", model: "Opus 4.5", thinking: "HIGH" } },
    portable: { description: "Portable", create: { backend: "local-deny", workspace: "~/project" } },
    restricted: { description: "Read-only review", create: { backend: "local-deny", workspace: "../workspace" } },
  };
  const sourceFile = await writeWorkerTemplates(source, templates);
  await writeFile(join(source, ".pbot/config.json"), JSON.stringify({
    enabled: true, acp: { "local-deny": { command: process.execPath, args: [acpBin], env: { TEST_SUPPORTS_RESUME: "1" }, permission: "allow" } },
  }));
  await writeWorkerTemplates(workspace, { other: { description: targetRole, create: { backend: "pi" } } });
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    acp: {
      "local-acp": { command: process.execPath, args: [acpBin], env: { TEST_HARNESS_TAG: "OK" } },
      "local-resume": { command: process.execPath, args: [acpBin], env: { TEST_HARNESS_TAG: "RESUMABLE", TEST_SUPPORTS_RESUME: "1" } },
      "local-allow": { command: process.execPath, args: [acpBin], permission: "allow" },
      "local-deny": { command: process.execPath, args: [acpBin], permission: "deny" },
    },
  }));

  const child = spawn(process.execPath, [join(pluginDir, "lib/extension/mcp.js")], {
    cwd: pluginDir,
    env: { PATH: process.env.PATH, HOME: join(root, "home"), PBOT_MCP_AGENT_DIR: controlDir, PBOT_WORKSPACE_ROOT: workspace },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const mcp = new McpClient(child, workerTimeouts);
  t.after(() => mcp.close());

  const init = await mcp.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
  assert.equal(init.result.serverInfo.name, "personal-bot");
  assert.equal(typeof init.result.instructions, "string");
  assert.ok(init.result.instructions.length > 0);

  const listed = await mcp.request("tools/list");
  const tools = Object.fromEntries(listed.result.tools.map(tool => [tool.name, tool]));
  assert.deepEqual(Object.keys(tools), [
    "worker_create",
    "worker_close",
    "worker_send",
    "worker_reply",
    "worker_result",
    "worker_discover",
    "shared_tool_discover",
    "shared_tool_call",
    "workspace_search",
    "workspace_thread",
  ]);

  // Verify strict per-tool schemas and read/write MCP annotations.
  assert.deepEqual(tools.worker_create.inputSchema.required, ["backend"]);
  assert.deepEqual(Object.keys(tools.worker_create.inputSchema.properties), ["backend", "model", "thinking", "workspace"]);
  assert.equal(tools.worker_create.annotations.readOnlyHint, false);
  assert.equal(tools.worker_create.annotations.destructiveHint, false);
  assert.ok(tools.worker_create.inputSchema.properties.backend.description.includes("local-acp"));

  assert.deepEqual(tools.worker_close.inputSchema.required, ["workerId"]);
  assert.deepEqual(Object.keys(tools.worker_close.inputSchema.properties), ["workerId"]);
  assert.equal(tools.worker_close.annotations.readOnlyHint, false);
  assert.equal(tools.worker_close.annotations.destructiveHint, true);

  assert.deepEqual(tools.worker_send.inputSchema.required, ["workerId", "message"]);
  assert.deepEqual(Object.keys(tools.worker_send.inputSchema.properties), ["workerId", "message", "waitMs"]);
  assert.equal(tools.worker_send.annotations.readOnlyHint, false);
  assert.equal(tools.worker_send.annotations.destructiveHint, true);

  assert.deepEqual(tools.worker_reply.inputSchema.required, ["workerId", "action"]);
  assert.deepEqual(tools.worker_reply.inputSchema.properties.action.enum, ["accept", "decline", "cancel"]);
  assert.deepEqual(Object.keys(tools.worker_reply.inputSchema.properties), ["workerId", "action", "requestId", "optionId", "content", "waitMs"]);
  assert.equal(tools.worker_reply.annotations.readOnlyHint, false);
  assert.equal(tools.worker_reply.annotations.destructiveHint, true);

  assert.deepEqual(tools.worker_result.inputSchema.required, ["workerId"]);
  assert.deepEqual(Object.keys(tools.worker_result.inputSchema.properties), ["workerId", "cycleId", "offset", "waitMs"]);
  assert.equal(tools.worker_result.annotations.readOnlyHint, true);

  assert.deepEqual(tools.worker_discover.inputSchema.required, []);
  assert.deepEqual(tools.worker_discover.inputSchema.properties.target.enum, ["overview", "workers", "backends", "models", "templates"]);
  assert.equal(tools.worker_discover.annotations.readOnlyHint, true);
  assert.equal(tools.worker_discover.annotations.openWorldHint, true);

  assert.deepEqual(tools.shared_tool_discover.inputSchema.required, []);
  assert.deepEqual(Object.keys(tools.shared_tool_discover.inputSchema.properties), ["server", "query", "tool", "offset", "limit", "workspace"]);
  assert.equal(tools.shared_tool_discover.annotations.readOnlyHint, true);

  assert.deepEqual(tools.shared_tool_call.inputSchema.required, ["server", "tool"]);
  assert.deepEqual(Object.keys(tools.shared_tool_call.inputSchema.properties), ["server", "tool", "arguments", "workspace"]);
  assert.equal(tools.shared_tool_call.annotations.readOnlyHint, false);
  assert.equal(tools.shared_tool_call.annotations.destructiveHint, true);

  // Legacy monolithic tool name and per-tool unknown/cross-target parameters fail fast.
  const legacyCall = await mcp.call("pbot_worker", { action: "status", workspace });
  assert.equal(legacyCall.isError, true);
  const badCreateParam = await mcp.call("worker_create", { workspace, backend: "local-acp", message: "No message on create" });
  assert.equal(badCreateParam.isError, true);
  assert.ok(badCreateParam.text.includes("message"));
  const badDiscoverCombo1 = await mcp.call("worker_discover", { workspace, target: "backends", workerId: "w1" });
  assert.equal(badDiscoverCombo1.isError, true);
  const badDiscoverCombo2 = await mcp.call("worker_discover", { workspace, target: "overview", backend: "local-acp" });
  assert.equal(badDiscoverCombo2.isError, true);

  // Disabled workspace is rejected.
  const rejected = await mcp.call("worker_discover", { workspace: disabledWorkspace });
  assert.equal(rejected.isError, true);

  // worker_discover default ("overview") returns local backends and workers without probing models.
  const overview = await mcp.call("worker_discover", { workspace });
  assert.equal(overview.isError, false, overview.text);
  assert.equal(overview.data.target, "overview");
  assert.deepEqual(overview.data.workers, []);
  const missingWorker = await mcp.call("worker_result", { workerId: "missing-worker" });
  assert.equal(missingWorker.isError, true);
  assert.ok(missingWorker.text.includes("missing-worker"));
  assert.ok(missingWorker.text.includes("worker_discover"));
  assert.ok(!missingWorker.text.includes(controlDir));
  assert.ok(overview.data.backends.some(item => item.backend === "local-acp" && item.available && item.permission === "ask"));
  assert.equal(overview.data.backends.find(item => item.backend === "local-allow").permission, "allow");

  // worker_discover target="backends" lists built-in + custom backends.
  const backends = await mcp.call("worker_discover", { workspace, target: "backends" });
  assert.equal(backends.isError, false, backends.text);
  assert.equal(backends.data.target, "backends");
  const names = backends.data.backends.map(item => item.backend);
  for (const required of ["pi", "dsh", "claude", "antigravity", "codex", "qoder", "local-acp", "local-resume"]) assert.ok(names.includes(required));

  // worker_discover target="models" probes models and thinking without creating a persistent worker.
  const models = await mcp.call("worker_discover", { workspace, target: "models", backend: "local-acp" });
  assert.equal(models.isError, false, models.text);
  assert.equal(models.data.target, "models");
  assert.equal(models.data.backend, "local-acp");
  assert.deepEqual(models.data.models.map(item => item.value), ["acme-sonnet-4-5", "acme-opus-4-5"]);
  assert.deepEqual(models.data.thinking.map(item => item.value), ["low", "medium", "high", "xhigh"]);
  assert.equal(models.data.currentModel, "acme-sonnet-4-5");
  assert.equal(models.data.currentThinking, "medium");

  // worker_create requires backend explicitly and fails synchronously on invalid model.
  const missingBackend = await mcp.call("worker_create", { workspace });
  assert.equal(missingBackend.isError, true);
  const invalidCreate = await mcp.call("worker_create", { workspace, backend: "local-acp", model: "does-not-exist" });
  assert.equal(invalidCreate.isError, true);
  assert.match(invalidCreate.text, /acme-opus-4-5/);

  // Discover in a separate coordinator workspace. Only the target configures local-acp.
  const discovered = await mcp.call("worker_discover", { target: "templates", workspace: source });
  assert.equal(discovered.isError, false, discovered.text);
  const { portable, review, restricted } = Object.fromEntries(discovered.data.templates.map(template => [template.id, template]));
  assert.equal(portable.create.workspace, join(root, "home/project"));
  assert.deepEqual(review, { id: "review", name: "review", description: sourceRole, create: { ...templates.review.create, workspace } });
  const created = await mcp.call("worker_create", review.create);
  assert.equal(created.isError, false, created.text);
  assert.equal(created.data.state, "idle");
  assert.equal(created.data.alive, true);
  assert.deepEqual(created.data.selection, { model: "acme-opus-4-5", thinking: "high" });
  assert.deepEqual(created.data.capabilities, { resume: false });
  assert.equal(Object.hasOwn(created.data, "report"), false);
  const workerId = created.data.workerId;
  const control = JSON.parse(await readFile(join(controlDir, workerId, "worker.json"), "utf8"));
  assert.equal(control.workspace, workspace);
  assert.equal(JSON.stringify(control).includes(sourceRole), false);
  // Fresh idle worker keeps only minimal worker.json + state.json with zero pre-created subdirectories.
  assert.deepEqual((await readdir(join(controlDir, workerId))).sort(), ["state.json", "worker.json"]);
  templates.review.create.model = "acme-sonnet-4-5";
  await writeWorkerTemplates(source, templates);
  const refreshed = await mcp.call("worker_discover", { workspace: source, target: "templates" });
  assert.equal(refreshed.data.templates.find(template => template.id === "review").create.model, "acme-sonnet-4-5");

  // worker_send rejects unrelated params like model or workspace.
  const badRequestParam = await mcp.call("worker_send", { workerId, message: "Hi", model: "sonnet" });
  assert.equal(badRequestParam.isError, true);
  const badWorkspaceParam = await mcp.call("worker_send", { workspace, workerId, message: "Hi" });
  assert.equal(badWorkspaceParam.isError, true);

  // First worker_send injects workspace context once and waits synchronously by default.
  const first = await mcp.call("worker_send", { workerId, message: "Implement feature A" });
  assert.equal(first.isError, false, first.text);
  assert.equal(first.data.settled, true);
  assert.deepEqual(first.data.selection, { model: "acme-opus-4-5", thinking: "high" });
  assert.deepEqual(first.data.cycle, { state: "completed" });
  for (const trimmed of ["name", "requestId", "cycles", "nextOffset", "totalLength", "release", "parentSessionId", "transport"]) {
    assert.equal(Object.hasOwn(first.data, trimmed), false, trimmed);
  }
  assert.ok(first.data.report.includes("TURN=1 MODEL=acme-opus-4-5 THINKING=high ENV=OK"));
  assert.ok(first.data.report.includes("CUSTOM_EXPERT_RULE"));
  assert.ok(first.data.report.includes("Implement feature A"));
  assert.equal(first.data.report.includes(sourceRole), false);
  assert.equal(first.data.report.includes(targetRole), false);

  // Follow-up worker_send does not re-inject workspace context.
  const second = await mcp.call("worker_send", { workerId, message: "Follow up task" });
  assert.equal(second.isError, false, second.text);
  assert.equal(second.data.settled, true);
  assert.ok(second.data.report.includes("TURN=2"));
  assert.ok(second.data.report.includes("Follow up task"));
  assert.equal(second.data.report.includes("CUSTOM_EXPERT_RULE"), false);

  // Permission request: unified needsResponse + pendingRequests[kind="permission"] -> worker_reply.
  const needAllow = await mcp.call("worker_send", { workerId, message: "REQUEST_PERMISSION" });
  assert.equal(needAllow.isError, false, needAllow.text);
  assert.equal(needAllow.data.settled, false);
  assert.equal(needAllow.data.needsResponse, true);
  assert.equal(needAllow.data.pendingRequests.length, 1);
  assert.equal(needAllow.data.pendingRequests[0].kind, "permission");
  assert.ok(needAllow.data.pendingRequests[0].description.includes("Edit src/app.ts"));
  // Validation rejects content on permission and conflicting optionId.
  const wrongContent = await mcp.call("worker_reply", { workerId, action: "accept", content: { a: "1" } });
  assert.equal(wrongContent.isError, true);
  const wrongOption = await mcp.call("worker_reply", { workerId, action: "accept", optionId: "reject" });
  assert.equal(wrongOption.isError, true);
  // Background and bounded waits must not surface the active turn's permission request.
  const immediate = await mcp.call("worker_send", { workerId, message: "background after approval", waitMs: 0 });
  assert.equal(immediate.isError, false, immediate.text);
  assert.equal(immediate.data.pendingRequests, undefined);
  assert.equal(immediate.data.cycle, undefined);
  const queued = await mcp.call("worker_send", { workerId, message: "queued after approval", waitMs: 150 });
  assert.equal(queued.data.timedOut, true);
  assert.equal(queued.data.pendingRequests, undefined);
  assert.equal(queued.data.cycle, undefined);
  const blocked = await mcp.call("worker_result", { workerId, waitMs: 0 });
  assert.equal(blocked.data.settled, false);
  assert.equal(blocked.data.needsResponse, true);
  assert.deepEqual(blocked.data.pendingRequests, needAllow.data.pendingRequests);
  assert.equal(blocked.data.cycle, undefined);
  assert.equal(blocked.data.report, undefined);
  const [waiting] = (await mcp.call("worker_discover", { target: "workers", workerId })).data.workers;
  assert.deepEqual(waiting.pendingRequests, needAllow.data.pendingRequests);
  assert.equal(waiting.cycle, undefined);
  const approvedAlways = await mcp.call("worker_reply", {
    workerId,
    requestId: needAllow.data.pendingRequests[0].requestId,
    action: "accept",
    optionId: "allow-always",
  });
  assert.equal(approvedAlways.isError, false, approvedAlways.text);
  assert.equal(approvedAlways.data.settled, true);
  assert.ok(approvedAlways.data.report.includes("PERM=selected:allow-always"));

  const later = await mcp.call("worker_result", { workerId });
  assert.ok(later.data.report.includes("queued after approval"));

  // A slow reader must receive its own result even if the next turn finishes first.
  const slowReader = mcp.call("worker_send", { workerId, message: "DELAY:500 First observed turn" });
  const nextTurn = await mcp.call("worker_send", { workerId, message: "DELAY:150 Second observed turn", waitMs: 0 });
  assert.equal(nextTurn.isError, false, nextTurn.text);
  child.kill("SIGSTOP");
  try {
    const deadline = Date.now() + 5000;
    while (!JSON.parse(await readFile(join(controlDir, workerId, "output.json"), "utf8")).text.includes("Second observed turn")) {
      assert.ok(Date.now() < deadline, "worker did not finish its second turn");
      await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
    }
  } finally { child.kill("SIGCONT"); }
  const ownOutput = await slowReader;
  assert.equal(ownOutput.isError, false, ownOutput.text);
  assert.ok(ownOutput.data.report.includes("First observed turn"));

  // Default accept / decline / cancel without optionId.
  const needDeny = await mcp.call("worker_send", { workerId, message: "REQUEST_PERMISSION" });
  assert.equal(needDeny.data.needsResponse, true);
  const denied = await mcp.call("worker_reply", { workerId, action: "decline" });
  assert.equal(denied.isError, false, denied.text);
  assert.equal(denied.data.settled, true);
  assert.ok(denied.data.report.includes("PERM=selected:reject"));

  const needCancel = await mcp.call("worker_send", { workerId, message: "REQUEST_PERMISSION" });
  assert.equal(needCancel.data.needsResponse, true);
  const cancelled = await mcp.call("worker_reply", { workerId, action: "cancel" });
  assert.equal(cancelled.isError, false, cancelled.text);
  assert.equal(cancelled.data.settled, true);
  assert.ok(cancelled.data.report.includes("PERM=cancelled"));

  // ACP elicitation/create (mode="form", AskUserQuestion-style) -> needsResponse + pendingRequests[kind="form"] -> worker_reply.
  const needForm = await mcp.call("worker_send", { workerId, message: "REQUEST_FORM" });
  assert.equal(needForm.isError, false, needForm.text);
  assert.equal(needForm.data.settled, false);
  assert.equal(needForm.data.needsResponse, true);
  assert.equal(needForm.data.pendingRequests.length, 1);
  assert.equal(needForm.data.pendingRequests[0].kind, "form");
  assert.equal(needForm.data.pendingRequests[0].message, "请选择实现方案");
  assert.ok(needForm.data.pendingRequests[0].schema.properties.question_0);
  // Validation rejects optionId on form elicitation and content on decline.
  assert.equal((await mcp.call("worker_reply", { workerId, action: "accept", optionId: "allow" })).isError, true);
  assert.equal((await mcp.call("worker_reply", { workerId, action: "decline", content: { question_0: "Plan A" } })).isError, true);
  const afterForm = await mcp.call("worker_send", { workerId, message: "queued after form", waitMs: 0 });
  assert.equal(afterForm.data.pendingRequests, undefined);
  assert.equal(afterForm.data.cycle, undefined);
  const formBlocked = await mcp.call("worker_result", { workerId });
  assert.equal(formBlocked.data.needsResponse, true);
  assert.deepEqual(formBlocked.data.pendingRequests, needForm.data.pendingRequests);
  assert.equal(formBlocked.data.cycle, undefined);
  const answeredForm = await mcp.call("worker_reply", {
    workerId,
    requestId: needForm.data.pendingRequests[0].requestId,
    action: "accept",
    content: { question_0: "Plan B", question_0_custom: "Port 8080" },
  });
  assert.equal(answeredForm.isError, false, answeredForm.text);
  assert.equal(answeredForm.data.settled, true);
  assert.ok(answeredForm.data.report.includes('ELICIT=accept:{"question_0":"Plan B","question_0_custom":"Port 8080"}'));
  assert.ok((await mcp.call("worker_result", { workerId })).data.report.includes("queued after form"));

  // Form elicitation declined.
  const needFormDecline = await mcp.call("worker_send", { workerId, message: "REQUEST_FORM" });
  assert.equal(needFormDecline.data.needsResponse, true);
  const declinedForm = await mcp.call("worker_reply", { workerId, action: "decline" });
  assert.equal(declinedForm.isError, false, declinedForm.text);
  assert.equal(declinedForm.data.settled, true);
  assert.ok(declinedForm.data.report.includes("ELICIT=decline"));

  // ACP elicitation/create (mode="url") -> needsResponse + pendingRequests[kind="url"] -> worker_reply.
  const needUrl = await mcp.call("worker_send", { workerId, message: "REQUEST_URL" });
  assert.equal(needUrl.isError, false, needUrl.text);
  assert.equal(needUrl.data.settled, false);
  assert.equal(needUrl.data.needsResponse, true);
  assert.equal(needUrl.data.pendingRequests[0].kind, "url");
  assert.equal(needUrl.data.pendingRequests[0].url, "https://example.test/auth");
  assert.equal((await mcp.call("worker_reply", { workerId, action: "accept", content: { ok: true } })).isError, true);
  const acceptedUrl = await mcp.call("worker_reply", { workerId, action: "accept" });
  assert.equal(acceptedUrl.isError, false, acceptedUrl.text);
  assert.equal(acceptedUrl.data.settled, true);
  assert.ok(acceptedUrl.data.report.includes("ELICIT_URL=accept"));

  // The output can arrive just before the final atomic state write. Check one settled snapshot.
  await t.waitFor(async () => {
    const directory = join(controlDir, workerId);
    const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    assert.equal(state.state, "idle");
    assert.deepEqual((await readdir(directory)).sort(), ["output.json", "state.json", "worker.json"]);
  });

  // Long report returns nextOffset and paginates immediately via worker_result + offset.
  const longTurn = await mcp.call("worker_send", { workerId, message: "LONG_REPORT" });
  assert.equal(longTurn.isError, false, longTurn.text);
  assert.equal(longTurn.data.settled, true);
  assert.equal(longTurn.data.nextOffset, 16_000);
  assert.ok(longTurn.data.totalLength > 17_000);
  const page2 = await mcp.call("worker_result", { workerId, offset: longTurn.data.nextOffset });
  assert.equal(page2.isError, false, page2.text);
  assert.equal(page2.data.settled, true);
  assert.equal(Object.hasOwn(page2.data, "nextOffset"), false);
  assert.ok((longTurn.data.report + page2.data.report).includes(":LONG_END"));

  assert.equal(typeof longTurn.data.cycleId, "string");
  await mcp.call("worker_send", { workerId, message: "Another short report" });
  const retained = await mcp.call("worker_result", { workerId, cycleId: longTurn.data.cycleId, offset: longTurn.data.nextOffset });
  assert.equal(retained.isError, false, retained.text);
  assert.equal(retained.data.report, page2.data.report);
  assert.equal((await mcp.call("worker_result", { workerId, cycleId: longTurn.data.cycleId, offset: longTurn.data.totalLength + 1 })).isError, true);

  // Workspace-configured permission: "allow" and "deny" settle without interrupting the parent session.
  const allowWorker = await mcp.call("worker_create", { workspace, backend: "local-allow" });
  assert.equal(allowWorker.isError, false, allowWorker.text);
  assert.equal(allowWorker.data.selection.model, "acme-sonnet-4-5");
  assert.equal(allowWorker.data.selection.thinking, "medium");
  const autoAllow = await mcp.call("worker_send", { workerId: allowWorker.data.workerId, message: "REQUEST_PERMISSION" });
  assert.equal(autoAllow.isError, false, autoAllow.text);
  assert.equal(autoAllow.data.settled, true);
  assert.ok(autoAllow.data.report.includes("PERM=selected:allow"));

  const denyWorker = await mcp.call("worker_create", restricted.create);
  assert.equal(denyWorker.isError, false, denyWorker.text);
  const autoDeny = await mcp.call("worker_send", { workerId: denyWorker.data.workerId, message: "REQUEST_PERMISSION" });
  assert.equal(autoDeny.isError, false, autoDeny.text);
  assert.equal(autoDeny.data.settled, true);
  assert.ok(autoDeny.data.report.includes("PERM=selected:reject"));

  // worker_discover target="workers" returns all or single worker uniformly in workers[].
  const allWorkers = await mcp.call("worker_discover", { workspace, target: "workers" });
  assert.equal(allWorkers.isError, false, allWorkers.text);
  assert.equal(allWorkers.data.target, "workers");
  assert.ok(allWorkers.data.workers.some(item => item.workerId === workerId));
  const oneWorker = await mcp.call("worker_discover", { workspace, target: "workers", workerId });
  assert.equal(oneWorker.isError, false, oneWorker.text);
  assert.equal(oneWorker.data.workers.length, 1);
  assert.equal(oneWorker.data.workers[0].workerId, workerId);
  assert.equal(oneWorker.data.workers[0].cycle.state, "completed");

  // Explicit background dispatch and a bounded wait still return control to the caller.
  const asyncWorker = await mcp.call("worker_create", { workspace, backend: "local-acp" });
  const asyncReq = await mcp.call("worker_send", { workerId: asyncWorker.data.workerId, message: "DELAY:1500 Async work", waitMs: 0 });
  assert.equal(asyncReq.isError, false, asyncReq.text);
  assert.equal(Object.hasOwn(asyncReq.data, "report"), false);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "observer", method: "tools/call",
    params: { name: "worker_result", arguments: { workerId: asyncWorker.data.workerId } } }) + "\n");
  const shortWait = await mcp.call("worker_result", { workerId: asyncWorker.data.workerId, waitMs: 100 }, { progressToken: "tok-wait" });
  assert.equal(shortWait.isError, false, shortWait.text);
  assert.equal(shortWait.data.timedOut, true);
  assert.equal(shortWait.data.report, undefined);
  // Cancel one observer while another waits on the same work.
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "observer" } }) + "\n");
  const finished = await mcp.call("worker_result", { workerId: asyncWorker.data.workerId }, { progressToken: "tok-wait" });
  assert.equal(finished.isError, false, finished.text);
  assert.equal(finished.data.settled, true);
  assert.ok(finished.data.report.includes("Async work"));

  // All three default waits span the former 50-second deadline on one live stdio connection.
  const [parWorkerA, parWorkerB] = await Promise.all([
    mcp.call("worker_create", { workspace, backend: "local-acp" }, { progressToken: "startup" }),
    mcp.call("worker_create", { workspace, backend: "local-acp" }),
  ]);
  const approval = await mcp.call("worker_send", { workerId: parWorkerB.data.workerId, message: "REQUEST_PERMISSION AFTER_REPLY:51500" });
  assert.equal(approval.data.needsResponse, true);
  const background = await mcp.call("worker_send", { workerId: asyncWorker.data.workerId, message: "DELAY:51500 Background", waitMs: 0 });
  assert.equal(background.isError, false, background.text);
  const [parA, parB, report] = await Promise.all([
    mcp.call("worker_send", { workerId: parWorkerA.data.workerId, message: "DELAY:51500 Parallel A" }, { progressToken: "task" }),
    mcp.call("worker_reply", { workerId: parWorkerB.data.workerId, action: "accept" }, { progressToken: "approval" }),
    mcp.call("worker_result", { workerId: asyncWorker.data.workerId }, { progressToken: "output" }),
  ]);
  assert.equal(parA.data.settled, true);
  assert.equal(parB.data.settled, true);
  assert.equal(report.data.settled, true);
  assert.ok(parA.data.report.includes("Parallel A"));
  assert.ok(parB.data.report.includes("PERM=selected:allow"));
  assert.ok(report.data.report.includes("Background"));
  assert.deepEqual(mcp.notifications, []);
  assert.deepEqual(mcp.unexpectedReplies, []);

  // worker_send on a closed resumable worker automatically resumes it.
  const resumable = await mcp.call("worker_create", { workspace, backend: "local-resume" });
  assert.equal(resumable.data.capabilities.resume, true);
  const beforeClose = await mcp.call("worker_send", { workerId: resumable.data.workerId, message: "Before close" });
  assert.equal(beforeClose.data.settled, true);
  await mcp.call("worker_close", { workerId: resumable.data.workerId });
  for (let i = 0; i < 50; i++) {
    const check = await mcp.call("worker_discover", { workspace, target: "workers", workerId: resumable.data.workerId });
    if (!check.data.workers[0].alive) break;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  }
  const autoResumed = await mcp.call("worker_send", { workerId: resumable.data.workerId, message: "After close" });
  assert.equal(autoResumed.isError, false, autoResumed.text);
  assert.equal(autoResumed.data.settled, true);
  assert.ok(autoResumed.data.report.includes("After close"));
  assert.equal(autoResumed.data.report.includes("CUSTOM_EXPERT_RULE"), false);

  for (const id of [
    workerId, allowWorker.data.workerId, denyWorker.data.workerId,
    parWorkerA.data.workerId, parWorkerB.data.workerId, resumable.data.workerId,
  ]) {
    const closed = await mcp.call("worker_close", { workerId: id });
    assert.equal(closed.isError, false);
  }
  // EOF must release a pending default wait and its worker.
  const inFlight = await mcp.call("worker_send", { workerId: asyncWorker.data.workerId, message: "DELAY:60000", waitMs: 0 });
  assert.equal(inFlight.isError, false, inFlight.text);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "on-disconnect", method: "tools/call",
    params: { name: "worker_result", arguments: { workerId: asyncWorker.data.workerId } } }) + "\n");
  const running = await mcp.call("worker_result", { workerId: asyncWorker.data.workerId, waitMs: 100 });
  assert.equal(running.data.timedOut, true);
  const bounded = mcp.call("worker_result", { workerId: asyncWorker.data.workerId, waitMs: 150 });
  await mcp.close();
  assert.equal((await bounded).data.timedOut, true);
  assert.equal(child.exitCode, 0);
  await assert.rejects(access(controlDir), { code: "ENOENT" });
  assert.equal(await readFile(sourceFile, "utf8"), JSON.stringify(templates));

  // When PBOT_HOST is set, worker_discover(target="models") defaults to current host, while worker_create still requires explicit backend.
  const hostedChild = spawn(process.execPath, [join(pluginDir, "lib/extension/mcp.js")], {
    cwd: pluginDir,
    env: { PATH: process.env.PATH, HOME: join(root, "second-home"), PBOT_WORKSPACE_ROOT: source, PBOT_HOST: "local-acp" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const hosted = new McpClient(hostedChild, workerTimeouts);
  t.after(() => hosted.close());
  await hosted.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
  const relocated = await hosted.call("worker_discover", { target: "templates" });
  assert.equal(relocated.data.templates[0].create.workspace, join(root, "second-home/project"));
  const nextWorker = await hosted.call("worker_create", relocated.data.templates.find(template => template.id === "review").create);
  assert.equal(nextWorker.isError, false, nextWorker.text);
  assert.equal(nextWorker.data.selection.model, "acme-sonnet-4-5");
  await access(join(workspace, ".pbot/worker/runtime", nextWorker.data.workerId, "worker.json"));
  await assert.rejects(access(join(source, ".pbot/worker/runtime")), { code: "ENOENT" });
  const plain = await hosted.call("worker_create", { workspace: disabledWorkspace, backend: "local-deny" });
  assert.equal(plain.isError, false, plain.text);
  const plainId = plain.data.workerId;
  const record = JSON.parse(await readFile(join(source, ".pbot/worker/runtime", plainId, "worker.json"), "utf8"));
  assert.equal(record.workspace, disabledWorkspace);
  assert.equal(record.acp.permission, "allow");
  const plainWorkers = await hosted.call("worker_discover", { target: "workers", workerId: plainId });
  assert.equal(plainWorkers.data.workers[0].workerId, plainId);
  const reply = await hosted.call("worker_send", { workerId: plainId, message: "REPORT_CWD" });
  assert.equal(reply.data.report, disabledWorkspace);
  await assert.rejects(access(join(disabledWorkspace, ".pbot")), { code: "ENOENT" });
  await mkdir(join(disabledWorkspace, ".pbot"));
  await writeFile(join(disabledWorkspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { workers: false } }));
  const disabledInput = await hosted.call("worker_send", { workerId: plainId, message: "REPORT_CWD" });
  assert.equal(disabledInput.isError, true);
  assert.ok(disabledInput.text.includes(disabledWorkspace));
  const sourceConfig = join(source, ".pbot/config.json");
  const sourceSettings = await readFile(sourceConfig);
  await writeFile(sourceConfig, '{"enabled":false}');
  assert.deepEqual((await hosted.request("tools/list")).result.tools, []);
  assert.equal((await hosted.call("worker_close", { workerId: plainId })).isError, true);
  await writeFile(sourceConfig, sourceSettings);
  assert.equal((await hosted.call("worker_close", { workerId: plainId })).isError, false);
  await writeFile(join(disabledWorkspace, ".pbot/config.json"), '{"enabled":false}');
  for (let i = 0; i < 50; i++) {
    const check = await hosted.call("worker_discover", { target: "workers", workerId: plainId });
    if (!check.data.workers[0].alive) break;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  }
  const blockedResume = await hosted.call("worker_send", { workerId: plainId, message: "REPORT_CWD" });
  assert.equal(blockedResume.isError, true);
  assert.ok(blockedResume.text.includes(disabledWorkspace));
  assert.ok(!blockedResume.text.includes(".pbot"));
  await writeFile(join(disabledWorkspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { workers: false } }));
  const disabledResume = await hosted.call("worker_send", { workerId: plainId, message: "REPORT_CWD" });
  assert.equal(disabledResume.isError, true);
  assert.equal(disabledResume.text, disabledInput.text);
  assert.notEqual(disabledResume.text, blockedResume.text);
  await writeFile(sourceFile, "{");
  const broken = await hosted.call("worker_discover", { target: "templates", workspace: source });
  assert.equal(broken.isError, true);
  assert.ok(broken.text.length > 0);
  assert.ok(!broken.text.includes(sourceFile));
  const defaultModels = await hosted.call("worker_discover", { workspace, target: "models" });
  assert.equal(defaultModels.isError, false, defaultModels.text);
  assert.equal(defaultModels.data.backend, "local-acp");
  const createWithoutBackend = await hosted.call("worker_create", { workspace });
  assert.equal(createWithoutBackend.isError, true);

  const owned = { workerId: nextWorker.data.workerId };
  const saved = join(workspace, ".pbot/worker/runtime", owned.workerId, "worker.json");
  const workspaceConfig = join(workspace, ".pbot/config.json");
  const workspaceSettings = await readFile(workspaceConfig);
  await writeFile(workspaceConfig, JSON.stringify({ enabled: true, features: { workers: false } }));
  assert.equal((await hosted.call("worker_send", { ...owned, message: "REPORT_CWD" })).isError, true);
  assert.equal((await hosted.call("worker_close", owned)).isError, true);
  await writeFile(workspaceConfig, workspaceSettings);
  const otherSession = new McpWorkerRuntime(undefined, "another-session");
  try {
    await assert.rejects(otherSession.callTool("worker_close", owned, undefined, workspace), /当前会话/);
    assert.equal(JSON.parse(await readFile(saved, "utf8")).stop, false);
  } finally {
    await otherSession.close();
  }
  const closed = await hosted.call("worker_close", owned);
  assert.equal(closed.isError, false, closed.text);
  const stopped = JSON.parse(await readFile(saved, "utf8"));
  assert.equal(stopped.stop, true);
  assert.ok(Number.isInteger(stopped.pid) && stopped.pid > 0);
  const alive = () => {
    try { process.kill(stopped.pid, 0); return true; }
    catch (error) { assert.equal(error.code, "ESRCH"); return false; }
  };
  for (let i = 0; i < 100 && alive(); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(alive(), false);
  await hosted.close();
  assert.deepEqual(await readdir(join(workspace, ".pbot/worker")), ["templates.json"]);
});

test("closing an MCP runtime stops calls still resolving their workspace", async t => {
  const root = await mkdtemp(join(tmpdir(), "pbot-close-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  const runtime = new McpWorkerRuntime(join(root, "workers"), "session");
  const call = runtime.callTool("worker_discover", { workspace: root, target: "workers" }, undefined, root);
  await runtime.close();
  await assert.rejects(call, /关闭/);
});
