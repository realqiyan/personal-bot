import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { host } from "../helpers/pi-host.mjs";
import { WorkspaceInstance } from "../../dist/extension/hosts/pi/lifecycle.js";
import { McpWorkerRuntime } from "../../dist/extension/mcp/workers.js";

async function fixture(t) {
  const { root } = await host(t);
  const workers = new McpWorkerRuntime(join(root, "worker-state"), "test-session");
  const instance = new WorkspaceInstance(
    root,
    "test-session",
    workers,
  );
  t.after(() => instance.close());
  return { root, instance };
}

test("workspace close invalidates access without changing user documents", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "AGENTS.md"), "User instructions");
  const signal = f.instance.signal();
  await f.instance.close();
  assert.equal(signal.aborted, true);
  assert.throws(() => f.instance.check());
  assert.equal(await readFile(join(f.root, "AGENTS.md"), "utf8"), "User instructions");
  assert.deepEqual(JSON.parse(await readFile(join(f.root, ".pbot/config.json"), "utf8")), {
    enabled: true,
    features: { prompts: true, skills: true, mcp: true, messages: true },
  });
});
