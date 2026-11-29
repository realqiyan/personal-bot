import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  for (const path of ["bump-version.mjs", "package.json", "npm-shrinkwrap.json", ".claude-plugin"]) {
    await cp(path, join(root, path), { recursive: true });
  }
  const run = arg => execFileSync(process.execPath, [join(root, "bump-version.mjs"), arg], { cwd: root, stdio: "pipe" });
  const read = async path => JSON.parse(await readFile(join(root, path), "utf8"));
  const [major, minor, patch] = packageVersion.split(".").map(Number);
  const { pluginVersion: initialShell, pluginMinCliVersion } = (await read("package.json")).config;
  for (const [arg, expected] of [["patch", `${major}.${minor}.${patch + 1}`], ["minor", `${major}.${minor + 1}.0`], ["major", `${major + 1}.0.0`]]) {
    run(arg);
    run("--check");
    const lock = await read("npm-shrinkwrap.json");
    assert.equal(lock.version, expected);
    assert.equal(lock.packages[""].version, expected);
    assert.equal((await read("package.json")).version, expected);
    // Thin-shell Git plugins stay stable across runtime bumps until --plugin is run.
    for (const host of ["claude", "codex", "qoder"]) {
      for (const prefix of ["", "plugin/"]) {
        assert.equal((await read(`${prefix}.${host}-plugin/plugin.json`)).version, initialShell);
      }
    }
    assert.equal((await read(".claude-plugin/marketplace.json")).plugins[0].version, initialShell);
    assert.equal((await read("plugin/mcp/qoder.json")).mcpServers.pbot.env.PBOT_PLUGIN_VERSION, pluginMinCliVersion);
  }
  const manifest = await read("package.json");
  run("--plugin");
  run("--check");
  for (const host of ["claude", "codex", "qoder"]) {
    assert.equal((await read(`plugin/.${host}-plugin/plugin.json`)).version, manifest.version);
  }
  assert.equal((await read(".claude-plugin/marketplace.json")).plugins[0].version, manifest.version);
  for (const arg of ["latest", "invalid", packageVersion]) assert.throws(() => run(arg));
  assert.deepEqual((await read("package.json")).version, manifest.version);
  await writeFile(join(root, "plugin/mcp/codex.json"), "{}");
  assert.throws(() => run("--check"));
  assert.deepEqual(await read("plugin/mcp/codex.json"), {});
  run("--sync");
  run("--check");
});
