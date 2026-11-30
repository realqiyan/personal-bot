import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { packageVersion, releaseLine } from "../../dist/common/version.js";

test("bundled release comes from the manifest", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(packageVersion, manifest.version);
});

test("subagent release compatibility follows the pre-1.0 minor and stable major", () => {
  for (const version of ["0.6.0", "0.6.1", "0.6.10-beta.1+build"]) assert.equal(releaseLine(version), "0.6");
  assert.equal(releaseLine("0.7.0"), "0.7");
  for (const version of ["1.0.0", "1.1.0", "1.42.3"]) assert.equal(releaseLine(version), "1");
  assert.equal(releaseLine("2.0.0"), "2");
  for (const version of ["1", "1.0", "01.0.0", "v1.0.0", "1.0.0/extra"]) assert.throws(() => releaseLine(version));
});

test("the root release script synchronizes Git plugins and the npm lockfile in a checkout without dependencies", async t => {
  const root = await mkdtemp(join(tmpdir(), "pbot-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ["bump-version.mjs", "package.json", "npm-shrinkwrap.json", ".claude-plugin", "plugin"]) {
    await cp(path, join(root, path), { recursive: true });
  }
  const run = arg => execFileSync(process.execPath, [join(root, "bump-version.mjs"), arg], { cwd: root, stdio: "pipe" });
  const read = async path => JSON.parse(await readFile(join(root, path), "utf8"));
  const launchFiles = ["hooks/hooks.json", "hooks/codex.json", "hooks/qoder.json", "bin/pbot.sh", ".mcp.json"];
  const launchContents = () => Promise.all(launchFiles.map(path => readFile(join(root, "plugin", path), "utf8")));
  const initialLaunchers = await launchContents();
  const [major, minor, patch] = packageVersion.split(".").map(Number);
  const explicit = `${major + 1}.0.1`;
  for (const [arg, expected] of [["patch", `${major}.${minor}.${patch + 1}`], ["minor", `${major}.${minor + 1}.0`], ["major", `${major + 1}.0.0`], [explicit, explicit]]) {
    run(arg);
    run("--check");
    const lock = await read("npm-shrinkwrap.json");
    assert.equal(lock.version, expected);
    assert.equal(lock.packages[""].version, expected);
    const pkg = await read("package.json");
    assert.equal(pkg.version, expected);
    assert.equal(pkg.config.pluginVersion, expected);
    assert.equal(pkg.config.pluginMinCliVersion, expected);
    for (const host of ["claude", "codex", "qoder"]) {
      for (const prefix of ["", "plugin/"]) {
        assert.equal((await read(`${prefix}.${host}-plugin/plugin.json`)).version, expected);
      }
    }
    assert.equal((await read(".claude-plugin/marketplace.json")).plugins[0].version, expected);
    assert.equal((await readFile(join(root, "plugin/min-cli-version"), "utf8")).trim(), expected);
    for (const host of ["codex", "qoder"]) {
      assert.equal((await read(`plugin/mcp/${host}.json`)).mcpServers.pbot.env.PBOT_PLUGIN_VERSION, expected);
    }
  }
  const manifest = await read("package.json");
  const codex = (await read("plugin/mcp/codex.json")).mcpServers.pbot;
  const { tool_timeout_sec, ...shared } = codex;
  assert.equal(tool_timeout_sec, 86_400);
  const stale = { ...manifest, config: { ...manifest.config, pluginVersion: packageVersion, pluginMinCliVersion: packageVersion } };
  await writeFile(join(root, "package.json"), JSON.stringify(stale, null, 2) + "\n");
  assert.throws(() => run("--check"));
  run("--sync");
  run("--plugin");
  run("--check");
  assert.deepEqual(await read("package.json"), manifest);
  assert.deepEqual(await launchContents(), initialLaunchers);
  for (const host of ["codex", "qoder"]) {
    assert.deepEqual((await read(`plugin/mcp/${host}.json`)).mcpServers.pbot, {
      ...(host === "codex" ? codex : shared), env: { PBOT_HOST: host, PBOT_PLUGIN_VERSION: manifest.version },
    });
  }
  // The Git plugin advanced while npm and the installed CLI still serve the previous release.
  const bin = join(root, "bin"), cwd = join(root, "workspace");
  await mkdir(bin);
  await mkdir(cwd);
  await symlink(resolve("bin/pbot.mjs"), join(bin, "pbot"));
  const pluginRoot = join(root, "plugin");
  const env = { HOME: root, PATH: [bin, process.env.PATH].join(delimiter), PLUGIN_ROOT: pluginRoot, QODER_PLUGIN_ROOT: pluginRoot,
    npm_config_cache: join(root, "empty-cache"), npm_config_offline: "true" };
  const start = JSON.stringify({ hook_event_name: "SessionStart", cwd });
  // Disabled workspace hooks must pass through locally without invoking an old CLI or npx.
  const claudeHook = (await read("plugin/hooks/hooks.json")).hooks.SessionStart[0].hooks[0];
  assert.deepEqual(JSON.parse(execFileSync("sh", claudeHook.args.map(arg => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot)), {
    cwd, env, input: start, stdio: "pipe", encoding: "utf8",
  })), {});
  await mkdir(join(cwd, ".pbot"), { recursive: true });
  await writeFile(join(cwd, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  const rejectsOldCli = (args, input, extraEnv = {}, diagnostic = manifest.version) => assert.throws(() => execFileSync("sh", args, {
    cwd, env: { ...env, ...extraEnv }, input, stdio: "pipe", encoding: "utf8",
  }), error => error.status === 1 && error.stdout === "" && error.stderr.includes(diagnostic));
  for (const host of ["codex", "qoder"]) {
    const { hooks } = await read(`plugin/hooks/${host}.json`);
    rejectsOldCli(["-c", hooks.SessionStart[0].hooks[0].command], start);
  }
  rejectsOldCli(claudeHook.args.map(arg => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot)), start);
  for (const path of ["plugin/.mcp.json", "plugin/mcp/codex.json", "plugin/mcp/qoder.json"]) {
    const mcp = (await read(path)).mcpServers.pbot;
    const args = mcp.args.map(arg => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot));
    rejectsOldCli(args, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n", mcp.env);
  }
  await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true }));
  rejectsOldCli(claudeHook.args.map(arg => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot)), start, {}, "ENOTCACHED");
  for (const arg of ["latest", "invalid", packageVersion]) assert.throws(() => run(arg));
  assert.deepEqual((await read("package.json")).version, manifest.version);
  for (const host of ["codex", "qoder"]) {
    const path = `plugin/mcp/${host}.json`;
    const expected = await read(path);
    await writeFile(join(root, path), "{}");
    assert.throws(() => run("--check"));
    assert.deepEqual(await read(path), {});
    run("--sync");
    assert.deepEqual(await read(path), expected);
    run("--check");
  }
});
