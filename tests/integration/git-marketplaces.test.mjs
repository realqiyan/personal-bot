import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";
import { McpClient } from "../helpers/mcp-client.mjs";

const id = "personal-bot@personal-bot";
const cli = resolve("bin/pbot.mjs");
const { version } = JSON.parse(await readFile("package.json", "utf8"));

test("Codex can load inline plugin settings after both project and user installation", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-codex-inline-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const env = { HOME: root, CODEX_HOME: join(root, "codex"), PATH: process.env.PATH };
  await mkdir(join(workspace, ".codex"), { recursive: true });
  await mkdir(env.CODEX_HOME);
  const run = (command, args) => execFileSync(command, args, { cwd: workspace, env, encoding: "utf8", timeout: 30_000 });
  try { run("codex", ["--version"]); }
  catch (error) {
    if (error.code === "ENOENT") return t.skip("codex is not installed");
    throw error;
  }
  await writeFile(join(env.CODEX_HOME, "config.toml"), `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`);
  run("codex", ["plugin", "marketplace", "add", resolve(".")]);
  const file = join(workspace, ".codex/config.toml");
  const neighbor = '"another@local" = { enabled = false } # keep this setting';
  await writeFile(file, `[plugins]\n"${id}" = { enabled = false }\n${neighbor}\n`);
  const list = () => JSON.parse(run("codex", ["plugin", "list", "--marketplace", "personal-bot", "--json"]));
  const install = scope => JSON.parse(run(process.execPath, [cli, "install", "codex", "--scope", scope, "--json"]));
  list();
  assert.equal(install("project").ok, true);
  assert.equal(list().installed.find(plugin => plugin.pluginId === id)?.enabled, true);
  assert.equal(install("user").ok, true);
  assert.equal(list().installed.find(plugin => plugin.pluginId === id)?.enabled, true);
  const contents = await readFile(file, "utf8");
  assert.ok(contents.includes(neighbor));
  assert.ok(!contents.includes(id));

  // A project may disable a plugin while retaining its user-level installation.
  await writeFile(file, `[plugins."${id}"]\nenabled = false\n`);
  assert.equal(list().installed.find(plugin => plugin.pluginId === id)?.enabled, false);
  const bin = join(root, "doctor-bin");
  await mkdir(bin);
  await symlink(process.execPath, join(bin, "node"));
  await symlink(run("which", ["codex"]).trim(), join(bin, "codex"));
  const invoke = args => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], {
    cwd: workspace, env: { ...env, PATH: bin + ":/usr/bin:/bin" }, encoding: "utf8", timeout: 30_000,
  }));
  const doctor = invoke(["doctor"]).hosts.find(item => item.host === "codex");
  assert.equal(doctor.state, "not-installed");
  const update = ["upgrade", "--hosts", "codex", "--version", version];
  assert.equal(invoke(update).results[0].state, "skipped");
  assert.equal(list().installed.find(plugin => plugin.pluginId === id)?.enabled, false);
  assert.equal(invoke([...update, "--scope", "user"]).results[0].state, "updated");
  assert.equal(list().installed.find(plugin => plugin.pluginId === id)?.enabled, true);
});

for (const host of ["claude", "codex", "qoder"]) {
  test(host + " installs the native plugin from a clean Git checkout", async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pbot Git market ")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repo = join(root, "upstream"), workspace = join(root, "workspace");
    const cliBin = join(root, "bin");
    const env = {
      HOME: root, PATH: cliBin + ":" + process.env.PATH, CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
      GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
      npm_config_offline: "true", npm_config_cache: join(root, "npm-cache"),
    };
    await mkdir(workspace);
    await mkdir(env.CODEX_HOME);
    await mkdir(cliBin);
    await symlink(cli, join(cliBin, "pbot"));
    const run = (command, args, options = {}) => execFileSync(command, args, {
      cwd: workspace, env, encoding: "utf8", timeout: 90_000, ...options,
    });
    const executable = host === "qoder" ? "qodercli" : host;
    const nativePlugin = (...args) => run(executable, ["plugin", ...args]);
    try { run(executable, ["--version"]); }
    catch (error) {
      if (error.code === "ENOENT") return t.skip(host + " is not installed");
      throw error;
    }
    for (const path of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json", ".qoder-plugin/marketplace.json", "plugin"]) {
      await cp(path, join(repo, path), { recursive: true });
    }
    const git = args => run("git", args, { cwd: repo });
    git(["init", "-q", "-b", "main"]);
    // Keep the production GitHub selector and route the actual git clone to this fixture.
    const redirect = "url." + pathToFileURL(repo).href + ".insteadOf";
    for (const url of ["git@github.com:realqiyan/personal-bot", "https://github.com/realqiyan/personal-bot"]) {
      git(["config", "--global", "--add", redirect, url + ".git"]);
      git(["config", "--global", "--add", redirect, url]);
    }
    const commit = message => {
      git(["add", "."]);
      git(["-c", "user.name=Test", "-c", "user.email=pbot@example.test", "commit", "-qm", message]);
    };
    const manifestPath = join(repo, `plugin/.${host}-plugin/plugin.json`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const marketPath = join(repo, ".claude-plugin/marketplace.json");
    const market = JSON.parse(await readFile(marketPath, "utf8"));
    const publishPlugin = async release => {
      await writeFile(manifestPath, JSON.stringify({ ...manifest, version: release }));
      if (host === "claude") {
        market.plugins[0].version = release;
        await writeFile(marketPath, JSON.stringify(market));
      }
      commit("publish plugin " + release);
    };
    await publishPlugin("0.1.0");
    const pbot = args => JSON.parse(run(cli, [...args, "--json"])).results[0];
    const installed = pbot(["install", host]);
    assert.equal(installed.state, "installed");
    if (host === "qoder") {
      assert.equal(installed.scope, "project");
      assert.equal(installed.version, "0.1.0");
      const [market] = JSON.parse(nativePlugin("marketplace", "list", "--json"));
      assert.equal(market.name, "personal-bot");
      assert.equal(market.source.repo, "realqiyan/personal-bot");
    }
    const upgrade = () => pbot(["update", "--hosts", host, "--version", version]);
    assert.throws(upgrade, error => {
      const summary = JSON.parse(error.stdout);
      assert.equal(summary.ok, false);
      assert.equal(summary.results[0].state, "failed");
      assert.equal(summary.results[0].version, "0.1.0");
      return error.status === 1;
    });
    await publishPlugin("0.2.0");
    assert.throws(() => pbot(["update", "--hosts", host, "--version", "0.1.1"]), error => {
      const summary = JSON.parse(error.stdout);
      assert.equal(summary.results[0].state, "failed");
      assert.equal(summary.results[0].previousVersion, "0.1.0");
      assert.equal(summary.results[0].version, "0.2.0");
      return error.status === 1;
    });
    await publishPlugin(version);
    // The market is ahead of npm. An unpinned update must use the selected npm release.
    let npmVersion = "0.2.0";
    const registry = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ name: "personal-bot", "dist-tags": { latest: npmVersion }, versions: {
        [npmVersion]: { name: "personal-bot", version: npmVersion, engines: { node: "*" } },
      } }));
    });
    await new Promise((resolve, reject) => { registry.once("error", reject); registry.listen(0, "127.0.0.1", resolve); });
    t.after(() => registry.close());
    const defaultUpdate = env => promisify(execFile)(cli, ["update", "--hosts", host, "--json"], { cwd: workspace, env, timeout: 90_000 });
    const online = { ...env, npm_config_offline: "false", npm_config_registry: `http://127.0.0.1:${registry.address().port}/` };
    await assert.rejects(defaultUpdate(online), error => {
      const summary = JSON.parse(error.stdout);
      assert.equal(summary.targetVersion, npmVersion);
      assert.equal(summary.cli.state, "failed");
      assert.equal(summary.results[0].state, "up-to-date");
      assert.equal(summary.results[0].version, npmVersion);
      return error.code === 1;
    });
    npmVersion = version;
    const summary = JSON.parse((await defaultUpdate({ ...online, npm_config_cache: join(root, "release-cache") })).stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.targetVersion, npmVersion);
    const [updated] = summary.results;
    assert.equal(updated.state, "updated");
    assert.equal(updated.previousVersion, "0.2.0");
    assert.equal(updated.version, version);
    assert.equal(upgrade().state, "up-to-date");
    // An unavailable target leaves the installed plugin alone.
    await assert.rejects(defaultUpdate({ ...env, npm_config_cache: join(root, "empty-cache") }), error => {
      const partial = JSON.parse(error.stdout);
      assert.equal(partial.targetVersion, null);
      assert.equal(partial.cli.state, "failed");
      assert.equal(partial.results[0].state, "skipped");
      return error.code === 1;
    });
    if (host === "codex") {
      assert.equal(installed.version, "0.1.0");
      const { installed: [plugin, ...others] } = JSON.parse(run(host, ["plugin", "list", "-m", "personal-bot", "--json"]));
      assert.deepEqual(others, []);
      assert.equal(plugin.pluginId, id);
      assert.equal(plugin.version, version);
      assert.equal(plugin.marketplaceSource.sourceType, "git");

      // Uninstall a retired npm-hosted marketplace, even if the npm update removed its directory.
      nativePlugin("remove", id);
      nativePlugin("marketplace", "remove", "personal-bot");
      const legacy = join(root, "old npm package", "lib/codex-marketplace");
      const market = ".agents/plugins/marketplace.json";
      await cp(join(repo, "plugin"), join(legacy, "plugin"), { recursive: true });
      await mkdir(join(legacy, ".agents/plugins"), { recursive: true });
      await writeFile(join(legacy, market), JSON.stringify({ ...JSON.parse(await readFile(join(repo, market))), name: "pbot-local" }));
      nativePlugin("marketplace", "add", legacy);
      nativePlugin("add", "personal-bot@pbot-local");
      await rm(legacy, { recursive: true });
      nativePlugin("remove", "personal-bot@pbot-local");
      nativePlugin("marketplace", "remove", "pbot-local");
      assert.equal(pbot(["install", host]).state, "installed");
      const reinstalled = JSON.parse(nativePlugin("list", "--json")).installed;
      assert.deepEqual(reinstalled.map(p => [p.pluginId, p.enabled, p.marketplaceSource.sourceType]), [[id, false, "git"]]);
      assert.match(await readFile(join(workspace, ".codex/config.toml"), "utf8"), /enabled = true/);
      return;
    }

    const plugin = JSON.parse(nativePlugin("list", "--json")).find(item => item.id === id);
    assert.equal(plugin.version, version);
    assert.equal(plugin.scope, "project");
    if (host === "qoder") {
      assert.equal(plugin.enabled, true);
      const names = ["project-maintenance", "provider-connections", "workspace-maintenance"];
      assert.deepEqual(plugin.resources.skills.map(skill => skill.name).sort(), names);

      const nativeSkill = join(workspace, ".agents/skills/local-check/SKILL.md");
      await mkdir(join(nativeSkill, ".."), { recursive: true });
      await writeFile(nativeSkill, "---\nname: local-check\ndescription: Inspect local files\n---\nInspect this project.\n");
      const catalog = run(executable, ["skills", "list"]);
      assert.ok(catalog.includes(nativeSkill));
      for (const name of names) assert.ok(catalog.includes("personal-bot:" + name), name);
      run(cli, ["init"]);
      const template = "installed-qoder-" + version;
      await writeWorkerTemplates(workspace, { reviewer: { description: template, create: { backend: "pi" } } });
      const hookEnv = { ...env, QODER_PROJECT_DIR: workspace, QODER_PLUGIN_ROOT: plugin.installPath };
      const installedManifest = JSON.parse(await readFile(join(plugin.installPath, ".qoder-plugin/plugin.json"), "utf8"));
      const { hooks } = JSON.parse(await readFile(join(plugin.installPath, installedManifest.hooks), "utf8"));
      for (const skills of [true, false]) {
        await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { skills } }));
        const start = JSON.parse(run("sh", ["-c", hooks.SessionStart[0].hooks[0].command], { cwd: root, env: hookEnv,
          input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: workspace }) }));
        const text = start.hookSpecificOutput.additionalContext;
        assert.ok(text.includes(template));
        for (const name of names) {
          assert.equal(text.includes(resolve("resources/skills", name, "SKILL.md")), skills);
        }
      }
      const { mcpServers: { pbot: server } } = JSON.parse(await readFile(join(plugin.installPath, installedManifest.mcpServers), "utf8"));
      const client = new McpClient(spawn(server.command, server.args, { cwd: root, env: { ...hookEnv, ...server.env } }));
      try {
        const hello = await client.request("initialize", { capabilities: {} });
        assert.equal(hello.result.serverInfo.version, version);
        const { data, isError } = await client.call("worker_discover", { target: "templates" });
        assert.equal(isError, false);
        assert.equal(data.templates[0].description, template);
      } finally { await client.close(); }
      return;
    }
    assert.equal(plugin.enabled, true);
    const native = (command, input) => JSON.parse(run(command.command, command.args.map(arg => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin.installPath)), {
      env: { ...env, ...command.env }, input: JSON.stringify(input) + "\n",
    }));
    const { hooks } = JSON.parse(await readFile(join(plugin.installPath, "hooks/hooks.json"), "utf8"));
    assert.equal(hooks.PreToolUse, undefined);
    assert.equal(hooks.UserPromptExpansion, undefined);
    const start = { hook_event_name: "SessionStart", source: "startup", cwd: workspace };
    assert.deepEqual(native(hooks.SessionStart[0].hooks[0], start), {});
    run("sh", [join(plugin.installPath, "bin/pbot.sh"), "plugin", "claude", "init"]);
    assert.equal(native(hooks.SessionStart[0].hooks[0], start).hookSpecificOutput.hookEventName, "SessionStart");
    const tools = native(plugin.mcpServers.pbot, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }).result.tools;
    assert.ok(tools.some(tool => tool.name === "worker_create"));

    // Exercise the real npx fallback offline with the release already available to npm.
    const bin = join(root, "npx-bin"), modules = join(workspace, "node_modules");
    await mkdir(bin);
    await mkdir(join(modules, ".bin"), { recursive: true });
    await symlink(process.execPath, join(bin, "node"));
    await symlink(run("which", ["dirname"]).trim(), join(bin, "dirname"));
    await symlink(run("which", ["npx"]).trim(), join(bin, "npx"));
    await symlink("/bin/sh", join(bin, "sh"));
    await writeFile(join(workspace, "package.json"), JSON.stringify({ private: true, dependencies: { "personal-bot": version } }));
    await symlink(resolve("."), join(modules, "personal-bot"));
    await symlink(cli, join(modules, ".bin/pbot"));
    const launchedVersion = () => run("/bin/sh", [join(plugin.installPath, "bin/pbot.sh"), "--version"], {
      env: { ...env, PATH: bin },
    }).trim();
    assert.equal(launchedVersion(), version);

    // A local CLI that supports version checks can still be too old for the plugin's hooks.
    const local = join(root, "local-cli");
    await cp(cli, join(local, "bin/pbot.mjs"));
    await cp("lib/extension/cli.js", join(local, "lib/extension/cli.js"));
    await symlink(join(local, "bin/pbot.mjs"), join(bin, "pbot"));
    const older = "0.3.9";
    await writeFile(join(local, "package.json"), JSON.stringify({ name: "personal-bot", type: "module", version: older }));
    assert.equal(run("pbot", ["--version"], { env: { ...env, PATH: bin } }).trim(), older);
    assert.equal(launchedVersion(), version);
    const staleWorkspace = join(root, "stale-workspace");
    await mkdir(join(staleWorkspace, "node_modules/.bin"), { recursive: true });
    await writeFile(join(staleWorkspace, "package.json"), JSON.stringify({ dependencies: { "personal-bot": older } }));
    await symlink(local, join(staleWorkspace, "node_modules/personal-bot"));
    await symlink(join(local, "bin/pbot.mjs"), join(staleWorkspace, "node_modules/.bin/pbot"));
    assert.throws(() => run("/bin/sh", [join(plugin.installPath, "bin/pbot.sh"), "--version"], {
      cwd: staleWorkspace, env: { ...env, PATH: bin, npm_config_cache: join(root, "stale-cache") }, stdio: "pipe",
    }), error => error.status === 1 && error.stdout.trim() !== older);

    const compatibleWorkspace = join(root, "compatible");
    await mkdir(join(compatibleWorkspace, ".pbot"), { recursive: true });
    await writeFile(join(compatibleWorkspace, ".pbot/config.json"), JSON.stringify({ enabled: true }));
    await writeFile(join(local, "package.json"), JSON.stringify({ name: "personal-bot", type: "module", version }));
    const compatible = JSON.parse(run("/bin/sh", [join(plugin.installPath, "bin/pbot.sh"), "status", "--json"], {
      cwd: compatibleWorkspace, env: { ...env, PATH: bin },
    }));
    assert.equal(compatible.version, version);
  });
}
