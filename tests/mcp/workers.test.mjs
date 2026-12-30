import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { workspaceFeatures } from "../../dist/services/workspace/workspace-config.js";
import { McpWorkerRuntime, mcpWorkerToolNames, nativePbotServer, parseWorkerCommand, runWorkerCommand } from "../../dist/extension/mcp/workers.js";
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
import { readFileSync, writeFileSync } from "node:fs";
let buffer = "";
let turns = 0;
let pendingPerm = false;
let pendingElicit = null;
let clientCaps = {};
let currentModel = "acme-sonnet-4-5";
let currentThinking = "medium";
let currentWindow = "auto";
const windows = process.env.TEST_WINDOWS === "1";
const settingsFile = process.env.TEST_SETTINGS_FILE;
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
  ...(windows ? [{
    id: "context_window", type: "select", name: "Context window", currentValue: currentWindow,
    options: ["auto", "8192", "16384", ...(currentModel === "acme-opus-4-5" ? ["32768"] : [])]
      .map(value => ({ value, name: value })),
  }] : []),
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
      const error = process.env.TEST_RESUME_ERROR;
      if (error) {
        send({ jsonrpc: "2.0", id: msg.id, error: {
          code: error === "auth" ? -32000 : -32002, message: "Resume error " + error,
          data: { sessionId: error === "other" ? "different-id" : msg.params.sessionId },
        } });
        continue;
      }
      if (settingsFile) [currentModel, currentThinking, currentWindow] = JSON.parse(readFileSync(settingsFile, "utf8"));
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    } else if (msg.method === "session/set_config_option") {
      if (msg.params.configId !== process.env.TEST_IGNORE_SETTING) {
        if (msg.params.configId === "model") {
          if (!configOptions()[0].options.some(option => option.value === msg.params.value)) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid model" } });
            continue;
          }
          currentModel = msg.params.value;
          if (windows) { currentWindow = "auto"; currentThinking = "medium"; }
        }
        if (msg.params.configId === "thought_level") currentThinking = msg.params.value;
        if (msg.params.configId === "context_window") currentWindow = msg.params.value;
      }
      if (settingsFile) writeFileSync(settingsFile, JSON.stringify([currentModel, currentThinking, currentWindow]));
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
                type: "object", required: ["question_0"],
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
        const body = text === "REPORT_SETTINGS" ? JSON.stringify([currentModel, currentThinking, currentWindow, turns])
          : text === "REPORT_MOUNT" ? JSON.stringify({
          host: process.env.PBOT_HOST, session: process.env.PBOT_MCP_SESSION_ID, control: process.env.PBOT_MCP_AGENT_DIR,
          root: process.env.PBOT_WORKSPACE_ROOT, member: process.env.PBOT_SUBAGENT_RUN_ID,
        }) : text === "REPORT_CWD" ? process.cwd() : text.includes("LONG_REPORT")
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
        if (text === "IDLE_INTERACTIONS") setTimeout(() => {
          send({ jsonrpc: "2.0", id: "idle-permission", method: "session/request_permission", params: {
            sessionId: msg.params.sessionId, toolCall: { toolCallId: "after-turn", title: "Late permission" },
            options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }],
          } });
          send({ jsonrpc: "2.0", id: "idle-form", method: "elicitation/create", params: {
            sessionId: msg.params.sessionId, mode: "form", message: "Late form", requestedSchema: { type: "object", properties: {} },
          } });
        }, 150);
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
        if (text.includes("MARK_DELAY")) writeFileSync("delay.started", String(process.pid));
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
    } else if (msg.id === "idle-permission" || msg.id === "idle-form") {
      writeFileSync(msg.id + ".json", JSON.stringify(msg.result ?? msg.error));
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
  const native = new McpWorkerRuntime(control, "native-session");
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

  const call = clientCalls(mcp);
  const input = { backend: "local", workspace: target, message: "REPORT_CWD" };
  const first = await call("worker_send", input);
  const second = await chat("send " + JSON.stringify(input));
  const ids = [first.taskId, second.taskId].sort();
  assert.deepEqual((await chat("status " + first.taskId)).tasks.map(task => task.taskId), [first.taskId]);
  assert.deepEqual((await call("worker_list")).tasks.map(task => task.taskId).sort(), ids);
  assert.equal((await chat("result " + first.taskId + " 1")).report, target);
  assert.equal((await call("worker_result", second)).report, target);
  const mountInfo = await call("worker_send", { taskId: first.taskId, message: "REPORT_MOUNT" });
  assert.deepEqual(JSON.parse((await chat("result " + first.taskId)).report), { root: target, member: first.taskId });

  // Let both processes retire, then submit through both mounts at once.
  const pidOf = async id => JSON.parse(await readFile(join(control, id, "worker.json"), "utf8")).pid;
  const previous = await pidOf(first.taskId);
  await t.waitFor(() => assert.throws(() => process.kill(-previous, 0), { code: "ESRCH" }), { timeout: 5000 });
  const follow = number => ({ taskId: first.taskId, message: "mixed-" + number });
  const parallel = await Promise.all(Array.from({ length: 8 }, (_, index) => index % 2
    ? chat("send " + JSON.stringify(follow(index))) : call("worker_send", follow(index))));
  assert.deepEqual(parallel.map(item => item.turn).sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9, 10]);
  const newPid = await pidOf(first.taskId);
  assert.notEqual(newPid, previous);
  for (const [index, receipt] of parallel.entries()) {
    assert.equal(receipt.taskId, first.taskId);
    const result = await call("worker_result", receipt);
    assert.ok(result.report.endsWith("mixed-" + index));
    assert.ok(result.report.startsWith("TURN=" + (receipt.turn - 2) + " "));
    if (receipt.turn === 3) assert.equal(result.context, "rebuilt");
  }
  assert.equal(await pidOf(first.taskId), newPid);
  assert.equal((await call("worker_result", first)).report, target);
  for (const taskId of ids) {
    const pending = await call("worker_send", { taskId, message: "REQUEST_PERMISSION" });
    assert.equal((await call("worker_result", pending)).status, "needs_reply");
  }

  await writeFile(config, '{"enabled":false}');
  assert.deepEqual((await chat("status")).tasks, []);
  assert.equal((await mcp.call("worker_result", second)).isError, true);
  await assert.rejects(chat("cancel " + first.taskId));

  const other = new McpWorkerRuntime(control, "another-native-session");
  t.after(() => other.close());
  await writeFile(config, JSON.stringify({ enabled: true, acp: { local: { command: process.execPath, args: [program] } } }));
  await assert.rejects(other.callTool("worker_result", mountInfo, undefined, root));
  const unrelated = await other.callTool("worker_send", { ...input, message: "REQUEST_PERMISSION" }, undefined, root);
  const ownPids = await Promise.all(ids.map(pidOf));
  const otherPid = await pidOf(unrelated.taskId);
  await native.close(true);
  await mcp.close();
  for (const pid of ownPids) process.kill(-pid, 0);

  const reader = new McpWorkerRuntime(control, "native-session");
  assert.equal((await reader.callTool("worker_result", second, undefined, root)).report, target);
  await reader.close(true);
  // Quit a restored native session before it has needed any worker tools.
  const restored = new McpWorkerRuntime(control, "native-session");
  await restored.close();
  for (const id of ids) await assert.rejects(access(join(control, id)), { code: "ENOENT" });
  for (const pid of ownPids) assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  process.kill(-otherPid, 0);
  await other.close();
  await assert.rejects(access(control), { code: "ENOENT" });
});

async function localWorkers(t, host) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-queued-")));
  const program = join(root, "acp.mjs");
  await mkdir(join(root, ".pbot"));
  await writeFile(program, acpServerScript);
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, features: { prompts: false },
    acp: { local: { command: process.execPath, args: [program], env: { TEST_SUPPORTS_RESUME: "1" } },
      plain: { command: process.execPath, args: [program] } },
  }));
  const child = spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, PBOT_WORKSPACE_ROOT: root, ...(host ? { PBOT_HOST: host } : {}) },
  });
  const mcp = new McpClient(child);
  t.after(async () => {
    try { await mcp.close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  return { root, child, mcp, call: clientCalls(mcp) };
}

function clientCalls(client) {
  return async (name, args = {}, meta) => {
    const response = await client.call(name, args, meta);
    assert.equal(response.isError, false, response.text);
    return response.data;
  };
}

function replyTo(result, answer) {
  const [{ taskId, turn, requestId }] = result.pendingRequests;
  return { taskId, turn, requestId, ...answer };
}

test("MCP client identity supplies @host only when the mount has no configured identity", async t => {
  for (const fixed of [undefined, "local"]) {
    const { root, mcp, call } = await localWorkers(t, fixed);
    const file = join(root, ".pbot/config.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    config.acp.codex = config.acp.local;
    await writeFile(file, JSON.stringify(config));
    await mcp.request("initialize", { clientInfo: { name: "OpenAI Codex", version: "1" }, capabilities: {} });
    const receipt = await call("worker_send", { templateId: "general", message: "REPORT_CWD" });
    assert.equal((await call("worker_result", receipt)).report, root);
    const [task] = (await call("worker_list", { taskId: receipt.taskId })).tasks;
    assert.equal(task.backend, fixed ?? "codex");
    const probe = await call("worker_list", { kind: "models", backend: "@host" });
    assert.equal(probe.backend, task.backend);
  }
});

test("discovery, probing and execution in a plain directory resolve the same workspace command", async t => {
  const { root, call } = await localWorkers(t);
  const folder = join(root, "sub");
  await mkdir(folder);
  const command = "./worker-cli";
  await writeFile(join(root, command), acpServerScript, { mode: 0o700 });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, features: { prompts: false }, workers: { defaultBackend: "local" }, acp: { local: { command } },
  }));
  const list = await call("worker_list", { kind: "backends", workspace: "sub" });
  assert.equal(list.backends.find(entry => entry.backend === "local").resolvedCommand, join(root, command));
  const models = await call("worker_list", { kind: "models", backend: "local", workspace: "./sub" });
  const first = await call("worker_send", { templateId: "general", workspace: "sub", message: "REPORT_CWD" });
  const result = await call("worker_result", first);
  assert.equal(result.report, folder);
  assert.deepEqual(result.selection, models.selection);
  assert.deepEqual(await readdir(folder), []);
});

test("general resolves the caller or workspace backend and an explicit recipient never silently falls back", async t => {
  const { root, call, mcp } = await localWorkers(t, "local");
  const send = fields => call("worker_send", { ...fields, message: "REPORT_CWD" });
  const details = async receipt => (await call("worker_list", { taskId: receipt.taskId })).tasks[0];
  const first = await send({ templateId: "general" });
  assert.equal((await call("worker_result", first)).report, root);
  assert.equal((await details(first)).backend, "local");
  assert.equal((await call("worker_list", { kind: "models", backend: "@host" })).backend, "local");
  await assert.rejects(access(join(root, ".pbot/worker/templates.json")), { code: "ENOENT" });

  const path = join(root, ".pbot/config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.workers = { defaultBackend: "plain", defaultModel: "Opus 4.5", defaultThinking: "high" };
  await writeFile(path, JSON.stringify(config));
  const second = await send({ templateId: "general" });
  assert.equal((await details(second)).backend, "plain");
  assert.deepEqual((await call("worker_result", second)).selection, { model: "acme-opus-4-5", thinking: "high" });
  const original = await call("worker_send", { taskId: first.taskId, message: "next" });
  assert.deepEqual((await call("worker_result", original)).selection, { model: "acme-sonnet-4-5", thinking: "medium" });

  await writeWorkerTemplates(root, { general: { name: "Special", backend: "@host", thinking: "low" } });
  const third = await send({ templateId: "general" });
  assert.equal((await details(third)).backend, "local");
  assert.equal((await call("worker_result", third)).selection.thinking, "low");
  const fourth = await send({ templateId: "general", backend: "plain" });
  assert.equal((await details(fourth)).backend, "plain");
  assert.equal((await call("worker_result", fourth)).selection.thinking, "low");
  assert.equal((await details(await send({ backend: "@host" }))).backend, "local");
  assert.equal((await mcp.call("worker_send", { templateId: "general", backend: "missing", message: "stop" })).isError, true);
});

test("an unidentified host requires an explicit backend or a configured default", async t => {
  const { mcp, call } = await localWorkers(t);
  for (const target of [{ templateId: "general" }, { backend: "@host" }]) {
    const reply = await mcp.call("worker_send", { ...target, message: "do not guess" });
    assert.equal(reply.isError, true);
    assert.match(reply.text, /@host/);
  }
  assert.deepEqual((await call("worker_list")).tasks, []);
  const first = await call("worker_send", { templateId: "general", backend: "local", message: "explicit" });
  assert.equal((await call("worker_result", first)).status, "completed");
});

test("relative worker paths and filters use the physical bound directory even through a symlink", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-linked-")));
  const root = join(base, "physical", "root"), link = join(base, "link");
  const expected = join(base, "physical", "sibling"), other = join(base, "sibling");
  const program = join(base, "acp.mjs");
  await mkdir(join(root, ".pbot"), { recursive: true });
  await mkdir(expected); await mkdir(other); await symlink(root, link, "dir");
  await writeFile(program, acpServerScript);
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, acp: { local: { command: process.execPath, args: [program] } },
  }));
  await writeWorkerTemplates(root, { review: { backend: "local", workspace: "../sibling" } });
  const mcp = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: base, env: { PATH: process.env.PATH, HOME: base, PBOT_WORKSPACE_ROOT: link },
  }));
  t.after(async () => { try { await mcp.close(); } finally { await rm(base, { recursive: true, force: true }); } });
  const call = clientCalls(mcp);
  const { templates } = await call("worker_list", { kind: "templates" });
  assert.equal(templates.find(item => item.templateId === "review").workspace, expected);
  for (const args of [{ templateId: "review" }, { templateId: "review", workspace: "../sibling" }, { backend: "local", workspace: "../sibling" }]) {
    const ref = await call("worker_send", { ...args, message: "REPORT_CWD" });
    assert.equal((await call("worker_result", ref)).report, expected);
    const [task] = (await call("worker_list", { taskId: ref.taskId, workspace: "../sibling" })).tasks;
    assert.equal(task.workspace, expected);
  }
  assert.equal((await call("worker_list", { kind: "tasks", workspace: "../sibling" })).tasks.length, 3);
  assert.deepEqual((await call("worker_list", { kind: "tasks", workspace: other })).tasks, []);
});

test("worker_list never credits a blocked or cancelled queued turn with its predecessor's model", async t => {
  const { root, call } = await localWorkers(t);
  await writeWorkerTemplates(root, { review: { backend: "local", model: "Opus 4.5", thinking: "high" } });
  const first = await call("worker_send", { templateId: "review", message: "REQUEST_PERMISSION" });
  const { taskId } = first;
  const ask = await call("worker_result", first);
  assert.equal(ask.status, "needs_reply");
  const inspect = async args => (await call("worker_list", args)).tasks[0];
  const initial = (await inspect({ taskId })).selection;
  assert.deepEqual(initial, { model: "acme-opus-4-5", thinking: "high" });
  const next = await call("worker_send", { taskId, message: "never admitted" });
  for (const args of [{}, { taskId }]) {
    const blocked = await inspect(args);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.turn, next.turn);
    assert.equal(blocked.selection, undefined);
  }
  assert.deepEqual((await call("worker_cancel", { taskId })).cancelRequested, [1, 2]);
  const result = await call("worker_result", next);
  assert.equal(result.status, "cancelled");
  assert.equal(result.selection, undefined);
  for (const args of [{}, { taskId }]) {
    const cancelled = await inspect(args);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.selection, undefined);
  }
  assert.equal((await call("worker_result", first)).status, "cancelled");
});

test("one workspace resolves from request then template, retaining the sender's template and target permissions", async t => {
  const { root, call, mcp } = await localWorkers(t, "local");
  const folder = join(root, "member");
  await mkdir(join(folder, ".pbot"), { recursive: true });
  const config = {
    enabled: true, features: { prompts: false },
    workers: { defaultBackend: "remote", defaultModel: "Sonnet 4.5", defaultThinking: "low", defaultContextWindow: 8192 },
    acp: { remote: { command: process.execPath, args: [join(root, "acp.mjs")], permission: "deny", env: { TEST_WINDOWS: "1" } } },
  };
  await writeFile(join(folder, ".pbot/config.json"), JSON.stringify(config));
  const templates = {
    review: { workspace: "./missing", backend: "unavailable", model: "Opus 4.5", thinking: "xhigh" },
    routed: { workspace: "./member", thinking: "high" },
    user: { workspace: "~/member" },
  };
  await writeWorkerTemplates(root, templates);
  await writeWorkerTemplates(folder, { review: { backend: "unknown", workspace: "./conflicting" } });
  const receipt = await call("worker_send", {
    templateId: "review", backend: "remote", workspace: "./member", message: "REQUEST_PERMISSION",
  });
  const response = await call("worker_result", receipt);
  assert.equal(response.report, "PERM=selected:reject");
  assert.deepEqual(response.selection, { model: "acme-opus-4-5", thinking: "xhigh", contextWindow: 8192 });
  const [listed] = (await call("worker_list", { workspace: "member", kind: "tasks" })).tasks;
  assert.equal(listed.workspace, folder);
  assert.equal(listed.backend, "remote");
  assert.equal(listed.templateId, "review");
  assert.equal(Object.hasOwn(listed, "cwd"), false);
  assert.deepEqual((await call("worker_list", { workspace: "." })).tasks, []);

  const run = async fields => call("worker_result", await call("worker_send", { message: "REPORT_CWD", ...fields }));
  const inherited = await run({ templateId: "routed" });
  assert.equal(inherited.report, folder);
  assert.deepEqual(inherited.selection, { model: "acme-sonnet-4-5", thinking: "high", contextWindow: 8192 });
  assert.equal((await run({ templateId: "routed", workspace: "." })).report, root);
  assert.equal((await run({ templateId: "user" })).report, folder);
  assert.equal((await run({ workspace: "~/member", backend: "remote" })).report, folder);
  for (const fields of [{ workspace: "missing" }, { cwd: folder }, { permission: "allow" }, { workspace: 3 }]) {
    assert.equal((await mcp.call("worker_send", { templateId: "routed", message: "stop", ...fields })).isError, true);
  }
});

test("worker_send rejects model settings on every address without creating tasks or advancing turns", async t => {
  const { root, mcp, call } = await localWorkers(t);
  await writeWorkerTemplates(root, { review: { backend: "local", model: "Opus 4.5", thinking: "high" } });
  const first = await call("worker_send", { templateId: "review", message: "first" });
  const { taskId } = first;
  const original = await call("worker_result", first);
  assert.equal(original.status, "completed");
  for (const target of [{ templateId: "review" }, { backend: "local" }, { templateId: "review", backend: "local" }, { taskId }]) {
    for (const [field, value] of Object.entries({ model: "Sonnet 4.5", thinking: "low", contextWindow: 8192 })) {
      const rejected = await mcp.call("worker_send", { ...target, [field]: value, message: "never admitted" });
      assert.equal(rejected.isError, true);
      assert.ok(rejected.text.includes(field));
    }
  }
  const { tasks } = await call("worker_list");
  assert.deepEqual(tasks.map(item => [item.taskId, item.turn]), [[taskId, 1]]);
  assert.deepEqual(await call("worker_result", first), original);
  const next = await call("worker_send", { taskId, message: "continue" });
  assert.equal(next.turn, 2);
  assert.deepEqual((await call("worker_result", next)).selection, original.selection);
});

test("queued inputs and later follow-ups use one task configuration despite template and workspace changes", async t => {
  const { root, call } = await localWorkers(t);
  const path = join(root, ".pbot/config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.acp.local.env.TEST_WINDOWS = "1";
  config.workers = { defaultBackend: "local", defaultModel: "Sonnet 4.5", defaultThinking: "low", defaultContextWindow: 8192 };
  await writeFile(path, JSON.stringify(config));
  await writeWorkerTemplates(root, { review: { model: "Opus 4.5", thinking: "high", contextWindow: 32768 } });
  const first = await call("worker_send", { templateId: "review", message: "REQUEST_PERMISSION" });
  const { taskId } = first;
  const ask = await call("worker_result", first);
  assert.equal(ask.status, "needs_reply");
  const send = () => call("worker_send", { taskId, message: "REPORT_SETTINGS" });
  const queued = [await send(), await send()];
  assert.equal((await call("worker_result", queued[1])).status, "blocked");
  await writeWorkerTemplates(root, { review: { name: "Local defaults" } });
  config.workers.defaultThinking = "medium";
  await writeFile(path, JSON.stringify(config));
  const changed = await call("worker_send", { templateId: "review", message: "REPORT_SETTINGS" });
  assert.notEqual(changed.taskId, taskId);
  assert.deepEqual((await call("worker_result", changed)).selection,
    { model: "acme-sonnet-4-5", thinking: "medium", contextWindow: 8192 });
  await call("worker_reply", replyTo(ask, { action: "select", optionId: "reject" }));
  const initial = await call("worker_result", first);
  assert.deepEqual(initial.selection, { model: "acme-opus-4-5", thinking: "high", contextWindow: 32768 });
  for (const receipt of [...queued, await send()].reverse()) {
    const result = await call("worker_result", receipt);
    assert.deepEqual(result.selection, initial.selection);
    assert.deepEqual(JSON.parse(result.report), ["acme-opus-4-5", "high", "32768", receipt.turn]);
    const input = JSON.parse(await readFile(join(root, ".pbot/worker/runtime", taskId, "turns", receipt.turn + ".json"), "utf8"));
    assert.equal(input.options, undefined);
  }
  assert.deepEqual(await call("worker_result", first), initial);
});

test("cancellation and history rebuilding preserve the template settings and paginated reports", async t => {
  const { root, call } = await localWorkers(t);
  const path = join(root, ".pbot/config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.acp.plain.env = { TEST_WINDOWS: "1" };
  await writeFile(path, JSON.stringify(config));
  await writeWorkerTemplates(root, { long: { backend: "plain", model: "Opus 4.5", thinking: "high", contextWindow: 32768 } });
  const first = await call("worker_send", { templateId: "long", message: "LONG_REPORT" });
  const { taskId } = first;
  const page = await call("worker_result", first);
  assert.deepEqual(page.selection, { model: "acme-opus-4-5", thinking: "high", contextWindow: 32768 });
  const pending = await call("worker_send", { taskId, message: "REQUEST_PERMISSION" });
  assert.equal((await call("worker_result", pending)).status, "needs_reply");
  const [active] = (await call("worker_list", { taskId })).tasks;
  assert.deepEqual(active.selection, page.selection);
  assert.deepEqual((await call("worker_cancel", { taskId })).cancelRequested, [2]);
  assert.equal((await call("worker_result", pending)).status, "cancelled");
  await writeWorkerTemplates(root, {});
  const next = await call("worker_send", { taskId, message: "continue" });
  const resumed = await call("worker_result", next);
  assert.equal(resumed.context, "rebuilt");
  assert.deepEqual(resumed.selection, page.selection);
  const tail = await call("worker_result", page.next);
  assert.equal(tail.turn, 1);
  assert.deepEqual(tail.selection, page.selection);
  assert.ok(tail.report.endsWith(":LONG_END"));
});

test("native resume restores the pinned task settings when the peer reopens with different values", async t => {
  const { root, call } = await localWorkers(t);
  const path = join(root, ".pbot/config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  const settings = join(root, "session-settings.json");
  Object.assign(config.acp.local.env, { TEST_WINDOWS: "1", TEST_SETTINGS_FILE: settings });
  await writeFile(path, JSON.stringify(config));
  const first = await call("worker_send", { backend: "local", message: "REPORT_SETTINGS" });
  const { taskId } = first;
  const initial = await call("worker_result", first);
  assert.deepEqual(JSON.parse(initial.report), ["acme-sonnet-4-5", "medium", "auto", 1]);
  const saved = join(root, ".pbot/worker/runtime", taskId, "worker.json");
  const { pid } = JSON.parse(await readFile(saved, "utf8"));
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }), { timeout: 6000 });
  await writeFile(settings, JSON.stringify(["acme-opus-4-5", "xhigh", "32768"]));
  const next = await call("worker_send", { taskId, message: "REPORT_SETTINGS" });
  const restored = await call("worker_result", next);
  assert.equal(restored.context, "resumed");
  assert.deepEqual(restored.selection, initial.selection);
  assert.deepEqual(JSON.parse(restored.report), ["acme-sonnet-4-5", "medium", "auto", 1]);
  assert.deepEqual(await call("worker_result", first), initial);
});

test("ACP options advertise window choices, fail unsupported or unconfirmed settings and identify inherited conflicts", async t => {
  const { root, call } = await localWorkers(t);
  const path = join(root, ".pbot/config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  const windows = { ...config.acp.local, env: { TEST_WINDOWS: "1" } };
  config.acp.windows = windows;
  config.acp.ignored = { ...windows, env: { TEST_WINDOWS: "1", TEST_IGNORE_SETTING: "context_window" } };
  await writeFile(path, JSON.stringify(config));
  const probe = model => call("worker_list", { kind: "models", backend: "windows", ...(model ? { model } : {}) });
  assert.deepEqual((await probe()).contextWindows, [8192, 16384]);
  assert.deepEqual((await probe("Opus 4.5")).contextWindows, [8192, 16384, 32768]);
  assert.equal((await call("worker_list", { kind: "models", backend: "local" })).contextWindows, undefined);
  await writeWorkerTemplates(root, {
    reviewer: { backend: "windows", contextWindow: 16384 }, invalid: { backend: "windows", model: "not-in-catalog" },
  });
  const run = async args => call("worker_result", await call("worker_send", { message: "REPORT_SETTINGS", ...args }));
  const conflict = await run({ templateId: "reviewer", backend: "local" });
  assert.equal(conflict.status, "failed");
  assert.match(conflict.error, /reviewer.*contextWindow.*16384/);
  const rejected = await run({ templateId: "reviewer", backend: "ignored" });
  assert.equal(rejected.status, "failed");
  assert.match(rejected.error, /contextWindow.*16384/);
  assert.equal(rejected.report, "");
  config.workers = { defaultBackend: "windows", defaultContextWindow: 32768 };
  await writeFile(path, JSON.stringify(config));
  const mismatch = await run({ templateId: "general" });
  assert.equal(mismatch.status, "failed");
  assert.match(mismatch.error, /工作区.*contextWindow.*32768/);
  const valid = await run({ templateId: "reviewer" });
  assert.equal(valid.selection.contextWindow, 16384);
  const next = await run({ templateId: "invalid" });
  assert.equal(next.status, "failed");
  assert.match(next.error, /model.*not-in-catalog/);
  assert.deepEqual((await run({ taskId: valid.taskId })).selection, valid.selection);
});

test("repeated template sends start independent tasks, both continue after idle release", async t => {
  const { root, mcp, call } = await localWorkers(t);
  const cwd = join(root, "members/reviewer");
  await mkdir(cwd, { recursive: true });
  const create = { backend: "local", workspace: "members/reviewer", model: "Opus 4.5", thinking: "HIGH" };
  await writeWorkerTemplates(root, { review: { description: "Review", create } });
  const send = message => call("worker_send", { templateId: "review", message });
  const [first, second] = await Promise.all([send("REPORT_CWD"), send("LONG_REPORT")]);
  assert.notEqual(second.taskId, first.taskId);
  const runtime = join(root, ".pbot/worker/runtime");
  const overview = await call("worker_list");
  assert.equal(overview.templates[0].templateId, "review");
  assert.ok(overview.backends.some(item => item.backend === "local"));
  assert.equal(overview.tasks.length, 2);
  for (const receipt of [first, second]) {
    assert.deepEqual(receipt, { taskId: receipt.taskId, turn: 1 });
    const { taskId } = receipt;
    const { pid } = JSON.parse(await readFile(join(runtime, taskId, "worker.json"), "utf8"));
    await t.waitFor(() => assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" }), { timeout: 6000 });
    const [view] = (await call("worker_list", { taskId })).tasks;
    assert.equal(view.turn, 1);
    assert.equal(view.templateId, "review");
    assert.equal(view.status, "completed");
    assert.equal(view.workspace, cwd);
    assert.deepEqual(view.selection, { model: "acme-opus-4-5", thinking: "high" });
  }
  assert.deepEqual(await call("worker_result", first), { ...first, status: "completed", report: cwd, selection: { model: "acme-opus-4-5", thinking: "high" } });
  const page = await call("worker_result", second);
  assert.deepEqual(page.next, { ...second, offset: 16_000 });
  for (const { taskId } of [first, second]) {
    const next = await call("worker_send", { taskId, message: "continue" });
    assert.deepEqual(next, { taskId, turn: 2 });
    const result = await call("worker_result", next);
    assert.equal(result.context, "resumed");
    assert.ok(result.report.endsWith("continue"));
  }
  const tail = await call("worker_result", page.next);
  assert.ok(tail.report.endsWith(":LONG_END"));
  assert.equal(tail.next, undefined);
  await assert.rejects(access(join(cwd, ".pbot")), { code: "ENOENT" });
  await mcp.close();
  await assert.rejects(access(runtime), { code: "ENOENT" });
});

test("a backend without resume reconstructs only its own completed history after release", async t => {
  const { root, call } = await localWorkers(t);
  const first = await call("worker_send", { backend: "plain", message: "review material Q5" });
  const original = await call("worker_result", first);
  const other = await call("worker_send", { backend: "plain", message: "unrelated material P7" });
  assert.equal((await call("worker_result", other)).status, "completed");
  const { taskId } = first;
  const pending = await call("worker_send", { taskId, message: "REQUEST_PERMISSION unexecuted" });
  assert.equal((await call("worker_result", pending)).status, "needs_reply");
  assert.deepEqual(await call("worker_cancel", { taskId }), { taskId, cancelRequested: [2] });
  assert.equal((await call("worker_result", pending)).status, "cancelled");
  const receipt = await call("worker_send", { taskId, message: "check previous conclusion" });
  assert.deepEqual(receipt, { taskId, turn: 3 });
  const rebuilt = await call("worker_result", receipt);
  assert.equal(rebuilt.context, "rebuilt");
  assert.equal(rebuilt.status, "completed");
  assert.ok(rebuilt.report.includes("review material Q5"));
  assert.ok(rebuilt.report.includes(JSON.stringify(original.report)));
  assert.equal(rebuilt.report.includes("unrelated material P7"), false);
  assert.equal(rebuilt.report.includes("unexecuted"), false);
  assert.ok(rebuilt.report.endsWith("check previous conclusion"));
  assert.deepEqual(await call("worker_result", first), original);
  const turn = JSON.parse(await readFile(join(root, ".pbot/worker/runtime", taskId, "turns/3.json"), "utf8"));
  assert.equal(turn.message, "check previous conclusion");
});

test("cancelling a result wait keeps the original task and does not repeat it", async t => {
  const { child, mcp, call } = await localWorkers(t);
  const receipt = await call("worker_send", { backend: "local", message: "DELAY:600 single task" });
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: "waiting", method: "tools/call", params: { name: "worker_result", arguments: receipt },
  }) + "\n");
  const list = async () => (await call("worker_list", { kind: "tasks" })).tasks;
  assert.equal((await list()).length, 1);
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "waiting" },
  }) + "\n");
  const [{ taskId, turn }] = await list();
  assert.deepEqual({ taskId, turn }, receipt);
  const result = await call("worker_result", { taskId });
  assert.equal(result.status, "completed");
  assert.match(result.report, /^TURN=1 .*\nDELAY:600 single task$/);
  assert.equal((await list()).length, 1);
  assert.deepEqual(mcp.unexpectedReplies, []);
});

test("template interactions survive idle grace and can be replied to or cancelled", async t => {
  const { root, call } = await localWorkers(t);
  await writeWorkerTemplates(root, { review: { description: "Review", create: { backend: "local" } } });
  const run = () => call("worker_send", { templateId: "review", message: "REQUEST_PERMISSION" });
  const receipt = await run();
  const paused = await call("worker_result", receipt);
  assert.equal(paused.status, "needs_reply");
  await new Promise(resolve => setTimeout(resolve, 2400));
  const { tasks: [task] } = await call("worker_list", { taskId: receipt.taskId });
  assert.equal(task.status, "needs_reply");
  assert.equal(task.activeTurn, 1);
  const answered = await call("worker_reply", replyTo(paused, { action: "select", optionId: "reject" }));
  assert.deepEqual(answered, receipt);
  assert.ok((await call("worker_result", answered)).report.includes("PERM=selected:reject"));
  assert.deepEqual((await call("worker_cancel", { taskId: receipt.taskId })).cancelRequested, []);
  const stopped = await run();
  assert.equal((await call("worker_result", stopped)).status, "needs_reply");
  await call("worker_cancel", { taskId: stopped.taskId });
  const cancelled = await call("worker_result", stopped);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.pendingRequests, undefined);
});

test("only an exact missing native session authorizes rebuilding history", async t => {
  const { root, call } = await localWorkers(t);
  const file = join(root, ".pbot/config.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  for (const backend of ["missing", "other", "auth"]) {
    config.acp[backend] = { ...config.acp.local, env: { TEST_SUPPORTS_RESUME: "1", TEST_RESUME_ERROR: backend } };
  }
  await writeFile(file, JSON.stringify(config));
  await writeWorkerTemplates(root, { review: { model: "opus", thinking: "high" } });
  const entries = await Promise.all(["missing", "other", "auth"].map(async backend => {
    const receipt = await call("worker_send", { templateId: "review", backend, message: "material-" + backend });
    const result = await call("worker_result", receipt);
    assert.equal(result.status, "completed");
    const { pid } = JSON.parse(await readFile(join(root, ".pbot/worker/runtime", receipt.taskId, "worker.json"), "utf8"));
    return { backend, receipt, pid, result };
  }));
  for (const { backend, receipt, pid, result } of entries) {
    await t.waitFor(() => assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" }), { timeout: 6000 });
    const next = await call("worker_send", { taskId: receipt.taskId, message: "next" });
    const response = await call("worker_result", next);
    if (backend === "missing") {
      assert.equal(response.status, "completed", response.error);
      assert.equal(response.context, "rebuilt");
      assert.match(response.report, /^TURN=1 MODEL=acme-opus-4-5 THINKING=high/);
      assert.ok(response.report.includes("material-missing"));
    } else {
      assert.equal(response.status, "failed");
      assert.equal(response.context, undefined);
      assert.ok(response.error.includes("Resume error " + backend));
    }
    assert.deepEqual(await call("worker_result", receipt), result);
  }
});

test("an idle peer cannot attach its interactions to a subsequent turn", async t => {
  const { root, call } = await localWorkers(t);
  const first = await call("worker_send", { backend: "local", message: "IDLE_INTERACTIONS" });
  assert.equal((await call("worker_result", first)).status, "completed");
  await t.waitFor(async () => {
    assert.equal(JSON.parse(await readFile(join(root, "idle-permission.json"), "utf8")).outcome.outcome, "cancelled");
    assert.equal(JSON.parse(await readFile(join(root, "idle-form.json"), "utf8")).action, "cancel");
  }, { timeout: 5000 });
  const second = await call("worker_send", { taskId: first.taskId, message: "next" });
  const finished = await call("worker_result", second);
  assert.equal(finished.status, "completed");
  assert.equal(finished.pendingRequests, undefined);
});

test("a second mount cannot infer interruption before the launcher commits its PID", async t => {
  const { root } = await localWorkers(t);
  const directory = join(root, "control");
  const runtime = new McpWorkerRuntime(directory, "launching");
  const launch = `
    import { writeSync } from "node:fs";
    import { AgentFiles } from ${JSON.stringify(new URL("../../dist/storage/agent-files.js", import.meta.url).href)};
    import { AcpWorkerHost } from ${JSON.stringify(new URL("../../dist/integrations/acp/agents.js", import.meta.url).href)};
    import { packageVersion } from ${JSON.stringify(new URL("../../dist/common/version.js", import.meta.url).href)};
    const [root, directory] = process.argv.slice(1);
    const files = new AgentFiles(directory);
    const host = new AcpWorkerHost(directory, { local: { command: process.execPath, args: [root + "/acp.mjs"] } });
    const descriptor = { agentId: "launch-test", release: packageVersion, workspace: root, parentSessionId: "launching", options: {} };
    files.control(() => {
      files.create(descriptor, { generation: "launch", sequence: 0, stop: false, startedAt: Date.now() }, host.prepare("local", {}, root));
      files.enqueue(descriptor.agentId, "DELAY:400 inspect", "steer");
      writeSync(1, "allocated");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      host.launch(descriptor, files.directory(descriptor.agentId), "launch");
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", launch, root, directory], {
    env: { HOME: root, PATH: process.env.PATH }, stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const closed = once(child, "close");
    await once(child.stdout, "data");
    const read = options => runtime.callTool("worker_result", { taskId: "launch-test", ...options }, undefined, root);
    const early = await read({ waitMs: 0 });
    assert.ok(["queued", "running", "completed"].includes(early.status), JSON.stringify(early));
    assert.equal((await closed)[0], 0);
    const result = await read({});
    assert.equal(result.turn, 1);
    assert.equal(result.status, "completed");
  } finally { await runtime.close(); }
});

test("startup failure cannot discard a concurrent follow-up that already has a receipt", async t => {
  const { root, call } = await localWorkers(t);
  await writeWorkerTemplates(root, { invalid: { backend: "local", model: "missing-model" } });
  const first = await call("worker_send", { templateId: "invalid", message: "first" });
  const additions = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    call("worker_send", { taskId: first.taskId, message: "concurrent " + i })));
  const all = [first, ...additions];
  assert.deepEqual(all.map(r => r.turn).sort((a, b) => a - b), Array.from({ length: 13 }, (_, i) => i + 1));
  for (const ref of all) {
    const result = await call("worker_result", ref);
    assert.equal(result.status, "failed");
    assert.equal(result.turn, ref.turn);
    assert.match(result.error, /missing-model/);
  }
});

test("a failed turn stays readable, blank submissions and ambiguous addresses create no work", async t => {
  const { root, mcp, call } = await localWorkers(t);
  for (const args of [
    { backend: "local", message: "" }, { backend: "local", message: " \n\t" }, { message: "no target" },
    { templateId: "a", taskId: "b", message: "extra" }, { templateId: "a", backend: "local", message: "extra" },
    { backend: "local", taskId: "b", message: "extra" }, { backend: "local", cwd: "relative", message: "extra" },
    { backend: "local", waitMs: 0, message: "extra" },
  ]) assert.equal((await mcp.call("worker_send", args)).isError, true);
  assert.deepEqual(await call("worker_list", { kind: "tasks" }), { kind: "tasks", tasks: [] });
  await writeWorkerTemplates(root, { review: { backend: "local", model: "unavailable" } });
  const receipt = await call("worker_send", { templateId: "review", message: "no execution" });
  const failure = await call("worker_result", receipt);
  assert.equal(failure.status, "failed");
  assert.match(failure.error, /unavailable/);
  assert.equal(failure.report, "");
  assert.equal((await call("worker_list", { taskId: receipt.taskId })).tasks[0].turn, 1);
  assert.deepEqual(await call("worker_result", { ...receipt, waitMs: 0 }), failure);
  const next = await call("worker_send", { taskId: receipt.taskId, message: "same model" });
  assert.equal(next.turn, 2);
  assert.equal((await call("worker_result", next)).status, "failed");
  await writeWorkerTemplates(root, { review: { backend: "local", model: "Opus 4.5" } });
  const retry = await call("worker_send", { templateId: "review", message: "use a supported model" });
  assert.notEqual(retry.taskId, receipt.taskId);
  const recovered = await call("worker_result", retry);
  assert.equal(recovered.status, "completed", recovered.error);
  assert.equal(recovered.selection.model, "acme-opus-4-5");
  assert.equal(recovered.turn, 1);
  const unchanged = await call("worker_send", { taskId: receipt.taskId, message: "original settings" });
  assert.equal((await call("worker_result", unchanged)).status, "failed");
  assert.deepEqual(await call("worker_result", receipt), failure);
});

test("task pagination separates unfinished work from idle or retired workers", async t => {
  const { root, mcp, call } = await localWorkers(t);
  const finished = await call("worker_send", { backend: "local", message: "finished" });
  await call("worker_result", finished);
  const active = [];
  for (let i = 0; i < 3; i++) {
    const receipt = await call("worker_send", { backend: "local", message: "REQUEST_PERMISSION" });
    assert.equal((await call("worker_result", receipt)).status, "needs_reply");
    active.push(receipt.taskId);
  }
  let page = await call("worker_list", { limit: 2, workspace: root, activeOnly: true });
  assert.equal(page.tasks.length, 2);
  assert.deepEqual(page.next, { kind: "tasks", limit: 2, workspace: root, activeOnly: true, offset: 2 });
  const ids = page.tasks.map(task => task.taskId);
  page = await call("worker_list", page.next);
  assert.equal(page.next, undefined);
  assert.deepEqual(ids.concat(page.tasks.map(task => task.taskId)), active.toReversed());
  assert.equal((await call("worker_list")).tasks.at(-1).taskId, finished.taskId);
  for (const args of [{ limit: 0 }, { offset: -1 }, { activeOnly: "yes" }, { taskId: active[0], limit: 2 }]) {
    assert.equal((await mcp.call("worker_list", args)).isError, true);
  }
});

test("task settings are fixed, new sends reread templates, both workspace gates are checked", async t => {
  const { root, mcp, call } = await localWorkers(t);
  const cwd = join(root, "target");
  await mkdir(join(cwd, ".pbot"), { recursive: true });
  const file = join(cwd, ".pbot/config.json");
  const targetConfig = { enabled: true, features: { prompts: false },
    acp: { specialist: { command: process.execPath, args: [join(root, "acp.mjs")], permission: "deny" } } };
  const create = { backend: "specialist", workspace: "target" };
  const entries = { review: { description: "Review", create }, broken: { description: "Invalid backend", backend: "" } };
  const catalog = await writeWorkerTemplates(root, entries);
  const task = { templateId: "review", message: "REQUEST_PERMISSION" };
  const reject = async (name, args) => assert.equal((await mcp.call(name, args)).isError, true);
  for (const config of ['{"enabled":false}', '{"enabled":true,"features":{"workers":false}}', "{invalid"]) {
    await writeFile(file, config);
    await reject("worker_send", task);
    await reject("worker_send", { backend: "local", workspace: cwd, message: task.message });
  }
  await writeFile(file, JSON.stringify(targetConfig));
  for (const extra of [
    { templateId: "missing" }, { templateId: "broken" }, { templateId: "" }, { backend: "local" },
    { taskId: "other" }, { waitMs: -1 },
  ]) await reject("worker_send", { ...task, ...extra });
  assert.deepEqual((await call("worker_list")).tasks, []);
  const sent = await call("worker_send", task);
  const result = await call("worker_result", sent);
  assert.ok(result.report.includes("PERM=selected:reject"));
  const [item] = (await call("worker_list", { taskId: sent.taskId })).tasks;
  assert.equal(item.backend, "specialist");
  assert.equal(item.workspace, cwd);
  await writeWorkerTemplates(root, { review: { description: "Changed", create: { backend: "local" } } });
  const changed = await call("worker_send", { ...task, message: "REPORT_CWD" });
  assert.equal((await call("worker_result", changed)).report, root);
  const continuation = { taskId: sent.taskId, message: "REPORT_CWD" };
  for (const field of [{ backend: "local" }, { templateId: "review" }, { cwd: root }, { workspace: root }]) {
    await reject("worker_send", { ...continuation, ...field });
  }
  const followup = await call("worker_send", continuation);
  assert.deepEqual(followup, { taskId: sent.taskId, turn: 2 });
  assert.equal((await call("worker_result", followup)).report, cwd);
  await writeFile(file, '{"enabled":false}');
  await reject("worker_list", { taskId: sent.taskId });
  await reject("worker_result", sent);
  await reject("worker_send", continuation);
  assert.deepEqual((await call("worker_list")).tasks.map(w => w.workspace), [root]);
  await writeFile(file, JSON.stringify(targetConfig));
  await writeFile(catalog, "{");
  assert.ok((await call("worker_list")).templateError);
  assert.equal((await call("worker_list", { kind: "tasks" })).tasks.length, 2);
  await reject("worker_send", task);
  assert.equal((await call("worker_result", await call("worker_send", continuation))).report, cwd);
  const direct = await call("worker_send", { backend: "local", message: "direct" });
  assert.equal((await call("worker_result", direct)).status, "completed");
  await writeWorkerTemplates(root, entries);
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true,"features":{"workers":false}}');
  await reject("worker_send", task);
  await reject("worker_send", continuation);
});

async function queuedWorker(t) {
  const { root, mcp, call, child } = await localWorkers(t);
  const first = await call("worker_send", { backend: "local", message: "first task" });
  const { taskId } = first;
  const firstResult = await call("worker_result", first);
  const directory = join(root, ".pbot/worker/runtime", taskId);
  const record = async name => JSON.parse(await readFile(join(directory, name), "utf8"));
  const workerProcess = async () => {
    const { pid, generation } = await record("worker.json");
    assert.ok(Number.isInteger(pid) && pid > 1);
    const ps = field => execFileSync("ps", ["-ww", "-p", String(pid), "-o", field + "="], { encoding: "utf8" }).trim();
    assert.equal(Number(ps("ppid")), child.pid);
    assert.equal(Number(ps("pgid")), pid);
    assert.ok(ps("args").endsWith(`acp-worker.js --pbot-acp-agent ${taskId} --generation ${generation} --directory ${directory}`));
    return { pid, ps };
  };
  // Hold this fixture's worker at a known point while its MCP controller remains live.
  const pause = async (state, work) => {
    await t.waitFor(async () => assert.equal((await record("state.json")).state, state));
    const { pid, ps } = await workerProcess();
    process.kill(pid, "SIGSTOP");
    try {
      await t.waitFor(() => assert.match(ps("stat"), /^T/));
      await work();
    } finally { process.kill(pid, "SIGCONT"); }
  };
  return { root, mcp, call, taskId, first, firstResult, directory, record, pause, workerProcess };
}

test("an orphaned ACP peer cannot accept follow-ups after its worker leader exits", async t => {
  const { root, call, taskId, workerProcess, record } = await queuedWorker(t);
  const active = await call("worker_send", { taskId, message: "DELAY:3000 MARK_DELAY" });
  const marker = join(root, "delay.started");
  await t.waitFor(() => access(marker), { timeout: 5000 });
  const { pid } = await workerProcess();
  process.kill(pid, "SIGKILL");
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }));
  process.kill(-pid, 0); // The real ACP child still has an outstanding timer.
  assert.equal((await call("worker_result", { ...active, waitMs: 0 })).status, "interrupted");
  const next = await call("worker_send", { taskId, message: "only new work" });
  assert.notEqual((await record("worker.json")).pid, pid);
  const result = await call("worker_result", next);
  assert.equal(result.status, "completed");
  assert.equal(result.turn, 3);
  assert.match(result.report, /only new work$/);
  assert.equal((await call("worker_result", active)).status, "interrupted");
});

test("unexpected exit retains all receipts and skips every interrupted turn on resumption", async t => {
  const { mcp, call, taskId, first, firstResult, workerProcess } = await queuedWorker(t);
  const send = message => call("worker_send", { taskId, message });
  const active = await send("REQUEST_PERMISSION");
  assert.equal((await call("worker_result", active)).status, "needs_reply");
  const pending = [await send("queued one"), await send("queued two")];
  const { pid } = await workerProcess();
  process.kill(-pid, "SIGKILL");
  await t.waitFor(async () => {
    const [task] = (await call("worker_list", { taskId })).tasks;
    assert.equal(task.status, "interrupted");
    assert.equal(task.turn, 4);
  });
  const check = async () => {
    for (const ref of [active, ...pending]) {
      const result = await call("worker_result", ref);
      assert.equal(result.taskId, taskId);
      assert.equal(result.turn, ref.turn);
      assert.equal(result.status, "interrupted");
      assert.equal(result.pendingRequests, undefined);
      assert.equal(result.report, "");
    }
    assert.deepEqual(await call("worker_result", first), firstResult);
    assert.equal((await mcp.call("worker_result", { taskId, turn: 100 })).isError, true);
  };
  await check();
  const resumed = await call("worker_result", await send("only new input"));
  assert.equal(resumed.turn, 5);
  assert.equal(resumed.context, "resumed");
  assert.match(resumed.report, /^TURN=1 .*\nonly new input$/);
  await check();
});

test("a queued turn cannot inherit the previous report or process state", async t => {
  const { mcp, call, taskId, first, firstResult, record, pause } = await queuedWorker(t);
  assert.equal(firstResult.status, "completed");
  assert.ok(firstResult.report.includes("first task"));
  let second;
  await pause("idle", async () => {
    second = await call("worker_send", { taskId, message: "second task" });
    assert.deepEqual(second, { taskId, turn: 2 });
    for (const waitMs of [0, 10]) {
      assert.deepEqual(await call("worker_result", { ...second, waitMs }), { ...second, status: "queued" });
      assert.deepEqual(await call("worker_result", { taskId, waitMs }), { ...second, status: "queued" });
    }
    assert.equal((await mcp.call("worker_result", { ...second, offset: 1 })).isError, true);
    const single = await call("worker_list", { taskId });
    const list = await call("worker_list");
    for (const view of [single.tasks[0], list.tasks[0]]) {
      assert.equal(view.status, "queued");
      assert.equal(view.turn, 2);
      assert.equal(view.activeTurn, undefined);
      assert.equal(view.report, undefined);
    }
    assert.deepEqual(single.tasks[0].queuedTurns, [2]);
    assert.equal((await record("state.json")).activity, "completed");
  });
  const finished = await call("worker_result", second);
  assert.equal(finished.status, "completed");
  assert.ok(finished.report.includes("second task"));
  assert.equal(finished.report.includes("first task"), false);
  assert.deepEqual(await call("worker_result", first), firstResult);
});

test("a default read pins the latest turn once, including when a newer turn finishes first from the caller's perspective", async t => {
  const { call, taskId } = await queuedWorker(t);
  const second = await call("worker_send", { taskId, message: "DELAY:600 selected turn" });
  const pinned = call("worker_result", { taskId });
  const before = await call("worker_result", { taskId, waitMs: 150 });
  assert.equal(before.turn, second.turn);
  assert.equal(before.status, "running");
  assert.equal(before.report, undefined);
  const third = await call("worker_send", { taskId, message: "later turn" });
  const [earlier, later] = await Promise.all([pinned, call("worker_result", { taskId })]);
  assert.equal(earlier.turn, second.turn);
  assert.equal(later.turn, third.turn);
  assert.match(earlier.report, /selected turn$/);
  assert.match(later.report, /later turn$/);
});

test("a blocked read identifies the actual interaction and rejects stale or misaddressed replies", async t => {
  const { mcp, call, taskId, first, firstResult } = await queuedWorker(t);
  const second = await call("worker_send", { taskId, message: "REQUEST_PERMISSION" });
  const approval = await call("worker_result", second);
  assert.equal(approval.status, "needs_reply");
  assert.equal(approval.pendingRequests[0].taskId, taskId);
  assert.equal(approval.pendingRequests[0].turn, 2);
  const earlier = await call("worker_result", first);
  assert.deepEqual(earlier, firstResult);
  assert.equal(earlier.pendingRequests, undefined);
  const third = await call("worker_send", { taskId, message: "third turn" });
  for (const waitMs of [undefined, 0, 600000]) {
    const blocked = await call("worker_result", { ...third, waitMs });
    assert.deepEqual(blocked, { ...third, status: "blocked", pendingRequests: approval.pendingRequests });
  }
  const [view] = (await call("worker_list", { taskId })).tasks;
  assert.equal(view.activeTurn, 2);
  assert.equal(view.turn, 3);
  assert.deepEqual(view.queuedTurns, [3]);
  const other = await call("worker_send", { backend: "local", message: "REQUEST_PERMISSION" });
  const anotherApproval = await call("worker_result", other);
  const answer = replyTo(approval, { action: "select", optionId: "reject" });
  for (const ref of [first, third, other, { turn: undefined }, { requestId: anotherApproval.pendingRequests[0].requestId }]) {
    assert.equal((await mcp.call("worker_reply", { ...answer, ...ref })).isError, true);
  }
  assert.deepEqual(await call("worker_reply", answer), second);
  assert.equal((await mcp.call("worker_reply", answer)).isError, true);
  const latest = await call("worker_result", { taskId });
  assert.equal(latest.turn, 3);
  assert.match(latest.report, /^TURN=3 .*\nthird turn$/);
  assert.deepEqual(await call("worker_result", first), earlier);
  assert.match((await call("worker_result", second)).report, /PERM=selected:reject/);
  assert.equal((await call("worker_result", other)).status, "needs_reply");
  for (const args of [
    { taskId: "../invalid" }, { taskId: other.taskId, turn: 2 }, { taskId, turn: 2, cycleId: "other" },
    { taskId, waitMs: -1 }, { taskId, waitMs: 600001 }, { taskId, offset: 5 },
    ...[0, -1, null, "1", 1.5, Number.MAX_SAFE_INTEGER + 1].map(turn => ({ taskId, turn })),
  ]) assert.equal((await mcp.call("worker_result", args)).isError, true, JSON.stringify(args));
});

test("a waiting reader sees an interaction raised after the follow-up queued", async t => {
  const { call, taskId, pause } = await queuedWorker(t);
  let waiting, queued;
  await pause("idle", async () => {
    waiting = await call("worker_send", { taskId, message: "REQUEST_PERMISSION" });
    queued = await call("worker_send", { taskId, message: "continue after input" });
    assert.equal((await call("worker_result", { ...queued, waitMs: 0 })).status, "queued");
  });
  const blocked = await call("worker_result", queued);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.pendingRequests[0].turn, waiting.turn);
  const response = await call("worker_reply", replyTo(blocked, { action: "select", optionId: "reject" }));
  assert.deepEqual(response, waiting);
  assert.ok((await call("worker_result", response)).report.includes("PERM=selected:reject"));
  assert.match((await call("worker_result", queued)).report, /^TURN=3 .*\ncontinue after input$/);
});

test("worker_cancel retires pending interactions and cancels only the current task's unfinished turns", async t => {
  const { mcp, call, taskId, pause, first, firstResult } = await queuedWorker(t);
  const live = await call("worker_send", { taskId, message: "REQUEST_PERMISSION" });
  const waiting = await call("worker_result", live);
  const queued = await call("worker_send", { taskId, message: "queued task" });
  await pause("busy", async () => {
    assert.deepEqual(await call("worker_cancel", { taskId }), { taskId, cancelRequested: [2, 3] });
    const next = await call("worker_result", { ...queued, waitMs: 0 });
    assert.equal(next.pendingRequests, undefined);
    assert.equal((await call("worker_result", { ...live, waitMs: 0 })).pendingRequests, undefined);
    assert.equal((await mcp.call("worker_reply", replyTo(waiting, { action: "select", optionId: "reject" }))).isError, true);
  });
  const cancelled = await call("worker_result", queued);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.report, "");
  assert.equal((await call("worker_result", live)).status, "cancelled");
  assert.deepEqual(await call("worker_result", first), firstResult);
  assert.deepEqual(await call("worker_send", { taskId, message: "new question" }), { taskId, turn: 4 });
  assert.equal((await call("worker_result", { taskId })).turn, 4);
});

test("cancel preserves short and paginated reports across reactivation and never replays the queue", async t => {
  const { call, taskId, directory, record, pause } = await queuedWorker(t);
  const send = message => call("worker_send", { taskId, message });
  const long = await call("worker_result", await send("LONG_REPORT"));
  assert.deepEqual(long.next, { taskId, turn: 2, offset: 16000 });
  const previous = await call("worker_result", await send("previous completed task"));
  assert.ok(previous.report.includes("previous completed task"));
  const { generation } = await record("worker.json");
  let pending;
  await pause("idle", async () => {
    pending = await send("never picked up");
    assert.deepEqual(await call("worker_cancel", { taskId }), { taskId, cancelRequested: [4] });
  });
  const cancelled = await call("worker_result", pending);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.report, "");
  assert.equal(cancelled.pendingRequests, undefined);
  await t.waitFor(() => assert.rejects(access(join(directory, "inbox")), { code: "ENOENT" }));
  const tail = await call("worker_result", long.next);
  assert.equal(tail.status, "completed");
  assert.ok(tail.report.endsWith(":LONG_END"));
  const resumed = await call("worker_result", await send("new task"));
  assert.notEqual((await record("worker.json")).generation, generation);
  assert.equal(resumed.turn, 5);
  assert.match(resumed.report, /^TURN=1 .*\nnew task$/);
  assert.deepEqual((await call("worker_cancel", { taskId })).cancelRequested, []);
  for (const result of [cancelled, previous, long, resumed]) {
    assert.deepEqual(await call("worker_result", { taskId, turn: result.turn }), result);
  }
  assert.deepEqual(await call("worker_result", long.next), tail);
});

test("bundled MCP server exposes the five task tools with strict schemas, annotations, elicitation, permissions, pagination, and parallel calls", async t => {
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
    unavailable: { backend: "local-acp", model: "does-not-exist" },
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
    env: { PATH: process.env.PATH, HOME: join(root, "home"), PBOT_MCP_AGENT_DIR: controlDir, PBOT_WORKSPACE_ROOT: source },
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
    "worker_list", "worker_send", "worker_result", "worker_reply", "worker_cancel",
    "shared_tool_discover", "shared_tool_call", "workspace_search", "workspace_thread",
  ]);
  const schemas = {
    worker_list: [[], ["kind", "taskId", "backend", "model", "activeOnly", "limit", "offset", "workspace"], true, false],
    worker_send: [["message"], ["message", "templateId", "backend", "taskId", "workspace"], false, true],
    worker_result: [["taskId"], ["taskId", "turn", "waitMs", "offset"], true, false],
    worker_reply: [["taskId", "turn", "requestId", "action"], ["taskId", "turn", "requestId", "action", "optionId", "content"], false, true],
    worker_cancel: [["taskId"], ["taskId"], false, true],
    shared_tool_discover: [[], ["server", "query", "tool", "offset", "limit", "workspace"], true, false],
    shared_tool_call: [["server", "tool"], ["server", "tool", "arguments", "workspace"], false, true],
  };
  for (const [name, [required, fields, readOnly, destructive]] of Object.entries(schemas)) {
    assert.deepEqual(tools[name].inputSchema.required, required, name);
    assert.deepEqual(Object.keys(tools[name].inputSchema.properties), fields, name);
    assert.equal(tools[name].inputSchema.additionalProperties, false, name);
    assert.equal(tools[name].annotations.readOnlyHint, readOnly, name);
    assert.equal(tools[name].annotations.destructiveHint, destructive, name);
  }
  assert.ok(tools.worker_send.inputSchema.properties.backend.description.includes("local-deny"));
  assert.deepEqual(tools.worker_reply.inputSchema.properties.action.enum, ["select", "accept", "decline", "cancel"]);
  assert.deepEqual(tools.worker_list.inputSchema.properties.kind.enum, ["overview", "templates", "backends", "models", "tasks"]);
  assert.equal(tools.worker_list.annotations.openWorldHint, true);

  const call = clientCalls(mcp);
  const read = ({ taskId, turn }, options = {}, meta) => call("worker_result", { taskId, turn, ...options }, meta);
  const send = (taskId, message) => call("worker_send", { taskId, message });
  const runTurn = async (taskId, message) => read(await send(taskId, message));
  const invalid = async (name, args) => {
    const reply = await mcp.call(name, args);
    assert.equal(reply.isError, true, JSON.stringify({ name, args, reply }));
    return reply.text;
  };
  await invalid("worker_unknown", {});
  assert.ok((await invalid("worker_send", { workspace, backend: "local-acp" })).includes("message"));
  await invalid("worker_send", { workspace, message: "missing recipient" });
  await invalid("worker_list", { workspace, kind: "backends", taskId: "t1" });
  await invalid("worker_list", { workspace, kind: "overview", backend: "local-acp" });
  await invalid("worker_list", { workspace, kind: "models" });
  await mkdir(join(disabledWorkspace, ".pbot"));
  await writeFile(join(disabledWorkspace, ".pbot/config.json"), '{"enabled":false}');
  await invalid("worker_list", { workspace: disabledWorkspace });
  await rm(join(disabledWorkspace, ".pbot"), { recursive: true });
  const overview = await call("worker_list", { workspace });
  assert.equal(overview.kind, "overview");
  assert.equal(overview.templates.find(item => item.templateId === "review").description, sourceRole);
  assert.equal(overview.templates.some(item => item.description === targetRole), false);
  assert.deepEqual(overview.tasks, []);
  assert.deepEqual((await call("worker_list")).tasks, []);
  const missing = await invalid("worker_list", { taskId: "missing-worker" });
  assert.ok(missing.includes("missing-worker"));
  assert.ok(missing.includes("worker_list"));
  assert.ok(!missing.includes(controlDir));
  assert.ok(overview.backends.some(item => item.backend === "local-acp" && item.permission === "ask"));
  assert.equal(overview.backends.find(item => item.backend === "local-allow").permission, "allow");
  const backends = await call("worker_list", { workspace, kind: "backends" });
  assert.equal(backends.kind, "backends");
  const names = backends.backends.map(item => item.backend);
  for (const required of ["pi", "dsh", "claude", "antigravity", "codex", "qoder", "local-acp", "local-resume"]) assert.ok(names.includes(required));
  const models = await call("worker_list", { workspace, kind: "models", backend: "local-acp" });
  assert.equal(models.kind, "models");
  assert.equal(models.backend, "local-acp");
  assert.deepEqual(models.models.map(item => item.value), ["acme-sonnet-4-5", "acme-opus-4-5"]);
  assert.deepEqual(models.thinking.map(item => item.value), ["low", "medium", "high", "xhigh"]);
  assert.equal(models.currentModel, "acme-sonnet-4-5");
  assert.equal(models.currentThinking, "medium");
  assert.deepEqual((await call("worker_list")).tasks, []);
  const unavailable = await call("worker_send", { workspace, templateId: "unavailable", message: "setup" });
  const failed = await read(unavailable);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /acme-opus-4-5/);

  // Only the execution workspace provides local-acp. The coordinator owns the template.
  const discovered = await call("worker_list", { kind: "templates", workspace: source });
  const { portable, review, restricted } = Object.fromEntries(discovered.templates.map(t => [t.templateId, t]));
  assert.equal(portable.workspace, join(root, "home/project"));
  assert.deepEqual(review, {
    templateId: "review", name: "review", description: sourceRole, backend: "local-acp",
    model: "Opus 4.5", thinking: "HIGH", workspace,
  });
  const firstReceipt = await call("worker_send", { templateId: review.templateId, message: "Implement feature A" });
  const { taskId } = firstReceipt;
  const first = await read(firstReceipt);
  const [created] = (await call("worker_list", { taskId })).tasks;
  assert.equal(created.status, "completed");
  assert.equal(created.templateId, review.templateId);
  assert.equal(created.workspace, workspace);
  assert.deepEqual(created.selection, { model: "acme-opus-4-5", thinking: "high" });
  assert.equal(created.report, undefined);
  const control = JSON.parse(await readFile(join(controlDir, taskId, "worker.json"), "utf8"));
  assert.equal(control.workspace, workspace);
  assert.equal(JSON.stringify(control).includes(sourceRole), false);
  assert.equal(control.sequence, 1);
  templates.review.create.model = "acme-sonnet-4-5";
  await writeWorkerTemplates(source, templates);
  const refreshed = await call("worker_list", { workspace: source, kind: "templates" });
  assert.equal(refreshed.templates.find(t => t.templateId === "review").model, "acme-sonnet-4-5");

  for (const extra of [{ contextWindow: 0 }, { workspace }, { waitMs: 0 }, { templateId: "review" }, { backend: "local-acp" }]) {
    await invalid("worker_send", { taskId, message: "Hi", ...extra });
  }
  assert.deepEqual(firstReceipt, { taskId, turn: 1 });
  assert.deepEqual(Object.keys(first).sort(), ["report", "selection", "status", "taskId", "turn"]);
  assert.equal(first.status, "completed");
  assert.deepEqual(first.selection, created.selection);
  assert.ok(first.report.includes("TURN=1 MODEL=acme-opus-4-5 THINKING=high ENV=OK"));
  assert.ok(first.report.includes("CUSTOM_EXPERT_RULE"));
  assert.ok(first.report.includes("Implement feature A"));
  assert.equal(first.report.includes(sourceRole), false);
  assert.equal(first.report.includes(targetRole), false);
  const second = await runTurn(taskId, "Follow up task");
  assert.equal(second.status, "completed");
  assert.ok(second.report.includes("TURN=2"));
  assert.ok(second.report.includes("Follow up task"));
  assert.equal(second.report.includes("CUSTOM_EXPERT_RULE"), false);

  const approval = await runTurn(taskId, "REQUEST_PERMISSION");
  assert.equal(approval.status, "needs_reply");
  assert.equal(approval.pendingRequests.length, 1);
  assert.equal(approval.pendingRequests[0].kind, "permission");
  assert.ok(approval.pendingRequests[0].description.includes("Edit src/app.ts"));
  const approve = replyTo(approval, { action: "select", optionId: "allow-always" });
  for (const wrong of [
    { ...approve, optionId: undefined }, { ...approve, optionId: "allow_always" }, { ...approve, requestId: undefined },
    { ...approve, optionId: "reject", action: "accept" }, { ...approve, action: "decline" },
    { ...approve, content: { a: "1" } }, { ...approve, action: "cancel" }, replyTo(approval, { action: "accept" }),
    { ...approve, turn: first.turn }, { ...approve, requestId: "wrong" },
  ]) await invalid("worker_reply", wrong);

  const immediate = await send(taskId, "background after approval");
  const queued = await send(taskId, "queued after approval");
  assert.deepEqual(Object.keys(immediate).sort(), ["taskId", "turn"]);
  const blocked = await read(queued, { waitMs: 150 });
  assert.deepEqual(blocked, { ...queued, status: "blocked", pendingRequests: approval.pendingRequests });
  const [waiting] = (await call("worker_list", { taskId })).tasks;
  assert.equal(waiting.activeTurn, approval.turn);
  assert.deepEqual(waiting.queuedTurns, [immediate.turn, queued.turn]);
  const approved = await call("worker_reply", approve);
  assert.equal(approved.taskId, approval.taskId);
  assert.equal(approved.turn, approval.turn);
  assert.ok((await read(approved)).report.includes("PERM=selected:allow-always"));
  assert.ok((await read(queued)).report.includes("queued after approval"));
  assert.ok((await read(immediate)).report.includes("background after approval"));

  // A reader suspended across two completions must still receive its original result.
  const slowReader = read(await send(taskId, "DELAY:500 First observed turn"));
  const nextTurn = await send(taskId, "DELAY:150 Second observed turn");
  child.kill("SIGSTOP");
  try {
    await t.waitFor(async () => {
      const output = JSON.parse(await readFile(join(controlDir, taskId, "output.json"), "utf8"));
      assert.ok(output.text.includes("Second observed turn"));
    }, { timeout: 5000 });
  } finally { child.kill("SIGCONT"); }
  assert.ok((await slowReader).report.includes("First observed turn"));
  assert.ok((await read(nextTurn)).report.includes("Second observed turn"));

  const answer = async (task, response) => {
    const ack = await call("worker_reply", replyTo(task, response));
    assert.deepEqual(ack, { taskId: task.taskId, turn: task.turn });
    const value = await read(ack);
    assert.equal(value.status, "completed");
    return value.report;
  };
  const deny = await runTurn(taskId, "REQUEST_PERMISSION");
  assert.equal(deny.status, "needs_reply");
  assert.ok((await answer(deny, { action: "select", optionId: "reject" })).includes("PERM=selected:reject"));
  const cancel = await runTurn(taskId, "REQUEST_PERMISSION");
  assert.equal(cancel.status, "needs_reply");
  assert.ok((await answer(cancel, { action: "cancel" })).includes("PERM=cancelled"));

  const form = await runTurn(taskId, "REQUEST_FORM");
  assert.equal(form.status, "needs_reply");
  assert.equal(form.pendingRequests.length, 1);
  assert.equal(form.pendingRequests[0].kind, "form");
  assert.equal(form.pendingRequests[0].message, "请选择实现方案");
  assert.ok(form.pendingRequests[0].schema.properties.question_0);
  for (const fields of [
    { action: "select", optionId: "allow" }, { action: "accept", optionId: "allow" }, { action: "accept" },
    { action: "accept", content: {} }, { action: "decline", content: { question_0: "Plan A" } },
  ]) await invalid("worker_reply", replyTo(form, fields));
  const afterForm = await send(taskId, "queued after form");
  const formBlocked = await read(afterForm);
  assert.equal(formBlocked.status, "blocked");
  assert.deepEqual(formBlocked.pendingRequests, form.pendingRequests);
  const answered = await answer(form, { action: "accept", content: { question_0: "Plan B", question_0_custom: "Port 8080" } });
  assert.ok(answered.includes('ELICIT=accept:{"question_0":"Plan B","question_0_custom":"Port 8080"}'));
  assert.ok((await read(afterForm)).report.includes("queued after form"));
  const decline = await runTurn(taskId, "REQUEST_FORM");
  assert.ok((await answer(decline, { action: "decline" })).includes("ELICIT=decline"));

  const url = await runTurn(taskId, "REQUEST_URL");
  assert.equal(url.status, "needs_reply");
  assert.equal(url.pendingRequests[0].kind, "url");
  assert.equal(url.pendingRequests[0].url, "https://example.test/auth");
  await invalid("worker_reply", replyTo(url, { action: "accept", content: { ok: true } }));
  assert.ok((await answer(url, { action: "accept" })).includes("ELICIT_URL=accept"));
  await t.waitFor(async () => {
    const directory = join(controlDir, taskId);
    const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    assert.equal(state.state, "idle");
    assert.deepEqual((await readdir(directory)).sort(), ["output.json", "reports", "state.json", "turns", "worker.json"]);
  });

  const long = await runTurn(taskId, "LONG_REPORT");
  assert.equal(long.status, "completed");
  assert.equal(long.next.offset, 16_000);
  assert.ok(long.totalLength > 17_000);
  const page2 = await call("worker_result", long.next);
  assert.equal(page2.next, undefined);
  assert.ok((long.report + page2.report).includes(":LONG_END"));
  await runTurn(taskId, "Another short report");
  assert.deepEqual(await call("worker_result", long.next), page2);
  await invalid("worker_result", { ...long.next, offset: long.totalLength + 1 });

  const allow = await call("worker_send", { workspace, backend: "local-allow", message: "REQUEST_PERMISSION" });
  const autoAllow = await read(allow);
  const [allowTask] = (await call("worker_list", { taskId: allow.taskId })).tasks;
  assert.equal(allowTask.selection.model, "acme-sonnet-4-5");
  assert.equal(allowTask.selection.thinking, "medium");
  assert.equal(autoAllow.status, "completed");
  assert.ok(autoAllow.report.includes("PERM=selected:allow"));
  const denied = await call("worker_send", { templateId: restricted.templateId, message: "REQUEST_PERMISSION" });
  const autoDeny = await read(denied);
  assert.equal(autoDeny.status, "completed");
  assert.ok(autoDeny.report.includes("PERM=selected:reject"));

  const { tasks } = await call("worker_list", { workspace });
  assert.ok(tasks.some(item => item.taskId === taskId));
  const single = await call("worker_list", { workspace, taskId });
  assert.equal(single.tasks.length, 1);
  assert.equal(single.tasks[0].taskId, taskId);
  const latest = await call("worker_result", { taskId });
  assert.equal(latest.turn, single.tasks[0].turn);
  assert.equal(latest.status, "completed");
  assert.ok(latest.report.includes("Another short report"));

  const asyncReq = await call("worker_send", { workspace, backend: "local-acp", message: "DELAY:1500 Async work" });
  assert.equal(Object.hasOwn(asyncReq, "report"), false);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "observer", method: "tools/call",
    params: { name: "worker_result", arguments: asyncReq } }) + "\n");
  const shortWait = await read(asyncReq, { waitMs: 100 }, { progressToken: "tok-wait" });
  assert.ok(["running", "queued"].includes(shortWait.status));
  assert.equal(shortWait.report, undefined);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "observer" } }) + "\n");
  const finished = await read(asyncReq, {}, { progressToken: "tok-wait" });
  assert.equal(finished.status, "completed");
  assert.ok(finished.report.includes("Async work"));

  // All three default waits span the former 50-second deadline on one live stdio connection.
  const gate = await call("worker_send", { workspace, backend: "local-acp", message: "REQUEST_PERMISSION AFTER_REPLY:51500" });
  const paused = await read(gate);
  assert.equal(paused.status, "needs_reply");
  const background = await send(asyncReq.taskId, "DELAY:51500 Background");
  const [taskA, taskB] = await Promise.all([
    call("worker_send", { workspace, backend: "local-acp", message: "DELAY:51500 Parallel A" }, { progressToken: "startup" }),
    call("worker_reply", replyTo(paused, { action: "select", optionId: "allow" })),
  ]);
  const [parA, parB, report] = await Promise.all([
    read(taskA, {}, { progressToken: "task" }),
    read(taskB, {}, { progressToken: "approval" }),
    read(background, {}, { progressToken: "output" }),
  ]);
  for (const task of [parA, parB, report]) assert.equal(task.status, "completed");
  assert.ok(parA.report.includes("Parallel A"));
  assert.ok(parB.report.includes("PERM=selected:allow"));
  assert.ok(report.report.includes("Background"));
  assert.deepEqual(mcp.notifications, []);
  assert.deepEqual(mcp.unexpectedReplies, []);

  const resumable = await call("worker_send", { workspace, backend: "local-resume", message: "Before idle" });
  const beforeClose = await read(resumable);
  assert.equal(beforeClose.status, "completed");
  const { pid } = JSON.parse(await readFile(join(controlDir, resumable.taskId, "worker.json"), "utf8"));
  await t.waitFor(() => assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" }), { timeout: 5000 });
  const autoResumed = await runTurn(resumable.taskId, "After idle");
  assert.equal(autoResumed.status, "completed");
  assert.equal(autoResumed.context, "resumed");
  assert.ok(autoResumed.report.includes("After idle"));
  assert.equal(autoResumed.report.includes("CUSTOM_EXPERT_RULE"), false);
  assert.deepEqual(await read(resumable), beforeClose);

  // EOF releases an unbounded wait and its worker, but drains a bounded result call.
  const inFlight = await call("worker_send", { workspace, backend: "local-acp", message: "DELAY:60000" });
  await t.waitFor(async () => assert.equal((await read(inFlight, { waitMs: 0 })).status, "running"));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "on-disconnect", method: "tools/call",
    params: { name: "worker_result", arguments: inFlight } }) + "\n");
  const running = await read(inFlight, { waitMs: 100 });
  assert.ok(["running", "queued"].includes(running.status));
  const bounded = read(inFlight, { waitMs: 150 });
  await mcp.close();
  assert.equal((await bounded).status, "running");
  assert.equal(child.exitCode, 0);
  await assert.rejects(access(controlDir), { code: "ENOENT" });
  assert.equal(await readFile(sourceFile, "utf8"), JSON.stringify(templates));

  // Host metadata does not silently select a model probe or launch backend.
  const hostedChild = spawn(process.execPath, [join(pluginDir, "lib/extension/mcp.js")], {
    cwd: pluginDir,
    env: { PATH: process.env.PATH, HOME: join(root, "second-home"), PBOT_WORKSPACE_ROOT: source, PBOT_HOST: "local-acp" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const hosted = new McpClient(hostedChild, workerTimeouts);
  t.after(() => hosted.close());
  await hosted.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
  const relocated = await hosted.call("worker_list", { kind: "templates" });
  assert.equal(relocated.data.templates[0].workspace, join(root, "second-home/project"));
  const nextWorker = await hosted.call("worker_send", { templateId: "review", message: "REQUEST_PERMISSION" });
  assert.equal(nextWorker.isError, false, nextWorker.text);
  assert.equal((await hosted.call("worker_result", nextWorker.data)).data.status, "needs_reply");
  await access(join(workspace, ".pbot/worker/runtime", nextWorker.data.taskId, "worker.json"));
  await assert.rejects(access(join(source, ".pbot/worker/runtime")), { code: "ENOENT" });
  const foreignRoot = { taskId: nextWorker.data.taskId };
  const located = await hosted.call("worker_list", foreignRoot);
  assert.equal(located.isError, false, located.text);
  assert.equal(located.data.tasks[0].workspace, workspace);
  assert.equal(located.data.tasks[0].selection.model, "acme-sonnet-4-5");
  assert.equal((await hosted.call("worker_list", { ...foreignRoot, workspace: source })).isError, true);
  assert.deepEqual((await hosted.call("worker_list")).data.tasks.map(item => item.taskId), [nextWorker.data.taskId]);
  const plain = await hosted.call("worker_send", { workspace: disabledWorkspace, backend: "local-deny", message: "REPORT_CWD" });
  assert.equal(plain.isError, false, plain.text);
  const plainId = plain.data.taskId;
  const record = JSON.parse(await readFile(join(source, ".pbot/worker/runtime", plainId, "worker.json"), "utf8"));
  assert.equal(record.workspace, disabledWorkspace);
  assert.equal(record.acp.permission, "allow");
  const plainWorkers = await hosted.call("worker_list", { taskId: plainId });
  assert.equal(plainWorkers.data.tasks[0].taskId, plainId);
  assert.equal(plainWorkers.data.tasks[0].workspace, disabledWorkspace);
  assert.deepEqual((await hosted.call("worker_list", { workspace: source })).data.tasks, []);
  assert.deepEqual((await hosted.call("worker_list", { workspace: disabledWorkspace })).data.tasks.map(item => item.taskId), [plainId]);
  assert.equal((await hosted.call("worker_result", plain.data)).data.report, disabledWorkspace);
  await assert.rejects(access(join(disabledWorkspace, ".pbot")), { code: "ENOENT" });
  await mkdir(join(disabledWorkspace, ".pbot"));
  await writeFile(join(disabledWorkspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { workers: false } }));
  const disabledInput = await hosted.call("worker_send", { taskId: plainId, message: "REPORT_CWD" });
  assert.equal(disabledInput.isError, true);
  assert.ok(disabledInput.text.includes(disabledWorkspace));
  const sourceConfig = join(source, ".pbot/config.json");
  const sourceSettings = await readFile(sourceConfig);
  await writeFile(sourceConfig, '{"enabled":false}');
  assert.deepEqual((await hosted.request("tools/list")).result.tools, []);
  assert.equal((await hosted.call("worker_cancel", { taskId: plainId })).isError, true);
  await writeFile(sourceConfig, sourceSettings);
  assert.equal((await hosted.call("worker_cancel", { taskId: plainId })).isError, false);
  await writeFile(join(disabledWorkspace, ".pbot/config.json"), '{"enabled":false}');
  await t.waitFor(() => assert.throws(() => process.kill(-record.pid, 0), { code: "ESRCH" }), { timeout: 5000 });
  const blockedResume = await hosted.call("worker_send", { taskId: plainId, message: "REPORT_CWD" });
  assert.equal(blockedResume.isError, true);
  assert.ok(blockedResume.text.includes(disabledWorkspace));
  assert.ok(!blockedResume.text.includes(".pbot"));
  await writeFile(join(disabledWorkspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { workers: false } }));
  const disabledResume = await hosted.call("worker_send", { taskId: plainId, message: "REPORT_CWD" });
  assert.equal(disabledResume.isError, true);
  assert.equal(disabledResume.text, disabledInput.text);
  assert.notEqual(disabledResume.text, blockedResume.text);
  await writeFile(sourceFile, "{");
  const broken = await hosted.call("worker_list", { kind: "templates", workspace: source });
  assert.equal(broken.isError, true);
  assert.ok(broken.text.length > 0);
  assert.ok(!broken.text.includes(sourceFile));
  const defaultModels = await hosted.call("worker_list", { workspace, kind: "models" });
  assert.equal(defaultModels.isError, true);
  const explicit = await hosted.call("worker_list", { workspace, kind: "models", backend: "local-acp" });
  assert.equal(explicit.data.backend, "local-acp");
  const createWithoutBackend = await hosted.call("worker_send", { workspace, message: "missing" });
  assert.equal(createWithoutBackend.isError, true);

  const owned = { taskId: nextWorker.data.taskId };
  const saved = join(workspace, ".pbot/worker/runtime", owned.taskId, "worker.json");
  const workspaceConfig = join(workspace, ".pbot/config.json");
  const workspaceSettings = await readFile(workspaceConfig);
  await writeFile(workspaceConfig, JSON.stringify({ enabled: true, features: { workers: false } }));
  assert.equal((await hosted.call("worker_send", { ...owned, message: "REPORT_CWD" })).isError, true);
  assert.equal((await hosted.call("worker_cancel", owned)).isError, true);
  await writeFile(workspaceConfig, workspaceSettings);
  const otherSession = new McpWorkerRuntime(undefined, "another-session");
  try {
    await assert.rejects(otherSession.callTool("worker_cancel", owned, undefined, workspace), /当前会话/);
    assert.equal(JSON.parse(await readFile(saved, "utf8")).stop, false);
  } finally {
    await otherSession.close();
  }
  const closed = await hosted.call("worker_cancel", owned);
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
  const call = runtime.callTool("worker_list", { workspace: root }, undefined, root);
  await runtime.close();
  await assert.rejects(call, /关闭/);
});
