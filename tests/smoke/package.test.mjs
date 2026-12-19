import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, constants, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { lt } from "semver";
import { packageRoot, rpcWorkspace } from "../helpers/pi-rpc.mjs";

const exec = promisify(execFile);

test("each development build gives its CLI and bundled plugins the same timestamped version", async t => {
  const { temp, root: workspace } = await rpcWorkspace(t);
  const manifestAt = async path => JSON.parse(await readFile(path, "utf8"));
  const base = (await manifestAt(join(packageRoot, "package.json"))).version;
  // The suite already built lib. Run the actual packer offline against those artifacts.
  const env = { HOME: temp, PATH: [join(packageRoot, "node_modules/.bin"), process.env.PATH].join(delimiter),
    npm_config_offline: "true", npm_config_ignore_scripts: "true" };
  const pack = async destination => {
    await mkdir(destination);
    const { stdout } = await exec(process.execPath, [join(packageRoot, "scripts/pack-dev.mjs"), destination], { env });
    const filename = stdout.trim();
    await exec("tar", ["-xzf", join(destination, filename), "-C", destination]);
    const packed = join(destination, "package");
    const { version, config } = await manifestAt(join(packed, "package.json"));
    assert.equal(filename, `personal-bot-${version}.tgz`);
    assert.equal(version.split("-")[0], base);
    assert.match(version, /-dev\.\d{8}T\d{6}$/);
    assert.equal(config.pluginVersion, version);
    assert.equal(config.pluginMinCliVersion, version);
    return { packed, version };
  };
  const previous = await pack(join(temp, "first"));
  // Compare builds from different UTC seconds.
  await delay(1000);
  const { packed, version } = await pack(join(temp, "second"));
  assert.ok(lt(base + "-dev", previous.version));
  assert.ok(lt(previous.version, version));
  assert.ok(lt(version, base));
  for (const path of ["lib/antigravity-plugin/plugin.json", "lib/antigravity-plugin/package.json",
    ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".qoder-plugin/plugin.json",
    "plugin/.claude-plugin/plugin.json", "plugin/.codex-plugin/plugin.json", "plugin/.qoder-plugin/plugin.json"]) {
    assert.equal((await manifestAt(join(packed, path))).version, version);
  }
  assert.equal((await manifestAt(join(packed, ".claude-plugin/marketplace.json"))).plugins[0].version, version);
  for (const host of ["codex", "qoder"]) {
    const mcp = await manifestAt(join(packed, `plugin/mcp/${host}.json`));
    assert.equal(mcp.mcpServers.pbot.env.PBOT_PLUGIN_VERSION, version);
  }
  assert.equal((await readFile(join(packed, "plugin/min-cli-version"), "utf8")).trim(), version);
  const cli = join(packed, "bin/pbot.mjs");
  assert.equal((await exec(process.execPath, [cli, "--version"])).stdout.trim(), version);
  const update = async args => JSON.parse((await exec(process.execPath, [cli, "update", "--hosts", "pi", "--json", ...args],
    { cwd: workspace, env })).stdout);
  const development = await update([]);
  assert.equal(development.targetVersion, version);
  assert.equal(development.cli.state, "up-to-date");
  assert.equal(development.results[0].state, "skipped");
  assert.equal(development.ok, true);
  await exec("pi", ["install", "npm:personal-bot@" + pathToFileURL(previous.packed).href], { cwd: workspace, env });
  const upgraded = await update(["--scope", "user"]);
  assert.equal(upgraded.results[0].state, "updated");
  assert.equal(upgraded.results[0].previousVersion, previous.version);
  assert.equal(upgraded.results[0].version, version);
  const refreshed = await update(["--scope", "user", "--force-plugins"]);
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.results[0].state, "updated");
  assert.equal(refreshed.results[0].version, version);
  await exec(process.execPath, [cli, "--at-least", version]);
  await assert.rejects(exec(process.execPath, [cli, "--at-least", base]), { code: 1 });
  assert.equal((await manifestAt(join(packageRoot, "package.json"))).version, base);
  await exec(process.execPath, [join(packageRoot, "bump-version.mjs"), "--check"]);
});

test("smoke: loading the source package enables Personal Bot without creating workspace files", { timeout: 30_000 }, async t => {
  const workspace = await rpcWorkspace(t);
  const pi = await workspace.start();
  const { commands } = await pi.request("get_commands");
  assert.ok(commands.some(command => command.name === "pbot"));
  const resources = await pi.inspect();
  assert.ok(resources.tools.includes("mcp__pbot__workspace_search"));
  assert.equal(resources.tools.some(name => name.startsWith("pbot_")), false);
  assert.ok(resources.skills.length > 0);
  await pi.command("/pbot status");
  await pi.command("/pbot upgrade");
  assert.deepEqual(await readdir(workspace.root), [".pbot"]);
  assert.ok(!pi.records.some(record => record.type === "extension_error"));
  assert.deepEqual(await pi.stop(), { code: 0, signal: null });
});

test("smoke: obsolete state cannot block Personal Bot and preparation preserves historical files", { timeout: 30_000 }, async t => {
  const workspace = await rpcWorkspace(t), internal = join(workspace.root, ".legacy");
  await mkdir(internal);
  const value = JSON.stringify({ format: "legacy/1", status: "pending" });
  const records = Buffer.from([0, 255, 17, 42]);
  await writeFile(join(internal, "workspace.json"), value);
  await writeFile(join(internal, "records.bin"), records);
  const pi = await workspace.start();
  assert.ok((await pi.inspect()).tools.includes("mcp__pbot__workspace_search"));
  await pi.command("/pbot upgrade");
  await pi.command("/pbot init");
  assert.equal(await readFile(join(internal, "workspace.json"), "utf8"), value);
  assert.deepEqual(await readFile(join(internal, "records.bin")), records);
  assert.deepEqual((await readdir(internal)).sort(), ["records.bin", "workspace.json"]);
  assert.deepEqual(await pi.stop(), { code: 0, signal: null });
});

test("smoke: packed sources load tools and the standalone CLI without dist or initialization", { timeout: 60_000 }, async t => {
  const workspace = await rpcWorkspace(t);
  const { temp } = workspace;
  const { stdout } = await exec("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", temp], {
    cwd: packageRoot, timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: temp, LANG: "C.UTF-8", npm_config_cache: join(temp, "cache") },
  });
  const [{ filename }] = JSON.parse(stdout);
  await exec("tar", ["-xzf", join(temp, filename), "-C", temp], { timeout: 10_000 });
  const packed = join(temp, "package");
  await access(join(packed, "bin/pbot.mjs"), constants.X_OK);
  await access(join(packed, "bin/pbot-pi-acp.mjs"), constants.X_OK);
  assert.ok((await readFile(join(packed, "lib/common/yaml.js"), "utf8")).length > 0);
  assert.ok((await readFile(join(packed, "lib/common/js-yaml.LICENSE"), "utf8")).includes("MIT"));
  assert.deepEqual(await readdir(workspace.root), [".pbot"]);
  await assert.rejects(readdir(join(packed, "node_modules")), { code: "ENOENT" });
  const manifest = JSON.parse(await readFile(join(packed, "package.json"), "utf8"));
  await access(join(packed, "AGENTS.md"));
  const cli = (...args) => exec(process.execPath, [join(packed, "bin/pbot.mjs"), ...args], {
    cwd: workspace.root, env: { HOME: temp, PATH: "/usr/bin:/bin", npm_config_offline: "true" },
  });
  assert.equal((await cli("--version")).stdout.trim(), manifest.version);
  for (const minimum of ["0.0.0", manifest.version, manifest.version + "-rc.1", manifest.version + "+build"]) {
    assert.equal((await cli("--at-least", minimum)).stdout, "");
  }
  const newer = `${Number(manifest.version.split(".")[0]) + 1}.0.0`;
  await assert.rejects(cli("--at-least", newer), { code: 1, stderr: "" });
  await assert.rejects(cli("--at-least", "invalid"), error => error.code === 1 && error.stderr.includes("--at-least"));
  assert.equal(manifest.bin.pbot, "./bin/pbot.mjs");
  await assert.rejects(readdir(join(packed, "dist")), { code: "ENOENT" });
  // Supply the locked Pi SDK only for the remaining host checks.
  await symlink(join(packageRoot, "node_modules"), join(packed, "node_modules"), "dir");
  const pi = await workspace.start(packed);
  const resources = await pi.inspect();
  assert.ok(resources.tools.includes("mcp__pbot__workspace_search"));
  assert.ok(resources.tools.includes("mcp__pbot__workspace_thread"));
  assert.ok(resources.skills.length > 0);
  assert.equal((await pi.driver("context")).environment.workspaceRoot, workspace.root);
  assert.deepEqual(await readdir(workspace.root), [".pbot"]);
  const emptySearch = JSON.parse((await pi.execute("mcp__pbot__workspace_search", {})).content[0].text);
  assert.equal(emptySearch.docs.total, 0);
  assert.equal(emptySearch.conversations.totalSessions, 0);
  assert.ok(!pi.records.some(record => record.type === "extension_error"));
  assert.deepEqual(await pi.stop(), { code: 0, signal: null });
});
