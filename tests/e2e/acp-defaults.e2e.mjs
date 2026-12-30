import test from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { McpWorkerRuntime } from "../../dist/extension/mcp/workers.js";
import { getAcpHarness } from "../../dist/integrations/acp/registry.js";
import { AgentFiles } from "../../dist/storage/agent-files.js";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";
import { claudeRequests } from "../helpers/claude-session.mjs";

// This file runs only through test:e2e:acp, which uses real native host configuration and model calls.
const outputRoot = process.env.PBOT_ACP_E2E_OUTPUT_DIR ? resolve(process.env.PBOT_ACP_E2E_OUTPUT_DIR)
  : await mkdtemp(join(tmpdir(), "pbot-acp-default-e2e-"));
await mkdir(outputRoot, { recursive: true, mode: 0o700 });
console.log(JSON.stringify({ event: "acp-e2e-artifacts", directory: outputRoot }));

const cases = [
  { backend: "pi" },
  { backend: "dsh" },
  { backend: "codex" },
  { backend: "qoder" },
  { backend: "claude" },
  { backend: "claude", thinking: "low" },
  { backend: "claude", model: "sonnet", thinking: "low" },
];
for (const { backend, model, thinking } of cases) test(`real ACP E2E: ${backend} ${[model && `model=${model}`, thinking && `thinking=${thinking}`].filter(Boolean).join(" ") || "uses its default model and thinking level"}`, { timeout: 240000 }, async t => {
  const tag = [backend, model, thinking].filter(Boolean).join("-");
  const root = await realpath(await mkdtemp(join(outputRoot, tag + "-"))), control = join(root, "control");
  const command = process.env["PBOT_ACP_E2E_" + backend.toUpperCase() + "_COMMAND"];
  const acp = {
    [backend]: {
      ...(command ? { command, args: getAcpHarness(backend).defaultCommand.args } : {}),
      permission: "allow",
    },
  };
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, acp }), { mode: 0o600 });
  if (thinking) {
    await mkdir(join(root, ".claude"));
    await writeFile(join(root, ".claude/settings.local.json"), JSON.stringify({ effortLevel: "high", env: { CLAUDE_CODE_EFFORT_LEVEL: "max" } }), { mode: 0o600 });
  }
  const runtime = new McpWorkerRuntime(control, randomUUID());
  const files = new AgentFiles(control);
  t.after(() => runtime.close());
  const input = { nonce: randomUUID(), values: Array.from({ length: 5 }, () => randomInt(1, 100)) };
  await writeFile(join(root, "input.json"), JSON.stringify(input), { mode: 0o600 });
  const expected = { nonce: input.nonce, total: input.values.reduce((sum, value) => sum + value, 0) };
  const call = (tool, args = {}) => runtime.callTool(tool, args, undefined, root);
  if (model || thinking) {
    await writeWorkerTemplates(root, { configured: { create: { backend, ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) } } });
  }
  const { taskId, turn } = await call("worker_send", {
    ...(model || thinking ? { templateId: "configured" } : { backend }),
    message: 'Read input.json in the current directory. Sum its values and write output.json as a JSON object with the original nonce and the computed total. Work only in this directory. Reply briefly after the file is written.',
  });
  await writeFile(join(root, "context.json"), JSON.stringify({ backend, model, thinking, root, control, taskId }, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ event: "acp-e2e-started", backend, ...(model ? { model } : {}), ...(thinking ? { thinking } : {}), workspace: root, taskId }));
  let task, progress = "";
  while (!t.signal.aborted) {
    task = await call("worker_result", { taskId, turn, waitMs: 0 });
    const marker = JSON.stringify({ status: task.status, activity: task.activity });
    if (marker !== progress) { progress = marker; console.log(JSON.stringify({ event: "acp-e2e-progress", backend, ...JSON.parse(marker) })); }
    if (task.status !== "queued" && task.status !== "running") break;
    await delay(250, undefined, { signal: t.signal });
  }
  t.signal.throwIfAborted();
  assert.equal(task.status, "completed", task.error);
  const [current] = (await call("worker_list", { taskId })).tasks;
  assert.equal(current.backend, backend);
  assert.equal(current.workspace, root);
  assert.deepEqual(task.selection, current.selection);
  assert.equal(typeof current.selection?.model, "string");
  if (current.selection.thinking === undefined) {
    // Some custom Codex models are usable but have no advertised reasoning-effort selector.
    assert.equal(thinking, undefined);
    const probe = await call("worker_list", { kind: "models", backend, model: current.selection.model });
    assert.equal(probe.selection.model, current.selection.model);
    assert.deepEqual(probe.thinking, []);
    assert.equal(probe.currentThinking, undefined);
  } else {
    assert.equal(typeof current.selection.thinking, "string");
    if (thinking) assert.equal(current.selection.thinking, thinking);
  }
  const storedOptions = files.worker(taskId).options ?? {};
  assert.equal(Object.hasOwn(storedOptions, "provider"), false);
  if (model) {
    assert.equal(storedOptions.model, model);
    assert.equal(current.selection.model, model);
  } else assert.equal(Object.hasOwn(storedOptions, "model"), false);
  if (thinking) assert.equal(storedOptions.thinking, thinking);
  else assert.equal(Object.hasOwn(storedOptions, "thinking"), false);
  assert.deepEqual(JSON.parse(await readFile(join(root, "output.json"), "utf8")), expected);
  let nativeRequests;
  if (backend === "claude") {
    nativeRequests = await claudeRequests(files.reference(taskId).sessionId, root);
    assert.ok(nativeRequests.length);
    for (const request of nativeRequests) {
      assert.equal(request.model, current.selection.resolvedModel);
      assert.equal(request.thinking, current.selection.thinking);
      if (thinking) assert.equal(request.thinking, thinking);
    }
    await writeFile(join(root, "native-requests.json"), JSON.stringify(nativeRequests, null, 2), { mode: 0o600 });
  }
  let report = task.report;
  while (task.next) {
    task = await call("worker_result", task.next);
    report += task.report;
  }
  assert.ok(report.trim());
  await writeFile(join(root, "report.txt"), report, { mode: 0o600 });
  const result = {
    backend, selection: current.selection, taskId,
    ...(model ? { requestedModel: model } : {}), ...(thinking ? { requestedThinking: thinking } : {}),
    ...(nativeRequests ? { nativeRequests } : {}),
    state: task.status, workspace: root, result: expected, reportLength: report.length,
  };
  const stoppingAt = Date.now();
  await runtime.close();
  const stopMs = Date.now() - stoppingAt;
  await writeFile(join(root, "result.json"), JSON.stringify({ ...result, stopMs }, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ event: "acp-e2e-passed", ...result, stopMs }));
});
