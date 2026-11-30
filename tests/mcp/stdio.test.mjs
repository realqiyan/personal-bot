import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("stdio releases the runtime and its process signal handlers after EOF and input failure", () => {
  const entry = new URL("../../dist/extension/mcp/workers.js", import.meta.url);
  const program = `
    import assert from "node:assert/strict";
    import { McpWorkerRuntime, serveMcpStdio } from ${JSON.stringify(entry.href)};
    const signals = ["SIGINT", "SIGTERM"];
    const handlers = () => signals.map(signal => process.listeners(signal));
    const before = handlers();
    const runtime = new McpWorkerRuntime();
    const serving = serveMcpStdio(runtime);
    if (process.argv[1] === "interrupted") {
      const reason = new Error("stdio input interrupted");
      process.stdin.destroy(reason);
      await assert.rejects(serving, error => error === reason);
    } else {
      await serving;
    }
    assert.deepEqual(handlers(), before);
    await assert.rejects(runtime.callTool("worker_discover", {}), /服务已关闭/);
  `;
  for (const mode of ["eof", "interrupted"]) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", program, mode],
      { input: "", encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, 0, child.stderr || String(child.error));
  }
});

for (const operation of ["stdio bridge", "http bridge", "ACP model probe"]) {
  test("input failure closes a pending " + operation + " without waiting for the downstream timeout", { timeout: 8_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-input-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const started = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const endpoint = createServer(async (req, res) => {
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const rpc = JSON.parse(body);
        if (rpc.method === "initialize") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { capabilities: { tools: {} } } }));
          return;
        }
        if (rpc.id === undefined) { res.writeHead(202).end(); return; }
      }
      res.once("close", disconnected.resolve);
      started.resolve();
    });
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
    const url = `http://127.0.0.1:${endpoint.address().port}/`;
    // The real stdio downstream waits on local I/O during startup. HTTP waits inside tools/call.
    const preload = "data:text/javascript," + encodeURIComponent("await fetch(" + JSON.stringify(url) + ")");
    await mkdir(join(root, ".pbot"));
    let params;
    if (operation === "ACP model probe") {
      const acp = { local: { command: process.execPath, args: ["--import", preload, resolve("bin/pbot-pi-acp.mjs")] } };
      await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, acp }));
      params = { name: "worker_discover", arguments: { target: "models", backend: "local" } };
    } else {
      const server = operation === "stdio bridge"
        ? { command: process.execPath, args: ["--import", preload, resolve("lib/extension/mcp.js")] }
        : { url };
      await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
      await writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({ mcpServers: { local: { ...server, timeout: 60 } } }));
      params = { name: "workspace_mcp_call", arguments: { server: "local", tool: "wait" } };
    }

    const entry = new URL("../../dist/extension/mcp/stdio.js", import.meta.url);
    const program = `
      import assert from "node:assert/strict";
      import { serveMcpStdio } from ${JSON.stringify(entry.href)};
      const reason = new Error("input interrupted");
      process.once("message", () => process.stdin.destroy(reason));
      await assert.rejects(serveMcpStdio(), error => error === reason);
      process.disconnect();
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
      cwd: root, env: { PATH: process.env.PATH, PBOT_WORKSPACE_ROOT: root }, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
    const closed = once(child, "close");
    let output = "", error = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { error += chunk; });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) + "\n");
    await started.promise;
    child.send("interrupt");
    await disconnected.promise;
    assert.deepEqual(await closed, [0, null], error);
    assert.equal(output, "");
  });
}
