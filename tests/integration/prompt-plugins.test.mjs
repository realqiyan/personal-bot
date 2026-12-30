import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { MessageFiles } from "../../dist/storage/message-files.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { checkMessageMigrationNotice } from "../../dist/services/messages/message-migrate.js";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";
import { bundledSkills } from "../helpers/bundled-skills.mjs";

const bundle = "plugin";
const hookEvents = ["SessionStart", "Stop", "UserPromptSubmit"];
for (const host of ["codex", "qoder"]) {
  test(host + " installed hooks honor root opt-in, feature flags and main-session history", async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pbot host ")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await symlink(resolve("bin/pbot.mjs"), join(root, "pbot"));
    const installed = join(root, "installed $plugin");
    await cp(bundle, installed, { recursive: true });
    const rootVariable = host === "qoder" ? "QODER_PLUGIN_ROOT" : "PLUGIN_ROOT";
    const env = { HOME: root, PATH: root + ":" + process.env.PATH, [rootVariable]: installed, npm_config_offline: "true" };
    const hooks = JSON.parse(await readFile(join(installed, "hooks", `${host}.json`), "utf8")).hooks;
    assert.deepEqual(Object.keys(hooks).sort(), hookEvents);
    const session_id = "session-1";
    const run = (hook_event_name, fields = {}) => {
      const input = JSON.stringify({ cwd: workspace, hook_event_name, session_id, ...fields });
      const output = execFileSync("sh", ["-c", hooks[hook_event_name][0].hooks[0].command], {
        cwd: root, env, input, encoding: "utf8",
      });
      return JSON.parse(output);
    };
    // An enabled parent must not activate a nested workspace.
    execFileSync("pbot", ["plugin", host, "init"], { cwd: root, env });
    assert.deepEqual(run("SessionStart", { source: "startup" }), {});
    assert.deepEqual(run("UserPromptSubmit", { prompt: "inactive" }), {});
    const config = join(workspace, ".pbot/config.json");
    execFileSync("pbot", ["plugin", host, "init"], { cwd: workspace, env });
    if (host === "qoder") env.QODER_PROJECT_DIR = workspace;
    const hookCwd = host === "qoder" ? root : workspace;
    const role = "local-role-" + host;
    const duty = "template-duty-" + host;
    await writeWorkerTemplates(workspace, { review: { description: duty, create: { backend: "codex", workspace: "~/project" } } });
    await writeFile(join(workspace, "agents/coordinator.md"), role);
    const context = run("SessionStart", { cwd: hookCwd, source: "startup" }).hookSpecificOutput;
    assert.equal(context.hookEventName, "SessionStart");
    assert.equal(context.additionalContext.split(role).length - 1, 1);
    assert.equal(context.additionalContext.split(duty).length - 1, 1);
    assert.equal(context.additionalContext.includes("~/project"), false);
    const environment = JSON.parse(context.additionalContext.split("\n\n").at(-1));
    assert.equal(environment.host, host);
    assert.equal(environment.workspaceRoot, workspace);
    const skillPath = resolve(environment.resourceRoot, "skills/project-maintenance/SKILL.md");
    assert.ok((await stat(skillPath)).isFile());
    assert.ok(context.additionalContext.includes(skillPath));
    assert.deepEqual(run("UserPromptSubmit", { cwd: hookCwd, prompt: "input" }), {});
    assert.deepEqual(run("Stop", { last_assistant_message: "answer" }), {});
    assert.deepEqual(run("UserPromptSubmit", { cwd: hookCwd, prompt: "follow up" }), {});
    assert.deepEqual(run("Stop", { last_assistant_message: "second answer" }), {});
    assert.deepEqual(run("SessionStart", { agent_id: "native" }), {});
    assert.deepEqual(run("UserPromptSubmit", { agent_id: "native", prompt: "ignore" }), {});
    await mkdir(join(workspace, ".pbot/history/raw"), { recursive: true });
    await writeFile(join(workspace, ".pbot/history/raw/legacy-notice.json"), JSON.stringify({
      host,
      id: "legacy-notice",
      sessionId: "legacy",
      name: "",
      exchanges: [{
        id: "legacy-notice:0:e1",
        entryIds: ["e1"],
        text: "用户：\nlegacy",
        from: "2026-11-10T08:00:00.000Z",
        to: "2026-11-10T08:00:00.000Z",
        completed: false,
      }],
      branches: [["legacy-notice:0:e1"]],
    }));
    const notices = run("SessionStart", { cwd: hookCwd, source: "startup", session_id: "next" }).hookSpecificOutput;
    assert.equal(notices.hookEventName, "SessionStart");
    const migration = checkMessageMigrationNotice(workspace);
    assert.ok(notices.additionalContext.includes(migration));
    assert.ok(notices.additionalContext.includes(skillPath));
    assert.ok(notices.additionalContext.includes(role));
    for (const source of ["resume", "compact"]) {
      const refreshed = run("SessionStart", { cwd: hookCwd, source }).hookSpecificOutput;
      assert.equal(refreshed.hookEventName, "SessionStart");
      assert.ok(refreshed.additionalContext.includes(skillPath));
      assert.ok(refreshed.additionalContext.includes(role));
      assert.ok(!refreshed.additionalContext.includes(migration));
    }
    assert.deepEqual(run("UserPromptSubmit", { cwd: hookCwd, session_id: "next", prompt: "next" }), {});
    env.PBOT_SUBAGENT_RUN_ID = "managed";
    assert.deepEqual(run("SessionStart"), {});
    assert.deepEqual(run("UserPromptSubmit", { prompt: "ignore" }), {});
    delete env.PBOT_SUBAGENT_RUN_ID;
    await writeFile(config, JSON.stringify({ enabled: true, features: { prompts: false, skills: false } }));
    const messageOnly = run("SessionStart", { cwd: hookCwd }).hookSpecificOutput.additionalContext;
    assert.ok(messageOnly.includes(migration));
    assert.ok(!messageOnly.includes(role));
    assert.ok(!messageOnly.includes(duty));
    assert.ok(!messageOnly.includes(skillPath));
    await writeFile(config, JSON.stringify({ enabled: true, features: { skills: false, messages: false } }));
    const promptsOnly = run("SessionStart", { source: "clear" }).hookSpecificOutput.additionalContext;
    assert.ok(promptsOnly.includes(role));
    assert.ok(promptsOnly.includes(duty));
    assert.ok(!promptsOnly.includes(skillPath));
    assert.deepEqual(run("UserPromptSubmit", { prompt: "ignore" }), {});
    await writeFile(config, JSON.stringify({ enabled: true, features: { workers: false } }));
    const withoutWorkers = run("SessionStart", { source: "clear" }).hookSpecificOutput.additionalContext;
    assert.ok(withoutWorkers.includes(role));
    assert.ok(!withoutWorkers.includes(duty));
    assert.ok(withoutWorkers.includes(resolve(environment.resourceRoot, "skills/design-discussion/SKILL.md")));
    await writeFile(config, JSON.stringify({ enabled: true, features: { skills: false, prompts: false, messages: false, mcp: false, search: false } }));
    assert.deepEqual(run("SessionStart"), {});
    assert.deepEqual(run("UserPromptSubmit", { prompt: "ignore" }), {});
    const archive = new MessageFiles(join(workspace, ".pbot/messages"), host).list().find(item => item.sessionId === session_id);
    assert.equal(archive.host, host);
    assert.equal(archive.sessionId, session_id);
    assert.equal(archive.exchanges.length, 2);
    assert.ok(archive.exchanges.every(exchange => exchange.completed));
    assert.deepEqual(archive.exchanges[0].inputs, ["input"]);
    assert.equal(archive.exchanges[0].assistant, "answer");
    assert.deepEqual(archive.exchanges[1].inputs, ["follow up"]);
    assert.equal(archive.exchanges[1].assistant, "second answer");

    // Offline disabled workspace hook returns {} cleanly without invoking pbot or npx.
    const disabledWs = join(root, "disabled-offline");
    await mkdir(disabledWs);
    const offlineEnv = { HOME: root, PATH: dirname(process.execPath) + ":/usr/bin:/bin", [rootVariable]: installed, npm_config_offline: "true", npm_config_cache: join(root, "empty-npm-cache") };
    const offlineOut = execFileSync("sh", ["-c", hooks.SessionStart[0].hooks[0].command], {
      cwd: disabledWs, env: offlineEnv, input: JSON.stringify({ cwd: disabledWs, hook_event_name: "SessionStart", source: "startup" }), encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(offlineOut), {});

    const { pbot } = JSON.parse(await readFile(join(installed, "mcp", `${host}.json`), "utf8")).mcpServers;
    assert.equal(pbot.env.PBOT_HOST, host);
    env.CLAUDE_PROJECT_DIR = root;
    const mcp = (method, params) => JSON.parse(execFileSync(pbot.command, pbot.args, {
      input: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) + "\n",
      cwd: host === "qoder" ? root : workspace, env: { ...env, ...pbot.env }, encoding: "utf8",
    })).result;
    const tools = mcp("tools/list", {}).tools.map(tool => tool.name);
    assert.deepEqual(tools.sort(), ["worker_close", "worker_create", "worker_discover", "worker_result", "worker_send", "worker_reply"].sort());
    assert.equal(mcp("tools/call", { name: "workspace_search", arguments: {} }).isError, true);
    if (host === "qoder") {
      // Without QODER_PROJECT_DIR/PBOT_WORKSPACE_ROOT/QODER_CLI, Qoder MCP (e.g. Desktop) must not fall back to cwd; it requires roots/list.
      const unboundEnv = { ...env, ...pbot.env };
      delete unboundEnv.QODER_PROJECT_DIR;
      delete unboundEnv.PBOT_WORKSPACE_ROOT;
      delete unboundEnv.QODER_CLI;
      const unboundTools = JSON.parse(execFileSync(pbot.command, pbot.args, {
        input: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list", params: {} }) + "\n",
        cwd: workspace, env: unboundEnv, encoding: "utf8",
      })).result.tools;
      assert.deepEqual(unboundTools, []);

      // Qoder CLI sets QODER_CLI=1 and launches plugin MCP with cwd at the session workspace.
      const qoderCliEnv = { ...unboundEnv, QODER_CLI: "1" };
      const cliTools = JSON.parse(execFileSync(pbot.command, pbot.args, {
        input: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list", params: {} }) + "\n",
        cwd: workspace, env: qoderCliEnv, encoding: "utf8",
      })).result.tools.map(tool => tool.name);
      assert.deepEqual(cliTools.sort(), ["worker_close", "worker_create", "worker_discover", "worker_result", "worker_send", "worker_reply"].sort());
      const cliDisabledTools = JSON.parse(execFileSync(pbot.command, pbot.args, {
        input: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list", params: {} }) + "\n",
        cwd: disabledWs, env: qoderCliEnv, encoding: "utf8",
      })).result.tools;
      assert.deepEqual(cliDisabledTools, []);
    }
    await writeFile(config, '{"enabled":false}');
    assert.deepEqual(mcp("tools/list", {}).tools, []);
    assert.equal(mcp("initialize", {}).instructions, "");
    assert.equal(mcp("tools/call", { name: "worker_discover", arguments: { target: "templates", workspace: root } }).isError, true);
  });
}

test("parallel Codex hook processes archive all twelve sessions", async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "pbot-codex-parallel-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const cli = resolve("bin/pbot.mjs");
  const options = { cwd: workspace, env: { HOME: workspace, PATH: process.env.PATH } };
  const exec = promisify(execFile);
  await exec(process.execPath, [cli, "plugin", "codex", "init"], options);
  const sessions = Array.from({ length: 12 }, (_, i) => "session-" + i);
  await Promise.all(sessions.map(session_id => {
    const hook = exec(process.execPath, [cli, "plugin", "codex", "hook"], options);
    hook.child.stdin.end(JSON.stringify({
      cwd: workspace, hook_event_name: "UserPromptSubmit", session_id, prompt: session_id,
    }));
    return hook;
  }));
  const files = new MessageFiles(join(workspace, ".pbot/messages"), "codex");
  assert.deepEqual(files.list("codex").map(archive => [archive.sessionId, archive.exchanges[0].inputs]).sort(),
    sessions.map(id => [id, [id]]).sort());
});

test("Codex messages correlate interrupted, attachment-only and steered turns across hook processes", async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "pbot codex turns ")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const cli = resolve("bin/pbot.mjs");
  const options = { cwd: workspace, env: { HOME: workspace, PATH: process.env.PATH } };
  execFileSync(cli, ["plugin", "codex", "init"], options);
  const hook = (hook_event_name, turn_id, fields) => execFileSync(cli, ["plugin", "codex", "hook"], {
    ...options, input: JSON.stringify({ cwd: workspace, session_id: "conversation", hook_event_name, turn_id, ...fields }),
  });
  hook("UserPromptSubmit", "first", { prompt: "interrupted" });
  hook("UserPromptSubmit", "image", { prompt: "" });
  hook("UserPromptSubmit", "steered", { prompt: "question" });
  hook("UserPromptSubmit", "steered", { prompt: "clarification" });
  hook("Stop", "image", { last_assistant_message: "image answer" });
  hook("Stop", "steered", { last_assistant_message: "combined answer" });
  const files = new MessageFiles(join(workspace, ".pbot/messages"), "codex");
  const [archive] = files.list();
  assert.deepEqual(archive.exchanges.map(item => item.completed), [false, true, true]);
  assert.equal(archive.exchanges[0].assistant, undefined);
  assert.deepEqual(archive.exchanges[0].inputs, ["interrupted"]);
  assert.equal(archive.exchanges[1].assistant, "image answer");
  assert.deepEqual(archive.exchanges[2].inputs, ["question", "clarification"]);
  assert.equal(archive.exchanges[2].assistant, "combined answer");
  hook("Stop", "image", { last_assistant_message: "image answer" });
  assert.deepEqual(files.list(), [archive]);
});

test("Qoder's repository marketplace and desktop ZIP carry the same native plugin", async t => {
  const root = await mkdtemp(join(tmpdir(), "pbot qoder distribution "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const market = JSON.parse(await readFile(".qoder-plugin/marketplace.json", "utf8"));
  const directory = resolve(market.plugins[0].source);
  const workspaceManifest = JSON.parse(await readFile(".qoder-plugin/plugin.json", "utf8"));
  assert.equal(resolve(workspaceManifest.skills), join(directory, "skills"));
  assert.equal(resolve(workspaceManifest.hooks), join(directory, "hooks/qoder.json"));
  assert.equal(resolve(workspaceManifest.mcpServers), join(directory, "mcp/qoder.json"));
  await cp("package.json", join(root, "package.json"));
  await cp("scripts/pack-qoder.sh", join(root, "scripts/pack-qoder.sh"));
  await cp(directory, join(root, market.plugins[0].source), { recursive: true });
  const minimumFile = join(root, "plugin/min-cli-version");
  const minimum = await readFile(minimumFile, "utf8");
  const pack = () => execFileSync("npm", ["run", "--silent", "pack:qoder"], { cwd: root });
  // ZIP stores timestamps with two-second precision; equal-sized releases may have the same timestamp.
  for (const value of [minimum.replace(/\d/g, "9"), minimum]) {
    await writeFile(minimumFile, value);
    await utimes(minimumFile, 1700000000, 1700000000);
    pack();
  }
  const extracted = join(root, "import");
  execFileSync("unzip", ["-q", join(root, "lib/personal-bot-qoder.zip"), "-d", extracted]);
  assert.equal(await readFile(join(extracted, "min-cli-version"), "utf8"), minimum);
  const manifest = JSON.parse(await readFile(join(extracted, ".qoder-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.name, market.plugins[0].name);
  assert.equal(manifest.version, workspaceManifest.version);
  for (const name of bundledSkills) {
    const entry = join(manifest.skills, name, "SKILL.md");
    assert.equal(await readFile(join(extracted, entry), "utf8"), await readFile(join(directory, entry), "utf8"));
  }
  const { mcpServers } = JSON.parse(await readFile(join(extracted, manifest.mcpServers), "utf8"));
  assert.equal(mcpServers.pbot.env.PBOT_HOST, "qoder");
  const { hooks } = JSON.parse(await readFile(join(extracted, manifest.hooks), "utf8"));
  assert.deepEqual(Object.keys(hooks).sort(), hookEvents);
  // Run the same declarations as a repository plugin and a standalone desktop import.
  await cp("bin/pbot.sh", join(root, "bin/pbot.sh"));
  await symlink(resolve("bin/pbot.mjs"), join(root, "bin/pbot"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  for (const pluginRoot of [root, extracted]) {
    const env = { HOME: root, PATH: join(root, "bin") + ":" + process.env.PATH, QODER_PLUGIN_ROOT: pluginRoot, npm_config_offline: "true" };
    const run = (command, args, input) => JSON.parse(execFileSync(command, args, {
      cwd: workspace, env: { ...env, ...mcpServers.pbot.env }, input: JSON.stringify(input) + "\n", encoding: "utf8",
    }));
    assert.deepEqual(run("sh", ["-c", hooks.SessionStart[0].hooks[0].command], {
      hook_event_name: "SessionStart", cwd: workspace, source: "startup",
    }), {});
    const mcp = mcpServers.pbot;
    const response = run(mcp.command, mcp.args, {
      jsonrpc: "2.0", id: 1, method: "initialize", params: {},
    });
    assert.equal(response.result.serverInfo.name, "personal-bot");
    assert.equal(response.result.instructions, "");
  }
});

for (const [host, executable] of [["codex", "codex"], ["qoder", "qodercli"]]) {
  test(host + " native installer discovers the generated plugin", async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pbot native plugin ")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace");
    const cliBin = join(root, "bin");
    await mkdir(workspace);
    await mkdir(cliBin);
    await symlink(resolve("bin/pbot.mjs"), join(cliBin, "pbot"));
    const env = { PATH: cliBin + ":" + process.env.PATH, npm_config_offline: "true", HOME: root, CODEX_HOME: join(root, "codex") };
    const run = args => execFileSync(executable, args, { env, cwd: workspace, encoding: "utf8", timeout: 30000 });
    if (host === "codex") await mkdir(env.CODEX_HOME);
    try { run(["--version"]); }
    catch (error) {
      if (error.code === "ENOENT") return t.skip(executable + " is not installed");
      throw error;
    }
    if (host === "codex") {
      const repo = join(root, "local marketplace");
      for (const file of [".agents/plugins/marketplace.json", "plugin"]) {
        await cp(resolve(file), join(repo, file), { recursive: true });
      }
      const manifestPath = join(repo, "plugin/.codex-plugin/plugin.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      await writeFile(join(cliBin, "npm"), `#!/bin/sh\nif [ "$1" = "view" ]; then printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(manifest.version)}; exit 0; fi\nexit 1\n`);
      await import("node:fs/promises").then(({ chmod }) => chmod(join(cliBin, "npm"), 0o755));
      await writeFile(manifestPath, JSON.stringify({ ...manifest, version: "0.1.0" }));
      run(["plugin", "marketplace", "add", repo]);
      const pbot = args => JSON.parse(execFileSync(resolve("bin/pbot.mjs"), [...args, "--json"], {
        cwd: workspace, env, encoding: "utf8",
      })).results[0];
      assert.equal(pbot(["install", "codex"]).version, "0.1.0");
      const upgrade = () => pbot(["upgrade", "--hosts", "codex"]);
      assert.throws(upgrade, error => {
        const summary = JSON.parse(error.stdout);
        assert.equal(summary.ok, false);
        assert.equal(summary.results[0].state, "failed");
        assert.equal(summary.results[0].version, "0.1.0");
        return error.status === 1;
      });
      await writeFile(manifestPath, JSON.stringify(manifest));
      assert.equal(upgrade().state, "updated");
      const { installed: [installed] } = JSON.parse(run(["plugin", "list", "-m", "personal-bot", "--json"]));
      assert.equal(installed.pluginId, "personal-bot@personal-bot");
      assert.equal(installed.marketplaceSource.source, repo);
      assert.equal(installed.version, manifest.version);
      assert.equal(installed.enabled, false);
      assert.match(await readFile(join(workspace, ".codex/config.toml"), "utf8"), /enabled = true/);
      // Trust workspace in temp CODEX_HOME so project config activates MCP only in this workspace.
      const userConfigPath = join(env.CODEX_HOME, "config.toml");
      await writeFile(userConfigPath, await readFile(userConfigPath, "utf8") + `\n[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`);
      const server = JSON.parse(run(["mcp", "list", "--json"])).find(item => item.name === "pbot");
      assert.equal(server.enabled, true);
      assert.equal(server.transport.env.PBOT_HOST, host);
      const prompt = run(["debug", "prompt-input", "probe"]);
      assert.ok(!prompt.includes("personal-bot:pbot:"));
      const forwarded = JSON.parse(run(["-c", 'mcp_servers.pbot.command="pbot"', "-c", 'mcp_servers.pbot.args=["mcp"]',
        "-c", 'mcp_servers.pbot.env.PBOT_HOST="codex"', "-c", 'mcp_servers.pbot.env_vars=["PBOT_TEST_LABEL"]',
        "mcp", "list", "--json"])).find(item => item.name === "pbot");
      assert.deepEqual(forwarded.transport.env_vars, ["PBOT_TEST_LABEL"]);
    } else {
      const args = ["plugin"];
      const directory = resolve(bundle);
      const { report } = JSON.parse(run([...args, "validate", "--strict", "--json", directory]));
      assert.equal(report.valid, true);
      assert.deepEqual(report.resources.agents, []);
      assert.deepEqual(report.resources.skills.map(skill => skill.name).sort(), bundledSkills);
      const repo = join(root, "repo");
      for (const path of [".claude-plugin", ".qoder-plugin", "plugin"]) {
        await cp(resolve(path), join(repo, path), { recursive: true });
      }
      const native = JSON.parse(run([...args, "validate", "--strict", "--json", repo])).report;
      assert.equal(native.target.manifestPath, ".qoder-plugin/plugin.json");
      assert.deepEqual(native.resources.skills.map(skill => skill.name).sort(), bundledSkills);
      // Install an older catalog entry to exercise project-scope upgrades and cross-scope cleanup through the real CLI.
      const manifestPath = join(repo, "plugin/.qoder-plugin/plugin.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      await writeFile(join(cliBin, "npm"), `#!/bin/sh\nif [ "$1" = "view" ]; then printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(manifest.version)}; exit 0; fi\nexit 1\n`);
      await import("node:fs/promises").then(({ chmod }) => chmod(join(cliBin, "npm"), 0o755));
      await writeFile(manifestPath, JSON.stringify({ ...manifest, version: "0.1.0" }));
      run([...args, "marketplace", "add", repo, "--scope", "user"]);
      const id = "personal-bot@personal-bot";
      const pbot = (args, cwd = workspace, status = 0) => {
        const result = spawnSync(resolve("bin/pbot.mjs"), [...args, "--json"], { env, cwd, encoding: "utf8", timeout: 90_000 });
        assert.equal(result.status, status, result.stderr + result.stdout);
        return JSON.parse(result.stdout).results[0];
      };
      const other = join(root, "other");
      await mkdir(other);
      const projectPlugin = args => execFileSync(executable, ["plugin", ...args], { env, cwd: other });
      projectPlugin(["install", id, "--scope", "project"]);
      const unrelated = pbot(["update", "--hosts", "qoder"]);
      assert.equal(unrelated.state, "skipped");
      assert.equal(unrelated.version, undefined);
      projectPlugin(["uninstall", id, "--scope", "project", "--keep-data"]);
      // Pre-install at user scope to verify pbot install qoder uninstalls user scope and installs project scope.
      run([...args, "install", id, "--scope", "user"]);
      const installed = pbot(["install", "qoder"]);
      assert.equal(installed.version, "0.1.0");
      assert.equal(installed.scope, "project");
      const update = (status = 0) => pbot(["update", "--hosts", "qoder"], workspace, status);
      const list = () => JSON.parse(run([...args, "list", "--json"]));
      const pending = update(1);
      assert.equal(pending.state, "failed");
      assert.equal(pending.version, "0.1.0");
      await writeFile(manifestPath, JSON.stringify(manifest));
      const updated = update();
      assert.equal(updated.state, "updated");
      assert.equal(updated.version, manifest.version);
      const [plugin, ...others] = list();
      assert.deepEqual(others, []);
      assert.equal(plugin.id, id);
      assert.equal(plugin.scope, "project");
      assert.equal(plugin.enabled, true);
      assert.deepEqual(plugin.resources.skills.map(skill => skill.name).sort(), bundledSkills);
      assert.deepEqual(plugin.resources.hooks.map(item => item.event).sort(), hookEvents);
      assert.ok(plugin.resources.mcpServers.some(item => item.name === "pbot" && item.type === "stdio"));
    }
  });
}
