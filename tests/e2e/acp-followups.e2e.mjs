import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { getAcpHarness } from "../../dist/integrations/acp/registry.js";
import { McpClient } from "../helpers/mcp-client.mjs";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";

// Opt in separately from the single-turn checks. Both hosts execute real model requests.
for (const backend of ["pi", "codex"]) {
  test(`real ACP E2E: ${backend} follows up through stdio after idle release`, { timeout: 480_000 }, async t => {
    const output = resolve(process.env.PBOT_ACP_E2E_OUTPUT_DIR ?? tmpdir());
    await mkdir(output, { recursive: true, mode: 0o700 });
    const root = await realpath(await mkdtemp(join(output, `pbot-${backend}-followup-`)));
    const workspace = join(root, "working");
    await mkdir(workspace);
    const command = process.env["PBOT_ACP_E2E_" + backend.toUpperCase() + "_COMMAND"];
    const launch = command ? { command, args: getAcpHarness(backend).defaultCommand.args } : {};
    const config = { enabled: true, acp: { [backend]: { ...launch, permission: "allow" } } };
    await writeWorkerTemplates(root, { check: { name: "Verification", create: { workspace: "./unused" } } });
    await writeFile(join(root, ".pbot/config.json"), JSON.stringify(config), { mode: 0o600 });

    const child = spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
      cwd: root, env: { ...process.env, PBOT_HOST: backend, PBOT_WORKSPACE_ROOT: root },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const mcp = new McpClient(child, { requestTimeout: 210_000, closeTimeout: 12_000 });
    t.after(() => mcp.close());
    const call = async (name, args) => {
      const result = await mcp.call(name, args);
      assert.equal(result.isError, false, result.text);
      return result.data;
    };
    await mcp.request("initialize", { clientInfo: { name: "pbot-acceptance", version: "1" }, capabilities: {} });
    const models = await call("worker_list", { kind: "models", backend: "@host", workspace: "working" });
    assert.equal(models.backend, backend);
    const token = randomUUID().slice(0, 12);
    const first = await call("worker_send", {
      templateId: "check", backend: "@host", workspace: "./working",
      message: `Remember the verification code ${token} for my next message. Do not use tools or write files. Reply briefly.`,
    });
    const { taskId } = first;
    assert.equal(first.turn, 1);
    const initial = await call("worker_result", first);
    assert.equal(initial.status, "completed", initial.error);
    assert.ok(initial.report.trim());
    assert.equal(initial.selection.model, models.selection.model);
    const control = join(root, ".pbot/worker/runtime", taskId, "worker.json");
    const record = async () => JSON.parse(await readFile(control, "utf8"));
    const previous = await record();
    assert.equal(previous.workspace, workspace);
    assert.equal(previous.acp.backend, backend);
    await t.waitFor(() => assert.throws(() => process.kill(previous.pid, 0), { code: "ESRCH" }), { timeout: 15_000 });

    // The second prompt does not contain the code. Only the task's history can supply it.
    const follow = await call("worker_send", {
      taskId,
      message: "Write the verification code from my previous message to proof.txt in the current directory. The file must contain only that code. Use the file tool or shell. Do not read any other files. Reply briefly when done.",
    });
    assert.deepEqual(follow, { taskId, turn: 2 });
    const second = await call("worker_result", follow);
    assert.equal(second.status, "completed", second.error);
    assert.ok(["resumed", "rebuilt"].includes(second.context));
    assert.deepEqual(second.selection, initial.selection);
    assert.notEqual((await record()).generation, previous.generation);
    assert.equal((await readFile(join(workspace, "proof.txt"), "utf8")).trim(), token);
    assert.deepEqual(await call("worker_result", first), initial);
    const [listed] = (await call("worker_list", { taskId })).tasks;
    assert.equal(listed.workspace, workspace);
    assert.equal(listed.turn, 2);
    assert.deepEqual(listed.selection, second.selection);
    const result = { backend, taskId, workspace, context: second.context, first: initial.selection, second: second.selection };
    await writeFile(join(root, "result.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
    t.diagnostic(JSON.stringify(result));
  });
}
