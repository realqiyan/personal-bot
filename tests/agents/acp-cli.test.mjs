import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acpLaunch, inspectAcpBackends } from "../../dist/integrations/acp/launch.js";
import { withAcpCli } from "../../dist/integrations/acp/cli.js";
import { getAcpHarness } from "../../dist/integrations/acp/registry.js";
import { AcpWorkerHost } from "../../dist/integrations/acp/agents.js";
import { AgentService } from "../../dist/services/agents/agent-service.js";
import { AgentFiles } from "../../dist/storage/agent-files.js";
import { packageVersion } from "../../dist/common/version.js";
import { McpClient } from "../helpers/mcp-client.mjs";

const pi = resolve("node_modules/.bin/pi");
const dsh = resolve("node_modules/.bin/dsh");
const sdk = fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
const bridge = { command: process.execPath, args: [sdk] };

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-cli-")));
  const keys = ["PATH", "CODEX_PATH", "CLAUDE_CODE_EXECUTABLE", "PI_ACP_PI_COMMAND"];
  const saved = keys.map(key => [key, process.env[key]]);
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.PATH = root;
  return root;
}

test("Pi and Codex recognize only exact missing-session replies from their own adapters", () => {
  const session = "792e7a32-fd1a-40df-b47a-cff5277fb9b3";
  const piMissing = getAcpHarness("pi").isMissingSession;
  const codexMissing = getAcpHarness("codex").isMissingSession;
  const piData = "Unknown sessionId: " + session;
  const codexData = { details: "no rollout found for thread id " + session };
  for (const [check, code, data] of [[piMissing, -32602, piData], [codexMissing, -32603, codexData]]) {
    assert.equal(check(code, data, session), true);
    assert.equal(check(code, data, session.slice(0, 8)), false);
    assert.equal(check(-32000, data, session), false);
    assert.equal(check(code, { sessionId: session }, session), false);
  }
  assert.equal(piMissing(-32602, "invalid directory " + session, session), false);
  assert.equal(codexMissing(-32603, { details: "permission denied for thread id " + session }, session), false);
  assert.equal(piMissing(-32603, codexData, session), false);
  assert.equal(codexMissing(-32602, piData, session), false);
});

test("ACP bridges prefer workspace, inherited CLI and PATH in order and never replace a broken override", async t => {
  const root = await fixture(t);
  const local = join(root, "local bin");
  await mkdir(local);
  const cli = getAcpHarness("claude").cli.bundledPath(bridge, root);
  await symlink(cli, join(local, "claude"));
  const commands = { claude: bridge };
  const inspect = () => inspectAcpBackends(commands, root).find(item => item.backend === "claude");
  const launch = () => acpLaunch("claude", commands, {}, root);
  assert.deepEqual(inspect().cli, { source: "bundled", path: cli });
  assert.equal(launch().env, undefined);
  process.env.PATH = [root, local].join(delimiter);
  assert.deepEqual(inspect().cli, { source: "path", path: cli });
  assert.deepEqual(launch().env, { CLAUDE_CODE_EXECUTABLE: cli });
  process.env.CLAUDE_CODE_EXECUTABLE = join(root, "missing");
  assert.equal(inspect().cli.source, "environment");
  assert.equal(inspect().available, false);
  assert.throws(launch, /CLAUDE_CODE_EXECUTABLE/);
  commands.claude = { ...bridge, env: { CLAUDE_CODE_EXECUTABLE: "./local bin/claude", OTHER: "kept" } };
  assert.deepEqual(inspect().cli, { source: "workspace", path: cli });
  assert.deepEqual(launch().env, { CLAUDE_CODE_EXECUTABLE: cli, OTHER: "kept" });
  commands.claude.env.CLAUDE_CODE_EXECUTABLE = root;
  assert.throws(launch, /CLAUDE_CODE_EXECUTABLE/);
  assert.equal(inspect().cli.source, "workspace");
});

test("Codex leaves the bundled choice to its adapter and persists a selected CLI across restarts", async t => {
  const root = await fixture(t);
  const commands = { codex: { command: process.execPath } };
  const bundled = acpLaunch("codex", commands, {});
  assert.equal(bundled.env, undefined);
  assert.equal(inspectAcpBackends(commands).find(item => item.backend === "codex").cli.source, "bundled");
  process.env.CODEX_PATH = process.execPath;
  const selected = acpLaunch("codex", commands, {});
  assert.deepEqual(selected.env, { CODEX_PATH: await realpath(process.execPath) });
  assert.equal(inspectAcpBackends(commands).find(item => item.backend === "codex").cli.source, "environment");
  const files = new AgentFiles(join(root, "workers"));
  files.create({ agentId: "test", release: packageVersion, workspace: root, parentSessionId: "parent", options: {} },
    { generation: "first", sequence: 0, stop: false, startedAt: Date.now() }, selected);
  const cli = getAcpHarness("codex").cli;
  assert.deepEqual(withAcpCli(bundled, cli, root), selected);
  process.env.CODEX_PATH = join(root, "invalid");
  assert.deepEqual(withAcpCli(files.reference("test"), cli, root).env, selected.env);
  assert.throws(() => acpLaunch("codex", commands, {}), /CODEX_PATH/);
  assert.equal(acpLaunch("custom", { custom: { command: process.execPath } }, {}).env, undefined);
});

test("Pi probes and managed sessions share the workspace CLI, including its PATH", async t => {
  const root = await fixture(t);
  const adapter = { command: process.execPath };
  const config = { pi: adapter };
  assert.throws(() => acpLaunch("pi", config, {}), /PI_ACP_PI_COMMAND/);
  config.pi = { ...adapter, env: { PATH: dirname(pi) } };
  const expected = await realpath(pi);
  assert.equal(acpLaunch("pi", config, {}).env.PI_ACP_PI_COMMAND, expected);
  process.env.PI_ACP_PI_COMMAND = join(root, "missing");
  config.pi.env.PI_ACP_PI_COMMAND = pi;
  const reference = acpLaunch("pi", config, {});
  const harness = getAcpHarness("pi");
  const packageRoot = process.cwd();
  const prepared = harness.prepareLaunch({ reference, packageRoot, env: process.env });
  assert.equal(reference.env.PI_ACP_PI_COMMAND, expected);
  assert.equal(prepared.env.PBOT_ACP_PI_COMMAND, expected);
  assert.equal(prepared.env.PI_ACP_PI_COMMAND, join(packageRoot, "bin/pbot-pi-acp.mjs"));
});

test("a plain execution directory cannot supply relative CLI paths from its owner's configuration", async t => {
  const root = await fixture(t);
  const target = join(root, "project");
  const directory = join(root, "workers");
  await mkdir(join(target, "bin"), { recursive: true });
  await symlink(pi, join(target, "bin/pi"));
  const owner = { sessionId: "owner", leaf: null, branch: [] };
  const host = new AcpWorkerHost(directory);
  const service = new AgentService(root, directory, host);
  t.after(() => service.close(owner));
  for (const env of [{ PI_ACP_PI_COMMAND: "./bin/pi" }, { PATH: "./bin" }]) {
    host.commands = { pi: { command: process.execPath, env } };
    const item = inspectAcpBackends(host.commands, root).find(entry => entry.backend === "pi");
    assert.equal(item.available, false);
    await assert.rejects(service.start({ backend: "pi" }, owner, target), /PI_ACP_PI_COMMAND/);
    assert.deepEqual(host.files.list(), []);
  }
});

test("relative PATH entries keep the CLI and its Node interpreter visible in another directory", async t => {
  const root = await fixture(t);
  const target = join(root, "project");
  const bin = join(root, "local bin");
  await mkdir(target);
  await mkdir(bin);
  await symlink(process.execPath, join(bin, "node"));
  await symlink(pi, join(bin, "pi"));
  const env = { PATH: ["./local bin", "/usr/bin"].join(delimiter) };
  const config = { pi: { command: process.execPath, env } };
  const reference = acpLaunch("pi", config, {}, root);
  assert.equal(reference.env.PATH, [bin, "/usr/bin"].join(delimiter));
  assert.equal(reference.env.PI_ACP_PI_COMMAND, await realpath(pi));
  assert.equal(execFileSync("/usr/bin/env", ["node", "--version"], {
    cwd: target, env: reference.env, encoding: "utf8",
  }).trim(), process.version);
  const restored = withAcpCli({ ...reference, env }, getAcpHarness("pi").cli, root);
  assert.deepEqual(restored.env, reference.env);
  assert.equal(env.PATH, ["./local bin", "/usr/bin"].join(delimiter));
});

test("stdio discovery reads package metadata without executing workspace programs", async t => {
  const root = await fixture(t);
  await mkdir(join(root, ".pbot"));
  await mkdir(join(root, "bin"));
  await symlink(process.execPath, join(root, "bin/pi"));
  const script = await realpath(dsh);
  const acp = { dsh: { command: process.execPath, args: [script, "--profile", "acp"] },
    codex: { command: process.execPath, env: { CODEX_PATH: process.execPath } },
    pi: { command: process.execPath, env: { PATH: "./bin" } },
    qoder: { command: process.execPath },
    antigravity: { command: process.execPath, args: [script] },
    claude: bridge, custom: { command: process.execPath } };
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, acp }));
  const child = spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env: { PATH: root, HOME: root, PBOT_WORKSPACE_ROOT: root,
      DSH_HOME: join(root, "dsh"), CLAUDE_CONFIG_DIR: join(root, "claude"), DISABLE_AUTOUPDATER: "1" },
  });
  child.stderr.resume();
  const mcp = new McpClient(child);
  t.after(() => mcp.close());
  await mcp.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const discover = async kind => {
    const { data, isError, text } = await mcp.call("worker_list", { kind });
    assert.equal(isError, false, text);
    return Object.fromEntries(data.backends.map(item => [item.backend, item]));
  };
  const overview = await discover("overview");
  assert.equal(overview.dsh.cli.version, undefined);
  assert.equal(overview.custom.cli, undefined);
  const backends = await discover("backends");
  assert.equal(backends.claude.cli.source, "bundled");
  assert.notEqual(backends.claude.resolvedCommand, backends.claude.cli.path);
  assert.equal(backends.pi.cli.source, "path");
  for (const backend of ["codex", "pi", "qoder", "antigravity", "claude"]) {
    assert.ok(backends[backend].cli.path);
    assert.equal(backends[backend].cli.version, undefined);
  }
  const { version } = JSON.parse(await readFile(resolve("node_modules/@deepseek-ai/dsh/package.json"), "utf8"));
  assert.deepEqual(backends.dsh.cli, { source: "workspace", path: script, version });
});
