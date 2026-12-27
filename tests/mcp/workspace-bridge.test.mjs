import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { McpClient } from "../helpers/mcp-client.mjs";
import { WorkspaceMcpBridge } from "../../dist/extension/mcp/bridge.js";
import { mcpInstructions, mcpWorkerOnlyInstructions } from "../../dist/extension/mcp/workers.js";

const exec = promisify(execFile);
const builtBundle = resolve("lib/antigravity-plugin");
const cliEntry = resolve("bin/pbot.mjs");

// Minimal real stdio MCP server with pagination, env/cwd echo, and error reporting.
const stdioMcpScript = `#!/usr/bin/env node
let buffer = "";
process.stdin.setEncoding("utf8");
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
const tag = process.argv[2] || "v1";
let pingCall;
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === undefined && pingCall !== undefined) {
      if (msg.id === pingCall && msg.result) {
        send({ jsonrpc: "2.0", id: "second-ping", method: "ping" });
      } else if (msg.id === "second-ping" && msg.result) {
        send({ jsonrpc: "2.0", id: pingCall, result: { content: [{ type: "text", text: JSON.stringify(msg.result) }] } });
        pingCall = undefined;
      }
    } else if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "local-stdio", version: "1.0.0" }, instructions: process.env.DOWNSTREAM_USAGE },
      });
    } else if (msg.method === "tools/list") {
      if (!msg.params?.cursor) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [{ name: "echo_env", description: "Echo env and cwd", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }],
            nextCursor: "page-2",
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [{ name: "fail_tool", description: "Return isError", inputSchema: { type: "object" } }],
          },
        });
      }
    } else if (msg.method === "tools/call") {
      if (msg.params.name === "ping_client") {
        pingCall = msg.id;
        send({ jsonrpc: "2.0", id: pingCall, method: "ping" });
      } else if (msg.params.name === "fail_tool") {
        send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "EXPECTED_DOWNSTREAM_ERROR" }] } });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                tag,
                msg: msg.params.arguments?.msg ?? "",
                secret: process.env.DOWNSTREAM_SECRET ?? "",
                siblingTokenPresent: Object.hasOwn(process.env, "TEST_HTTP_TOKEN"),
                cwd: process.cwd(),
              }),
            }],
          },
        });
      }
    }
  }
});
`;

// Real ACP v1 server echoing session/new mcpServers and received prompts.
const acpEchoMcpScript = `#!/usr/bin/env node
let buffer = "";
let receivedMcpServers = [];
let receivedSystemPrompt = "";
const supportsHttp = process.env.TEST_ACP_HTTP_MCP === "1";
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
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            mcpCapabilities: { http: supportsHttp, sse: false },
            sessionCapabilities: { close: {}, systemPrompt: { append: true } },
          },
        },
      });
    } else if (msg.method === "session/new") {
      receivedMcpServers = msg.params?.mcpServers ?? [];
      receivedSystemPrompt = (msg.params?.systemPrompt?.content ?? []).map(c => c.text ?? "").join("\\n");
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-mcp-1", configOptions: [] } });
    } else if (msg.method === "session/prompt") {
      const promptText = (msg.params?.prompt ?? []).map(c => c.text ?? "").join("\\n");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-1",
            content: {
              type: "text",
              text: JSON.stringify({ mcpServers: receivedMcpServers, systemPrompt: receivedSystemPrompt, prompt: promptText }),
            },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`;

async function startHttpMcpServer(t, beforeInitialize, beforeCall) {
  const instructions = "LOCAL_HTTP_USAGE";
  let deleted = false;
  let initialized = 0;
  let activeSession;
  let pingReply;
  const expiredRequests = [];
  const server = createServer((req, res) => {
    if (req.method === "DELETE") {
      deleted = true;
      res.writeHead(204);
      res.end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", async () => {
      const msg = JSON.parse(body);
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const auth = req.headers.authorization || "";
      const session = req.headers["mcp-session-id"] || "";
      if (msg.method === "initialize") {
        await beforeInitialize?.();
        activeSession = "http-sess-" + (42 + initialized++);
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": activeSession });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "local-http", version: "1.0.0" }, instructions },
        }));
        return;
      }
      if (session !== activeSession) {
        expiredRequests.push(msg.method);
        res.writeHead(404);
        res.end("Session not found");
        return;
      }
      if (msg.method === undefined && pingReply && msg.id === pingReply.id) {
        res.writeHead(202).end();
        const { stream, id } = pingReply;
        pingReply = undefined;
        // Leave the stream open after the response. Completing this call only requires the matching event.
        stream.write('data: ' + JSON.stringify({ jsonrpc: "2.0", id, result: {
          content: [{ type: "text", text: JSON.stringify(msg.result) }],
        } }) + '\r\n\r\n');
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              { name: "http_json", description: "JSON response", inputSchema: { type: "object" } },
              { name: "http_sse", description: "SSE response", inputSchema: { type: "object" } },
            ],
          },
        }));
        return;
      }
      if (msg.method === "tools/call") {
        await beforeCall?.(msg.params.name, res);
        const payload = {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ auth, session, tool: msg.params.name, args: msg.params.arguments }) }],
          },
        };
        if (msg.params.name === "ping_stream") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          pingReply = { stream: res, id: msg.id };
          res.write("data: " + JSON.stringify({ jsonrpc: "2.0", method: "ping", id: msg.id }) + "\n\n");
        } else if (msg.params.name === "http_sse") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(payload));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise(resolveClose => server.close(() => resolveClose())));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/mcp`, instructions, isDeleted: () => deleted,
    expireSession() { activeSession = undefined; }, initialized: () => initialized, expiredRequests,
  };
}

test("shared_tool_call handles a downstream request and reads its own SSE response before EOF", async t => {
  const root = await mkdtemp(join(tmpdir(), "pbot-bridge-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const http = await startHttpMcpServer(t);
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
  await writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({ mcpServers: { http: { url: http.url, timeout: 2 } } }));
  const client = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH, PBOT_WORKSPACE_ROOT: root }, stdio: ["pipe", "pipe", "pipe"],
  }));
  try {
    const reply = await client.call("shared_tool_call", { server: "http", tool: "ping_stream" });
    assert.equal(reply.isError, false, reply.text);
    assert.deepEqual(reply.data.content, [{ type: "text", text: "{}" }]);
  } finally { await client.close(); }
});

test("the HTTP bridge opens a new session after a 404 and leaves replay to the caller", async t => {
  const root = await mkdtemp(join(tmpdir(), "pbot-bridge-expired-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const toolsCalled = [];
  const http = await startHttpMcpServer(t, undefined, name => toolsCalled.push(name));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({ mcpServers: { http: { url: http.url } } }));
  const bridge = new WorkspaceMcpBridge();
  try {
    assert.equal((await bridge.discover(root, { server: "http" })).tools.length, 2);
    http.expireSession();
    await assert.rejects(bridge.call(root, "http", "http_json"), /HTTP 404/);
    const [listing, reply] = await Promise.all([bridge.discover(root, { server: "http" }), bridge.call(root, "http", "http_sse")]);
    assert.equal(listing.tools.length, 2);
    assert.equal(JSON.parse(reply.content[0].text).session, "http-sess-43");
    assert.deepEqual(http.expiredRequests, ["tools/call"]);
    assert.deepEqual(toolsCalled, ["http_sse"]);
    assert.equal(http.initialized(), 2);
  } finally { await bridge.close(); }
});

test("the stdio bridge answers downstream pings with independent numeric and string request IDs", async t => {
  const root = await mkdtemp(join(tmpdir(), "pbot-bridge-ping-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "server.cjs");
  await writeFile(script, stdioMcpScript);
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({
    mcpServers: { stdio: { command: process.execPath, args: [script], timeout: 2 } },
  }));
  const bridge = new WorkspaceMcpBridge();
  try {
    const reply = await bridge.call(root, "stdio", "ping_client");
    assert.deepEqual(reply.content, [{ type: "text", text: "{}" }]);
  } finally { await bridge.close(); }
});

test("workspace MCP bridge serves stdio and Streamable HTTP servers, hot-reloads, passes to ACP workers, and supports worker-only mode", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-mcp-bridge-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const httpServer = await startHttpMcpServer(t);
  const pluginDir = join(root, "plugin");
  const workspace = join(root, "workspace");
  const subdir = join(workspace, "sub");
  const workerOnlyWorkspace = join(root, "worker-only");
  const controlDir = join(root, "subagents");
  const stdioBin = join(root, "local-stdio-mcp.mjs");
  const acpBin = join(root, "local-acp-mcp.mjs");
  await Promise.all([
    cp(builtBundle, pluginDir, { recursive: true }),
    mkdir(join(workspace, ".pbot"), { recursive: true }),
    mkdir(subdir, { recursive: true }),
    mkdir(join(workspace, ".agents/skills/cross-skill"), { recursive: true }),
    mkdir(join(workerOnlyWorkspace, ".pbot"), { recursive: true }),
    mkdir(join(workerOnlyWorkspace, ".agents/skills/hidden-skill"), { recursive: true }),
    writeFile(stdioBin, stdioMcpScript, { mode: 0o755 }),
    writeFile(acpBin, acpEchoMcpScript, { mode: 0o755 }),
  ]);
  await writeFile(join(workspace, ".agents/skills/cross-skill/SKILL.md"), "---\nname: cross-skill\ndescription: Shared workflow across all harnesses\n---\nBody\n");
  await writeFile(join(workerOnlyWorkspace, ".agents/skills/hidden-skill/SKILL.md"), "---\nname: hidden-skill\ndescription: Should not be injected\n---\nBody\n");
  const rootInstructions = "ACP_WORKSPACE_ROOT_INSTRUCTIONS";
  await writeFile(join(workspace, "AGENTS.md"), rootInstructions);
  await writeFile(join(workerOnlyWorkspace, "AGENTS.md"), rootInstructions);
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    acp: {
      "echo-http": { command: process.execPath, args: [acpBin], env: { TEST_ACP_HTTP_MCP: "1" } },
      codex: { command: process.execPath, args: [acpBin], env: { TEST_ACP_HTTP_MCP: "0" } },
    },
  }));
  await writeFile(join(workspace, ".pbot/mcp.json"), JSON.stringify({
    mcpServers: {
      "local-stdio": {
        command: process.execPath,
        args: [stdioBin, "v1"],
        env: { DOWNSTREAM_SECRET: "${TEST_STDIO_SECRET}", DOWNSTREAM_USAGE: "LOCAL_STDIO_USAGE" },
        cwd: "sub",
        description: "Local stdio test server",
      },
      "local-http": {
        url: httpServer.url,
        headers: { Authorization: "Bearer ${TEST_HTTP_TOKEN}" },
        description: "Local HTTP test server",
      },
      disabled: {
        command: process.execPath,
        args: [stdioBin],
        enabled: false,
      },
    },
  }));
  await writeFile(join(workerOnlyWorkspace, ".pbot/config.json"), JSON.stringify({
    enabled: true,
    features: { prompts: false, skills: false, mcp: false, messages: false, search: false },
    acp: {
      "echo-http": { command: process.execPath, args: [acpBin], env: { TEST_ACP_HTTP_MCP: "1" } },
    },
  }));
  await writeFile(join(workerOnlyWorkspace, ".pbot/mcp.json"), JSON.stringify({
    mcpServers: {
      "local-stdio": { command: process.execPath, args: [stdioBin, "disabled-feature"] },
    },
  }));

  const child = spawn(process.execPath, [join(pluginDir, "lib/extension/mcp.js")], {
    cwd: pluginDir,
    env: {
      PATH: process.env.PATH,
      HOME: join(root, "home"),
      PBOT_MCP_AGENT_DIR: controlDir,
      PBOT_MCP_STANDALONE: "1",
      TEST_STDIO_SECRET: "stdio-secret-123",
      TEST_HTTP_TOKEN: "http-token-456",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const mcp = new McpClient(child);
  t.after(() => mcp.close());
  await mcp.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });

  // 1. Discover servers without connecting.
  const listedServers = await mcp.call("shared_tool_discover", { workspace });
  assert.equal(listedServers.isError, false, listedServers.text);
  assert.deepEqual(listedServers.data.servers.map(item => item.name), ["local-stdio", "local-http", "disabled"]);
  assert.equal(listedServers.data.servers.find(item => item.name === "local-stdio").transport, "stdio");
  assert.equal(listedServers.data.servers.find(item => item.name === "local-http").transport, "http");
  assert.equal(listedServers.data.servers.find(item => item.name === "disabled").enabled, false);
  assert.deepEqual(Object.keys(listedServers.data.servers[0]).sort(), ["description", "enabled", "name", "transport"]);
  assert.equal(listedServers.text.includes(httpServer.url), false);
  assert.equal(httpServer.initialized(), 0);

  // 2. Filter and page tool summaries across downstream pages. Only a named tool returns its schema.
  const stdioTools = await mcp.call("shared_tool_discover", { workspace, server: "local-stdio" });
  assert.equal(stdioTools.isError, false, stdioTools.text);
  assert.deepEqual(stdioTools.data.tools.map(item => item.name), ["echo_env", "fail_tool"]);
  assert.equal(stdioTools.data.instructions, "LOCAL_STDIO_USAGE");
  assert.ok(stdioTools.data.tools.every(tool => !Object.hasOwn(tool, "inputSchema")));
  const discover = args => mcp.call("shared_tool_discover", { workspace, server: "local-stdio", ...args });
  const first = (await discover({ limit: 1 })).data;
  assert.deepEqual(first.tools, [stdioTools.data.tools[0]]);
  assert.equal(first.nextOffset, 1);
  const second = (await discover({ offset: first.nextOffset, limit: 1 })).data;
  assert.deepEqual(second.tools, [stdioTools.data.tools[1]]);
  assert.equal(second.nextOffset, undefined);
  for (const query of ["FAIL_", "ISERROR"]) {
    assert.deepEqual((await discover({ query, limit: 1 })).data.tools, second.tools);
  }
  assert.deepEqual((await discover({ query: "missing" })).data.tools, []);
  assert.deepEqual((await discover({ tool: "fail_tool" })).data.tool.inputSchema, { type: "object" });
  assert.deepEqual((await discover({ tool: "echo_env" })).data.tool.inputSchema.properties.msg, { type: "string" });
  for (const args of [{ tool: "missing" }, { tool: "echo_env", query: "echo" }, { query: "  " }, { offset: -1 }, { limit: 0 }, { limit: 51 }]) {
    assert.equal((await discover(args)).isError, true);
  }
  assert.equal((await mcp.call("shared_tool_discover", { workspace, tool: "echo_env" })).isError, true);

  // 3. Call stdio tool with env expansion and relative cwd.
  const stdioResult = await mcp.call("shared_tool_call", {
    workspace,
    server: "local-stdio",
    tool: "echo_env",
    arguments: { msg: "hello-stdio" },
  });
  assert.equal(stdioResult.isError, false, stdioResult.text);
  assert.equal(stdioResult.data.isError, false);
  const stdioEcho = JSON.parse(stdioResult.data.content[0].text);
  assert.deepEqual(stdioEcho, { tag: "v1", msg: "hello-stdio", secret: "stdio-secret-123", siblingTokenPresent: false, cwd: subdir });

  const stdioFail = await mcp.call("shared_tool_call", { workspace, server: "local-stdio", tool: "fail_tool" });
  assert.equal(stdioFail.isError, true);
  const failure = JSON.parse(stdioFail.text);
  assert.equal(failure.isError, true);
  assert.equal(failure.content[0].text, "EXPECTED_DOWNSTREAM_ERROR");

  // 4. Discover & call Streamable HTTP server (both JSON and SSE + session ID + expanded headers).
  const httpTools = await mcp.call("shared_tool_discover", { workspace, server: "local-http" });
  assert.equal(httpTools.isError, false, httpTools.text);
  assert.deepEqual(httpTools.data.tools.map(item => item.name), ["http_json", "http_sse"]);
  assert.equal(httpTools.data.instructions, httpServer.instructions);

  const httpJson = await mcp.call("shared_tool_call", { workspace, server: "local-http", tool: "http_json", arguments: { n: 1 } });
  assert.equal(httpJson.isError, false, httpJson.text);
  assert.deepEqual(JSON.parse(httpJson.data.content[0].text), {
    auth: "Bearer http-token-456",
    session: "http-sess-42",
    tool: "http_json",
    args: { n: 1 },
  });

  const httpSse = await mcp.call("shared_tool_call", { workspace, server: "local-http", tool: "http_sse", arguments: { n: 2 } });
  assert.equal(httpSse.isError, false, httpSse.text);
  assert.deepEqual(JSON.parse(httpSse.data.content[0].text), {
    auth: "Bearer http-token-456",
    session: "http-sess-42",
    tool: "http_sse",
    args: { n: 2 },
  });

  // 5. Hot-reload when .pbot/mcp.json changes without restarting the MCP server.
  await writeFile(join(workspace, ".pbot/mcp.json"), JSON.stringify({
    mcpServers: {
      "local-stdio": {
        command: process.execPath,
        args: [stdioBin, "v2"],
        env: { DOWNSTREAM_SECRET: "${TEST_STDIO_SECRET}" },
        cwd: "sub",
      },
      "local-http": {
        url: httpServer.url,
        headers: { Authorization: "Bearer ${TEST_HTTP_TOKEN}" },
      },
    },
  }));
  const reloaded = await mcp.call("shared_tool_call", { workspace, server: "local-stdio", tool: "echo_env", arguments: { msg: "after-edit" } });
  assert.equal(reloaded.isError, false, reloaded.text);
  assert.equal(JSON.parse(reloaded.data.content[0].text).tag, "v2");
  const updatedTools = await mcp.call("shared_tool_discover", { workspace, server: "local-stdio" });
  assert.equal(Object.hasOwn(updatedTools.data, "instructions"), false);

  // 6. The same single stdio entry supports both kinds of downstream on any ACP peer.
  const workerWithHttp = await mcp.call("worker_create", { workspace, backend: "echo-http" });
  assert.equal(workerWithHttp.isError, false, workerWithHttp.text);
  const replyHttp = await mcp.call("worker_send", { workerId: workerWithHttp.data.workerId, message: "inspect" });
  assert.equal(replyHttp.isError, false, replyHttp.text);
  const parsedHttp = JSON.parse(replyHttp.data.report);
  assert.deepEqual(parsedHttp.mcpServers.map(item => item.name), ["pbot"]);
  assert.equal(parsedHttp.mcpServers[0].command, process.execPath);
  assert.deepEqual(parsedHttp.mcpServers[0].args, [join(pluginDir, "lib/extension/mcp.js")]);
  const workerEnv = server => Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
  assert.deepEqual(workerEnv(parsedHttp.mcpServers[0]), {
    PBOT_WORKSPACE_ROOT: workspace, PBOT_SUBAGENT_RUN_ID: workerWithHttp.data.workerId,
    TEST_STDIO_SECRET: "stdio-secret-123", TEST_HTTP_TOKEN: "http-token-456",
  });
  assert.equal(parsedHttp.systemPrompt.split(rootInstructions).length - 1, 1);
  assert.ok(parsedHttp.systemPrompt.includes("cross-skill"));
  assert.ok(parsedHttp.systemPrompt.includes(".agents/skills/cross-skill/SKILL.md"));
  await mcp.call("worker_close", { workerId: workerWithHttp.data.workerId });

  // Inspect the outbound session for the Codex preset with an ACP peer that accepts only stdio MCP.
  const workerStdioOnly = await mcp.call("worker_create", { workspace, backend: "codex" });
  assert.equal(workerStdioOnly.isError, false, workerStdioOnly.text);
  const replyStdio = await mcp.call("worker_send", { workerId: workerStdioOnly.data.workerId, message: "inspect" });
  assert.equal(replyStdio.isError, false, replyStdio.text);
  const parsedStdio = JSON.parse(replyStdio.data.report);
  assert.deepEqual(parsedStdio.mcpServers.map(item => item.name), ["pbot"]);
  const [server] = parsedStdio.mcpServers;
  const member = new McpClient(spawn(server.command, server.args, {
    cwd: workspace, env: { PATH: process.env.PATH, ...workerEnv(server) }, stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(() => member.close());
  const memberTools = (await member.request("tools/list")).result.tools;
  assert.deepEqual(memberTools.map(tool => tool.name), ["shared_tool_discover", "shared_tool_call"]);
  assert.ok(memberTools.every(tool => !Object.hasOwn(tool.inputSchema.properties, "workspace")));
  const echo = await member.call("shared_tool_call", { server: "local-stdio", tool: "echo_env" });
  assert.equal(JSON.parse(echo.data.content[0].text).secret, "stdio-secret-123");
  assert.equal(JSON.parse(echo.data.content[0].text).siblingTokenPresent, false);
  const http = await member.call("shared_tool_call", { server: "local-http", tool: "http_json" });
  assert.equal(JSON.parse(http.data.content[0].text).auth, "Bearer http-token-456");
  await member.close();
  assert.ok(parsedStdio.systemPrompt.length > 0);
  assert.equal(parsedStdio.systemPrompt.includes(rootInstructions), false);
  await mcp.call("worker_close", { workerId: workerStdioOnly.data.workerId });

  // 7. Worker-only mode (features: { prompts: false, skills: false, mcp: false }).
  const deniedBridge = await mcp.call("shared_tool_discover", { workspace: workerOnlyWorkspace });
  assert.equal(deniedBridge.isError, true);
  assert.ok(deniedBridge.text.includes(workerOnlyWorkspace));
  assert.ok(!deniedBridge.text.includes(".pbot"));

  const pureWorker = await mcp.call("worker_create", { workspace: workerOnlyWorkspace, backend: "echo-http" });
  assert.equal(pureWorker.isError, false, pureWorker.text);
  const pureReply = await mcp.call("worker_send", { workerId: pureWorker.data.workerId, message: "pure-worker-task" });
  assert.equal(pureReply.isError, false, pureReply.text);
  const parsedPure = JSON.parse(pureReply.data.report);
  assert.deepEqual(parsedPure.mcpServers, []);
  assert.equal(parsedPure.systemPrompt, "");
  assert.equal(parsedPure.prompt, "pure-worker-task");
  await mcp.call("worker_close", { workerId: pureWorker.data.workerId });

  // Bound worker-only MCP process omits shared_tool_* from tools/list while keeping all 6 worker_* tools.
  const boundChild = spawn(process.execPath, [join(pluginDir, "lib/extension/mcp.js")], {
    cwd: pluginDir,
    env: { PATH: process.env.PATH, HOME: join(root, "home"), PBOT_MCP_AGENT_DIR: controlDir, PBOT_WORKSPACE_ROOT: workerOnlyWorkspace },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const bound = new McpClient(boundChild);
  t.after(() => bound.close());
  const boundInit = await bound.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
  assert.equal(boundInit.result.instructions, mcpWorkerOnlyInstructions);
  const boundTools = (await bound.request("tools/list")).result.tools.map(tool => tool.name);
  assert.deepEqual(boundTools, ["worker_create", "worker_close", "worker_send", "worker_reply", "worker_result", "worker_discover"]);

  // A host-owned session uses the same bridge and feature checks as the plugin mount.
  const nativeChild = spawn(process.execPath, [join(pluginDir, "lib/extension/mcp.js")], {
    cwd: pluginDir,
    env: {
      PATH: process.env.PATH,
      HOME: join(root, "home"),
      PBOT_MCP_AGENT_DIR: controlDir,
      PBOT_WORKSPACE_ROOT: workspace,
      PBOT_MCP_SESSION_ID: "native",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const nativeMcp = new McpClient(nativeChild);
  t.after(() => nativeMcp.close());
  const nativeInit = await nativeMcp.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
  assert.equal(nativeInit.result.instructions, mcpInstructions);
  const nativeTools = (await nativeMcp.request("tools/list")).result.tools.map(tool => tool.name);
  assert.deepEqual(nativeTools, [...boundTools, "shared_tool_discover", "shared_tool_call", "workspace_search", "workspace_thread"]);
  assert.equal((await nativeMcp.call("shared_tool_discover", { workspace })).isError, false);
  const nativeSearch = await nativeMcp.call("workspace_search", { workspace, scope: "messages" });
  assert.equal(nativeSearch.isError, false, nativeSearch.text);
  assert.ok(Array.isArray(nativeSearch.data.conversations.items));
  for (const name of ["shared_tool_discover", "workspace_search"]) {
    const disabled = await nativeMcp.call(name, { workspace: workerOnlyWorkspace });
    assert.equal(disabled.isError, true);
    assert.equal(disabled.text, (await mcp.call(name, { workspace: workerOnlyWorkspace })).text);
  }

  // 8. CLI `pbot mcp add|list|remove` manages `.pbot/mcp.json`.
  const cliWorkspace = join(root, "cli-ws");
  await mkdir(cliWorkspace, { recursive: true });
  const addStdio = JSON.parse((await exec(process.execPath, [
    cliEntry, "mcp", "add", "demo-stdio", "--workspace", cliWorkspace,
    "--env", "TOKEN=${DEMO_TOKEN}", "--cwd", ".", "--description", "Demo stdio", "--", process.execPath, stdioBin,
  ])).stdout);
  assert.equal(addStdio.name, "demo-stdio");
  assert.equal(addStdio.server.env.TOKEN, "${DEMO_TOKEN}");

  const addHttp = JSON.parse((await exec(process.execPath, [
    cliEntry, "mcp", "add", "demo-http", "--workspace", cliWorkspace,
    "--url", "https://mcp.example.test/mcp", "--header", "Authorization=Bearer ${TOKEN}", "--timeout", "30",
  ])).stdout);
  assert.equal(addHttp.server.url, "https://mcp.example.test/mcp");
  assert.equal(addHttp.server.timeout, 30);

  await assert.rejects(exec(process.execPath, [
    cliEntry, "mcp", "add", "pbot", "--workspace", cliWorkspace, "--url", "https://mcp.example.test/mcp",
  ]));

  const listedCli = JSON.parse((await exec(process.execPath, [cliEntry, "mcp", "list", "--workspace", cliWorkspace])).stdout);
  assert.deepEqual(Object.keys(listedCli.mcpServers), ["demo-stdio", "demo-http"]);

  const removedCli = JSON.parse((await exec(process.execPath, [cliEntry, "mcp", "remove", "demo-stdio", "--workspace", cliWorkspace])).stdout);
  assert.equal(removedCli.removed, true);
  const storedFile = JSON.parse(await readFile(join(cliWorkspace, ".pbot/mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(storedFile.mcpServers), ["demo-http"]);
});

test("a large service catalog is bounded, searchable and browsable without resolving server credentials", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-mcp-catalog-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
  const names = Array.from({ length: 71 }, (_, index) => "docs-" + index);
  const mcpServers = Object.fromEntries(names.map(name => [name, {
    url: "${UNSET_URL}", description: "资料查询 ".repeat(300) + (name === "docs-70" ? "历史归档" : ""),
  }]));
  await writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({ mcpServers }));
  const client = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PBOT_WORKSPACE_ROOT: root }, stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(() => client.close());
  const seen = [];
  let offset;
  do {
    const { data } = await client.call("shared_tool_discover", { offset });
    assert.equal(data.servers.length, Math.min(20, names.length - seen.length));
    assert.ok(data.servers.every(server => server.description.length <= 160));
    seen.push(...data.servers.map(server => server.name));
    offset = data.nextOffset;
    if (offset !== undefined) assert.equal(offset, seen.length);
  } while (offset !== undefined);
  assert.deepEqual(seen, names);
  const match = await client.call("shared_tool_discover", { query: "历史归档" });
  assert.deepEqual(match.data.servers.map(server => server.name), ["docs-70"]);
  assert.equal((await client.call("shared_tool_discover", { server: "docs-70" })).isError, true);
});

test("ACP mounts enforce the execution root and the current tool list even on a direct call", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-worker-mcp-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const http = await startHttpMcpServer(t, undefined, async name => { calls.push(name); });
  const other = join(root, "other");
  for (const path of [root, other]) {
    await mkdir(join(path, ".pbot"), { recursive: true });
    await writeFile(join(path, ".pbot/config.json"), '{"enabled":true}');
  }
  const configure = workerTools => writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({ mcpServers: {
    local: { url: http.url, workerTools }, hidden: { url: http.url, workerTools: [] },
  } }));
  await configure(["http_json"]);
  await writeFile(join(other, ".pbot/mcp.json"), JSON.stringify({ mcpServers: { local: { url: http.url } } }));
  const client = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: other, env: { PBOT_WORKSPACE_ROOT: root, PBOT_SUBAGENT_RUN_ID: "member", CLAUDE_PROJECT_DIR: other },
    stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(() => client.close());
  const discover = args => client.call("shared_tool_discover", args);
  const call = args => client.call("shared_tool_call", { server: "local", tool: "http_sse", ...args });
  assert.equal((await call({})).isError, true);
  assert.equal((await call({ workspace: other })).isError, true);
  assert.equal((await call({ server: "hidden" })).isError, true);
  assert.equal((await discover({ server: "local", tool: "http_sse" })).isError, true);
  assert.equal((await discover({ server: "hidden" })).isError, true);
  assert.deepEqual((await discover({})).data.servers.map(item => item.name), ["local"]);
  assert.equal((await client.call("workspace_search")).isError, true);
  assert.equal((await client.call("worker_discover")).isError, true);
  assert.equal(http.initialized(), 0);
  assert.deepEqual((await discover({ server: "local" })).data.tools.map(item => item.name), ["http_json"]);
  assert.equal((await call({ tool: "http_json" })).isError, false);
  await configure(["http_sse"]);
  assert.equal((await call({ tool: "http_json" })).isError, true);
  assert.equal((await call({})).isError, false);
  assert.deepEqual(calls, ["http_json", "http_sse"]);
  await configure([]);
  assert.deepEqual((await discover({})).data.servers, []);
  assert.equal((await call({})).isError, true);
  assert.equal(http.isDeleted(), true);
});

test("cancelling one bridged call reaches the downstream server and preserves the shared connection", { timeout: 8000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-bridge-cancel-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const started = Promise.withResolvers(), disconnected = Promise.withResolvers();
  const http = await startHttpMcpServer(t, undefined, async (name, res) => {
    if (name !== "wait") return;
    res.once("close", disconnected.resolve);
    started.resolve();
    await disconnected.promise;
  });
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
  await writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({ mcpServers: {
    stdio: { command: process.execPath, args: [resolve("lib/extension/mcp.js")], env: { PBOT_WORKSPACE_ROOT: root } },
    http: { url: http.url },
  } }));
  const bridge = new WorkspaceMcpBridge();
  try {
    const controller = new AbortController();
    const call = (tool, signal) => bridge.call(root, "stdio", "shared_tool_call", { server: "http", tool }, signal);
    const waiting = call("wait", controller.signal);
    await started.promise;
    assert.equal((await call("http_json")).isError, false);
    controller.abort();
    await assert.rejects(waiting, error => error === controller.signal.reason);
    await disconnected.promise;
    assert.equal(http.isDeleted(), false);
    assert.equal((await call("http_json")).isError, false);
  } finally {
    await bridge.close();
  }
});

test("changing a server during its handshake routes concurrent calls to the requested configuration", async t => {
  const root = await mkdtemp(join(tmpdir(), "pbot-bridge-handshake-"));
  const dir = join(root, ".pbot");
  await mkdir(dir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = new WorkspaceMcpBridge();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const old = await startHttpMcpServer(t, () => {
    started.resolve();
    return release.promise;
  });
  const current = await startHttpMcpServer(t, release.resolve);
  const configure = (url, authorization) => writeFile(join(dir, "mcp.json"), JSON.stringify({
    mcpServers: { shared: { url, timeout: 3, headers: { authorization } } },
  }));
  try {
    await configure(old.url, "first");
    const first = bridge.call(root, "shared", "http_json");
    await started.promise;
    await configure(current.url, "second");
    const second = bridge.call(root, "shared", "http_json");
    // Only the second endpoint can release the first handshake.
    const replies = await Promise.all([first, second]);
    assert.deepEqual(replies.map(reply => JSON.parse(reply.content[0].text).auth), ["first", "second"]);
  } finally {
    release.resolve();
    await bridge.close();
  }
  assert.equal(old.isDeleted(), true);
  assert.equal(current.isDeleted(), true);
});

test("bound MCP discovery and direct calls honor each feature in both workspaces", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-mcp-features-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const other = join(root, "target");
  const plain = join(root, "plain");
  await mkdir(join(root, ".pbot"));
  await mkdir(join(other, ".pbot"), { recursive: true });
  await mkdir(plain);
  const configure = (workspace, features) => writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features }));
  await configure(other, {});
  const client = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH, PBOT_WORKSPACE_ROOT: root }, stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(() => client.close());
  const unbound = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(() => unbound.close());
  const standalone = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: process.env.PATH, PBOT_MCP_STANDALONE: "1" }, stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(() => standalone.close());
  for (const config of [undefined, '{"enabled":false}', "{invalid"]) {
    if (config !== undefined) await writeFile(join(root, ".pbot/config.json"), config);
    assert.deepEqual((await client.request("tools/list")).result.tools, []);
    assert.equal((await client.request("initialize")).result.instructions, "");
    assert.equal((await client.call("worker_discover", { target: "templates", workspace: other })).isError, true);
    assert.deepEqual((await unbound.request("tools/list")).result.tools, []);
    assert.equal((await unbound.request("initialize")).result.instructions, "");
    assert.equal((await unbound.call("worker_discover", { target: "templates", workspace: other })).isError, true);
    const available = (await standalone.request("tools/list")).result.tools;
    assert.ok(available.some(tool => tool.name === "worker_discover"));
    assert.equal((await standalone.call("worker_discover", { target: "templates", workspace: other })).isError, false);
  }
  for (const workers of [true, false]) {
    for (const mcp of [true, false]) {
      for (const search of [true, false]) {
        await configure(root, { workers, mcp, search });
        const names = (await client.request("tools/list")).result.tools.map(tool => tool.name);
        assert.equal(names.filter(name => name.startsWith("worker_")).length, workers ? 6 : 0);
        assert.equal(names.filter(name => name.startsWith("shared_tool_")).length, mcp ? 2 : 0);
        assert.equal(names.filter(name => name === "workspace_search").length, search ? 1 : 0);
        assert.equal(names.filter(name => name === "workspace_thread").length, search ? 1 : 0);
        const instructions = (await client.request("initialize")).result.instructions;
        assert.equal(Boolean(instructions), workers || mcp || search);
        for (const workspace of [root, other]) {
          assert.equal((await client.call("worker_discover", { target: "templates", workspace })).isError, !workers);
          assert.equal((await client.call("shared_tool_discover", { workspace })).isError, !mcp);
          assert.equal((await client.call("workspace_search", { workspace })).isError, !search);
        }
      }
    }
  }
  for (const workspace of [plain, other]) {
    const denied = await client.call("worker_create", { backend: "unconfigured", workspace });
    assert.equal(denied.isError, true);
    assert.ok(denied.text.includes(root));
    assert.ok(!denied.text.includes(workspace));
  }
  await configure(root, { workers: false, mcp: false, search: false });
  assert.equal((await standalone.request("initialize")).result.instructions, mcpInstructions);
  const advertised = (await standalone.request("tools/list")).result.tools.map(tool => tool.name);
  for (const name of ["worker_discover", "shared_tool_discover", "workspace_search"]) {
    assert.ok(advertised.includes(name));
    assert.equal((await standalone.call(name, {})).isError, true);
    assert.equal((await standalone.call(name, { workspace: other })).isError, false);
  }
  await configure(root, {});
  await configure(other, { workers: false });
  assert.equal((await client.call("worker_discover", { workspace: other, target: "templates" })).isError, true);
  assert.deepEqual(await readdir(join(other, ".pbot")), ["config.json"]);
  assert.deepEqual(await readdir(plain), []);
});
