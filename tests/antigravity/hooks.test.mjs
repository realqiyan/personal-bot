import test from "node:test";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { McpClient } from "../helpers/mcp-client.mjs";
import { pluginHook, pluginCommand } from "../../dist/extension/hosts/plugin-runtime.js";
import { pluginHosts, registerPluginHost } from "../../dist/integrations/hosts/plugin-registry.js";
import { recordHistoryCapture } from "../../dist/services/history/history-capture.js";
import { runWorkspaceSummaries } from "../../dist/services/history/summary-runner.js";
import { AgentFiles } from "../../dist/storage/agent-files.js";
import { dshAcpHarness } from "../../dist/integrations/acp/harnesses/dsh.js";
import { piAcpHarness } from "../../dist/integrations/acp/harnesses/pi.js";
import { parseSkillFrontmatter } from "../../dist/services/workspace/workspace-skills.js";

const exec = promisify(execFile);
const builtBundle = resolve("lib/antigravity-plugin");

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-antigravity-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pluginDir = join(root, "installed-plugin");
  const workspace = join(root, "workspace");
  const nested = join(workspace, "nested");
  await Promise.all([
    cp(builtBundle, pluginDir, { recursive: true }),
    mkdir(nested, { recursive: true }),
  ]);
  const entry = join(pluginDir, "lib/plugin.js");
  const env = { PATH: process.env.PATH, HOME: join(root, "home"), PLUGIN_ROOT: pluginDir };
  const run = async (args, { cwd = workspace, input, extraEnv = {} } = {}) => {
    const child = exec(process.execPath, [entry, "antigravity", ...args], {
      cwd,
      env: { ...env, ...extraEnv },
      timeout: 30_000,
    });
    child.child.stdin.end(input ? JSON.stringify(input) : undefined);
    const output = await child;
    return JSON.parse(output.stdout);
  };
  const hook = (hookEventName, values = {}, extraEnv = {}) =>
    run(["hook"], { cwd: pluginDir, input: { hookEventName, workspacePaths: [workspace], cwd: nested, ...values }, extraEnv });
  return { root, pluginDir, workspace, nested, env, run, hook };
}

test("packaged Antigravity MCP binds to the current client root from outside the project", async t => {
  const { pluginDir, workspace, nested, env, run } = await fixture(t);
  await run(["init"]);
  const { mcpServers: { pbot } } = JSON.parse(await readFile(join(pluginDir, "mcp_config.json"), "utf8"));
  const args = pbot.args.map(arg => arg.replaceAll("${PLUGIN_ROOT}", pluginDir));
  const child = spawn(pbot.command, args, { cwd: pluginDir, env: { ...env, ...pbot.env }, stdio: ["pipe", "pipe", "pipe"] });
  let roots = [];
  const client = new McpClient(child, { listRoots: () => roots });
  t.after(() => client.close());
  const list = async () => (await client.request("tools/list")).result.tools.map(tool => tool.name);
  const discover = target => client.call("worker_discover", { target: "templates", ...(target ? { workspace: target } : {}) });
  assert.deepEqual(await list(), []);
  assert.equal((await discover(workspace)).isError, true);
  const init = await client.request("initialize", { capabilities: { roots: { listChanged: true } } });
  assert.equal(init.result.capabilities.tools.listChanged, true);
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const project = { uri: pathToFileURL(workspace).href };
  const other = { uri: pathToFileURL(nested).href };
  for (const unavailable of [[], [other], [other, project], [{ uri: "https://example.invalid/" }]]) {
    roots = unavailable;
    assert.deepEqual(await list(), []);
    assert.equal((await discover(workspace)).isError, true);
  }
  roots = [project];
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/roots/list_changed"}\n');
  assert.ok((await list()).includes("worker_discover"));
  assert.ok(client.notifications.some(message => message.method === "notifications/tools/list_changed"));
  assert.equal((await discover()).isError, false);
  await writeFile(join(workspace, ".pbot/config.json"), '{"enabled":false}');
  assert.deepEqual(await list(), []);
  assert.equal((await discover()).isError, true);
});

test("installed Antigravity bundle loads its Pi and dsh members through each native host", async t => {
  const { root, pluginDir, workspace, env, run } = await fixture(t);
  const { version } = await run(["init"]);
  const skill = join(workspace, ".agents/skills/local-check");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: local-check\ndescription: Inspect workspace files\n---\nRead the inputs.\n");
  await assert.rejects(access(join(pluginDir, "node_modules")), { code: "ENOENT" });
  const id = randomUUID(), generation = randomUUID();
  const files = new AgentFiles(join(root, "control"));
  const pi = resolve("node_modules/.bin/pi");
  files.create({ agentId: id, release: version, workspace, parentSessionId: "parent", options: {} },
    { generation, sequence: 0, stop: false, startedAt: 1 },
    { host: "acp", backend: "pi", command: pi, args: [], sessionId: null });
  const directory = files.directory(id);
  const context = { directory, packageRoot: pluginDir, env, reference: { command: pi, args: [] } };
  const launch = piAcpHarness.prepareLaunch(context);
  const rpc = exec(process.execPath, [launch.env.PI_ACP_PI_COMMAND, "--mode", "rpc", "--no-session"], {
    cwd: workspace, env: { ...env, PBOT_ACP_PI_COMMAND: pi, PBOT_SUBAGENT_RUN_ID: id, PBOT_SUBAGENT_DIR: directory,
      PBOT_SUBAGENT_GENERATION: generation, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(root, "pi") }, timeout: 20_000,
  });
  rpc.child.stdin.end('{"type":"get_state","id":"state"}\n{"type":"get_commands","id":"commands"}\n');
  const { stdout, stderr } = await rpc;
  const records = stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(records.find(record => record.id === "state")?.data?.sessionName, id.slice(0, 8), stderr);
  const commands = records.find(record => record.id === "commands").data.commands.map(command => command.name);
  assert.ok(commands.includes("skill:local-check"), stderr);
  assert.equal(commands.includes("skill:provider-connections"), false);

  const dsh = await dshAcpHarness.prepareLaunch({ ...context, reference: { command: resolve("node_modules/.bin/dsh"), args: ["--profile", "acp"] } });
  const schema = await exec(dsh.command.command, [...dsh.command.args, "--dump-config-schema"], {
    cwd: workspace, env: dsh.env, timeout: 20_000, maxBuffer: 4 * 1024 * 1024,
  });
  const config = JSON.parse(schema.stdout)["x-cordis"];
  assert.equal(config.complete, true);
  assert.equal(config.entries.find(entry => entry.id === "pbot-acp-member")?.status, "absent"); // Loaded without a Config export.
});

test("Antigravity native skill entries resolve through the enabled workspace index", async t => {
  const { pluginDir, workspace, run, hook } = await fixture(t);
  await run(["init"]);
  const names = (await readdir(join(pluginDir, "skills"))).sort();
  assert.deepEqual(names, ["project-maintenance", "provider-connections", "workspace-maintenance"]);
  const context = async () => (await hook("SessionStart")).injectSteps?.[0].systemMessage.systemMessage ?? "";
  const enabled = await context();
  for (const name of names) {
    const entry = await readFile(join(pluginDir, "skills", name, "SKILL.md"), "utf8");
    const method = join(pluginDir, "resources/skills", name, "SKILL.md");
    const source = await readFile(method, "utf8");
    assert.deepEqual(parseSkillFrontmatter(entry), parseSkillFrontmatter(source));
    assert.match(entry, /^disable-model-invocation: true$/m);
    assert.notEqual(entry.trim(), source.trim());
    assert.ok(enabled.includes(method));
  }
  const managed = ".pbot/skills/project-maintenance";
  await mkdir(join(workspace, managed), { recursive: true });
  await writeFile(join(workspace, managed, "SKILL.md"), "---\nname: project-maintenance\ndescription: Workspace method\n---\n");
  const overridden = await context();
  assert.ok(overridden.includes(managed + "/SKILL.md"));
  assert.equal(overridden.includes(join(pluginDir, "resources/skills/project-maintenance/SKILL.md")), false);
  await writeFile(join(workspace, ".pbot/config.json"), '{"enabled":true,"features":{"skills":false}}');
  const disabled = await context();
  assert.equal(disabled.includes(managed + "/SKILL.md"), false);
  assert.equal(disabled.includes(join(pluginDir, "resources/skills/")), false);
});

test("disabled Antigravity hooks pass through silently and multi-root sessions stay inactive", async t => {
  const { root, pluginDir, workspace, nested, run, hook } = await fixture(t);
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  const status = await run(["status"]);
  assert.equal(status.workspaceRoot, workspace);
  assert.equal(status.configuration.enabled, false);
  assert.equal(status.resourceRoot, join(pluginDir, "resources") + "/");
  assert.deepEqual(await hook("SessionStart"), {});
  assert.deepEqual(await hook("Stop"), {});
  const hooksManifest = JSON.parse(await readFile(join(pluginDir, "hooks.json"), "utf8"));
  assert.equal(hooksManifest["personal-bot"].PreToolUse, undefined);
  await assert.rejects(access(join(workspace, ".pbot")), { code: "ENOENT" });

  // Multi-root sessions pass through without injecting context from workspacePaths[0].
  await mkdir(join(workspace, ".pbot"));
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  assert.deepEqual(await hook("SessionStart", { workspacePaths: [workspace, nested] }), {});
  assert.deepEqual(await hook("SessionStart", { workspacePaths: [] }), {});
  // Explicit PBOT_WORKSPACE_ROOT binds a multi-root session deterministically.
  const bound = await hook("SessionStart", { workspacePaths: [workspace, nested] }, { PBOT_WORKSPACE_ROOT: workspace });
  assert.equal(Array.isArray(bound.injectSteps), true);
});

test("enabled Antigravity workspace injects SessionStart context and never interferes with native subagents", async t => {
  const { pluginDir, workspace, run, hook } = await fixture(t);
  await mkdir(join(workspace, ".pbot"));
  const stored = { enabled: false, custom: { keep: true } };
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify(stored));
  await writeFile(join(workspace, "AGENTS.md"), "UNIQUE_NATIVE_AGENTS_MARKER\n");
  const initialized = await run(["init"]);
  assert.equal(initialized.configuration.enabled, true);
  assert.deepEqual(JSON.parse(await readFile(join(workspace, ".pbot/config.json"), "utf8")), {
    ...stored,
    enabled: true,
    features: { prompts: true, skills: true, mcp: true, history: true },
    summary: { backend: "pi", concurrency: 3 },
  });
  assert.equal(await readFile(join(workspace, "AGENTS.md"), "utf8"), "UNIQUE_NATIVE_AGENTS_MARKER\n");
  for (const directory of ["areas", "projects", "knowledge", "providers", "scratch", "agents"]) {
    await access(join(workspace, directory));
  }
  await assert.rejects(access(join(pluginDir, "agents")), { code: "ENOENT" });

  const started = await hook("SessionStart");
  assert.equal(Array.isArray(started.injectSteps), true);
  const message = started.injectSteps[0].systemMessage.systemMessage;
  assert.equal(message.includes("UNIQUE_NATIVE_AGENTS_MARKER"), false);
  assert.ok(message.includes(join(pluginDir, "resources/skills/project-maintenance/SKILL.md")));
  const environment = JSON.parse(message.slice(message.lastIndexOf("\n\n") + 2));
  assert.deepEqual(environment, { host: "antigravity", workspaceRoot: workspace, resourceRoot: join(pluginDir, "resources") + "/" });
  assert.deepEqual(await readdir(join(workspace, ".pbot")), ["config.json"]);
});

test("invalid config stays read-only and managed subagents pass through cleanly", async t => {
  const { workspace, run, hook } = await fixture(t);
  await mkdir(join(workspace, ".pbot"));
  const invalid = "{invalid";
  await writeFile(join(workspace, ".pbot/config.json"), invalid);
  assert.equal((await run(["status"])).configuration.enabled, false);
  await assert.rejects(run(["init"]));
  assert.equal(await readFile(join(workspace, ".pbot/config.json"), "utf8"), invalid);
  assert.deepEqual(await hook("SessionStart", {}, { PBOT_SUBAGENT_RUN_ID: "managed" }), {});
  assert.deepEqual(await hook("Stop", {}, { PBOT_SUBAGENT_RUN_ID: "managed" }), {});
});

test("plugin host registry supports registering new hosts without modifying runtime code", async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "pbot-custom-host-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const previousHome = process.env.HOME;
  process.env.HOME = join(workspace, "test-home");
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const customAdapter = {
    host: "custom-ide",
    nativeRootAgents: true,
    coordinatorPrompt: "plugin-coordinator.md",
    initCommandHint: "/pbot init",
    usage: "custom-ide init|status",
    async resolveRoot(cwd) { return realpath(cwd); },
    parseEvent(payload) {
      if (payload?.event === "start") return { kind: "inject-context", role: "coordinator", cwd: payload.cwd, raw: payload };
      return { kind: "ignore" };
    },
    formatPass() { return { ok: true }; },
    formatContext(_event, context) { return { injected: context.text, host: context.environment.host }; },
    formatDeny(_event, reason) { return { denied: reason }; },
  };
  registerPluginHost(customAdapter);
  t.after(() => pluginHosts.unregister("custom-ide"));

  assert.equal(pluginHosts.require("custom-ide"), customAdapter);
  assert.deepEqual(await pluginHook(customAdapter, { event: "start", cwd: workspace }), { ok: true });
  const initResult = await pluginCommand(customAdapter, ["init"], workspace);
  assert.equal(initResult.configuration.enabled, true);
  const started = await pluginHook(customAdapter, { event: "start", cwd: workspace });
  assert.equal(started.host, "custom-ide");
  assert.equal(typeof started.injected, "string");
});

test("Antigravity skips duplicate .agents/skills injection and honors optional feature toggles", async t => {
  const { pluginDir, workspace, hook } = await fixture(t);
  await mkdir(join(workspace, ".pbot"), { recursive: true });
  await mkdir(join(workspace, ".agents/skills/native-skill"), { recursive: true });
  await writeFile(join(workspace, ".agents/skills/native-skill/SKILL.md"), "---\nname: native-skill\ndescription: Native Antigravity skill\n---\nBody\n");
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  const historyHint = randomUUID();
  const duty = randomUUID();
  await writeWorkerTemplates(workspace, { review: { description: duty, create: { backend: "pi" } } });
  await writeFile(join(pluginDir, "resources/prompts/plugin-coordinator.md"), historyHint);

  const started = await hook("SessionStart");
  const message = started.injectSteps[0].systemMessage.systemMessage;
  assert.equal(message.includes("native-skill"), false);
  assert.ok(message.includes(historyHint));
  assert.equal(message.split(duty).length - 1, 1);

  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { history: false } }));
  const withoutHistory = await hook("SessionStart");
  assert.equal(withoutHistory.injectSteps[0].systemMessage.systemMessage.includes(historyHint), false);

  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { prompts: false, skills: false, mcp: false } }));
  assert.deepEqual(await hook("SessionStart"), {});
  // Managed .pbot/skills/ is indexed only when features.skills is true.
  await mkdir(join(workspace, ".pbot/skills/managed-skill"), { recursive: true });
  await writeFile(join(workspace, ".pbot/skills/managed-skill/SKILL.md"), "---\nname: managed-skill\ndescription: Managed pbot skill\n---\nBody\n");
  assert.deepEqual(await hook("SessionStart"), {});
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { prompts: false, skills: true } }));
  const skillsOnly = (await hook("SessionStart")).injectSteps[0].systemMessage.systemMessage;
  assert.ok(skillsOnly.includes(".pbot/skills/managed-skill/SKILL.md"));
  assert.ok(skillsOnly.includes("project-maintenance"));
  assert.equal(skillsOnly.includes("native-skill"), false);
});

test("Antigravity SessionStart injects a summary reminder when raw history is 7+ days old and unsummarized", async t => {
  const { workspace, hook } = await fixture(t);
  await mkdir(join(workspace, ".pbot"), { recursive: true });
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true }));

  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  await recordHistoryCapture(workspace, "antigravity", { kind: "input", sessionId: "agy-old-1", text: "十天前的对话", timestamp: tenDaysAgo });
  await recordHistoryCapture(workspace, "antigravity", { kind: "answer", sessionId: "agy-old-1", assistantText: "十天前的答复", completed: true, timestamp: tenDaysAgo });

  const started = await hook("SessionStart");
  const message = started.injectSteps[0].systemMessage.systemMessage;
  assert.ok(message.includes("/pbot history summary"));
  const environment = JSON.parse(message.slice(message.lastIndexOf("\n\n") + 2));
  assert.equal(environment.host, "antigravity");

  await runWorkspaceSummaries({ root: workspace, summarizer: async () => "已完成摘要。" });
  const afterSummary = await hook("SessionStart");
  const cleanMessage = afterSummary.injectSteps[0].systemMessage.systemMessage;
  assert.equal(cleanMessage.includes("/pbot history summary"), false);
});

test("project-installed Antigravity MCP binds its workspace without waiting for MCP client roots", async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "pbot-antigravity-project-mcp-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const pluginDir = join(workspace, ".agents", "plugins", "personal-bot");
  await cp(builtBundle, pluginDir, { recursive: true });
  const mcpEntry = join(pluginDir, "lib", "extension", "mcp.js");

  const startClient = (extraEnv = {}) => {
    const child = spawn(process.execPath, [mcpEntry], {
      cwd: pluginDir,
      env: { ...process.env, PBOT_HOST: "antigravity", PBOT_WORKSPACE_ROOT: "", ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new McpClient(child);
    t.after(() => client.close());
    return client;
  };

  // Disabled / uninitialized workspace still stays silent without client roots.
  const disabledClient = startClient();
  const disabledInit = await disabledClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
  assert.equal(disabledInit.result.instructions, "");
  assert.deepEqual((await disabledClient.request("tools/list")).result.tools, []);
  await disabledClient.close();

  // Enabled workspace exposes instructions and tools immediately even without capabilities.roots.
  await mkdir(join(workspace, ".pbot"), { recursive: true });
  await writeFile(join(workspace, ".pbot", "config.json"), JSON.stringify({ enabled: true }));
  const enabledClient = startClient();
  const enabledInit = await enabledClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
  assert.ok(enabledInit.result.instructions.length > 0);
  const tools = (await enabledClient.request("tools/list")).result.tools;
  const names = tools.map(tool => tool.name);
  assert.ok(names.includes("worker_create"));
  assert.ok(names.includes("shared_tool_call"));
  assert.ok(names.includes("history_search"));
  await enabledClient.close();

  // Explicit PBOT_WORKSPACE_ROOT overrides the inferred project plugin workspace.
  const otherWorkspace = await realpath(await mkdtemp(join(tmpdir(), "pbot-antigravity-override-")));
  t.after(() => rm(otherWorkspace, { recursive: true, force: true }));
  const overrideClient = startClient({ PBOT_WORKSPACE_ROOT: otherWorkspace });
  await overrideClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
  assert.deepEqual((await overrideClient.request("tools/list")).result.tools, []);
});
