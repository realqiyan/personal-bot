import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HostInstallerRegistry, listHostInstallers } from "../../dist/integrations/installation/installers/registry.js";
import { executeHostInstall, parseInstallArgs } from "../../dist/services/installation/install-service.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = resolve(repoRoot, "bin/pbot.mjs");

async function makeTempDir(prefix) {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function writeExecutable(dir, name, content) {
  const path = join(dir, name);
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
  return path;
}

test("parseInstallArgs parses host/all targets and rejects invalid inputs", () => {
  const hosts = ["pi", "dsh", "claude", "antigravity", "codex", "qoder"];
  assert.deepEqual(parseInstallArgs(["all"], hosts), { help: false, target: "all", json: false });
  assert.deepEqual(
    parseInstallArgs(["dsh", "--workspace", "/tmp/ws", "--scope", "local", "--dsh-profile", "custom", "--json"], hosts),
    { help: false, target: "dsh", workspace: "/tmp/ws", scope: "local", dshProfile: "custom", json: true },
  );
  assert.deepEqual(parseInstallArgs(["--help"], hosts), { help: true, json: false });
  assert.throws(() => parseInstallArgs([], hosts));
  assert.throws(() => parseInstallArgs(["unknown"], hosts));
  assert.throws(() => parseInstallArgs(["pi", "codex"], hosts));
  assert.throws(() => parseInstallArgs(["pi", "--scope", "global"], hosts));
  assert.throws(() => parseInstallArgs(["pi", "--unknown"], hosts));
});

test("HostInstallerRegistry registers built-in hosts and supports custom installers", async () => {
  const builtIns = listHostInstallers();
  for (const host of ["pi", "dsh", "claude", "antigravity", "codex", "qoder"]) {
    assert.ok(builtIns.includes(host), `missing built-in installer: ${host}`);
  }

  const registry = new HostInstallerRegistry();
  registry.register({
    host: "custom-host",
    async install() {
      return { host: "custom-host", state: "installed", detail: "custom installed" };
    },
  });
  registry.register({
    host: "failing-host",
    async install() {
      throw new Error("boom");
    },
  });

  const controller = new AbortController();
  const summary = await executeHostInstall({
    workspaceRoot: "/tmp/ws",
    target: "all",
    hosts: ["failing-host", "custom-host", "unregistered-host"],
    resolveInstaller: host => registry.get(host),
    createContext: (_host, explicit) => ({
      workspace: "/tmp/ws",
      packageRoot: repoRoot,
      explicit,
      env: process.env,
      signal: controller.signal,
      options: {},
      run: async () => "",
      findExecutable: async () => undefined,
    }),
    signal: controller.signal,
  });

  assert.equal(summary.ok, false);
  assert.equal(summary.results.length, 3);
  assert.equal(summary.results[0].state, "failed");
  assert.equal(summary.results[1].state, "installed");
  assert.equal(summary.results[2].state, "skipped");
});

test("pbot install <host> and pbot install all install at project scope and uninstall other scopes first", async () => {
  const home = await makeTempDir("pbot-install-home-");
  const workspace = await makeTempDir("pbot-install-ws-");
  const binDir = await makeTempDir("pbot-install-bin-");
  const logFile = join(home, "invocations.log");

  try {
    // Seed legacy user-scoped and local-scoped Pi installs to verify both are removed before reinstalling.
    const userPiManifest = join(home, ".pi", "agent", "npm", "node_modules", "personal-bot", "package.json");
    await mkdir(resolve(userPiManifest, ".."), { recursive: true });
    await writeFile(userPiManifest, JSON.stringify({ name: "personal-bot", version: "0.3.0" }), "utf8");
    const localPiManifest = join(workspace, ".pi", "npm", "node_modules", "personal-bot", "package.json");
    await mkdir(resolve(localPiManifest, ".."), { recursive: true });
    await writeFile(localPiManifest, JSON.stringify({ name: "personal-bot", version: "0.3.0" }), "utf8");

    const logger = `printf '%s\\n' "$0 $*" >> ${JSON.stringify(logFile)}`;
    await writeExecutable(binDir, "pi", `#!/bin/sh\n${logger}\nexit 0\n`);
    await writeExecutable(binDir, "dsh", `#!/bin/sh\n${logger}\nexit 0\n`);
    await writeExecutable(binDir, "claude", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"id":"personal-bot@personal-bot","version":"0.3.0","scope":"user"},{"id":"personal-bot@personal-bot","version":"0.3.0","scope":"project"},{"id":"personal-bot@personal-bot","version":"0.3.0","scope":"local"}]\\n'
fi
exit 0
`);
    await writeExecutable(binDir, "agy", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"name":"personal-bot","version":"0.3.0","enabled":true}]\\n'
fi
exit 0
`);
    await writeExecutable(binDir, "codex", `#!/bin/sh
${logger}
case "$1 $2 $3" in
  'plugin marketplace list') echo '{"marketplaces":[]}' ;;
  'plugin add personal-bot@personal-bot') echo '{"pluginId":"personal-bot@personal-bot","version":"0.3.1"}' ;;
esac
`);
    await writeExecutable(binDir, "qodercli", `#!/bin/sh
${logger}
case "$1 $2 $3" in
  'plugin marketplace list') echo '[]' ;;
  'plugin list --json') echo '[{"id":"personal-bot@personal-bot","version":"0.3.0","scope":"user"},{"id":"personal-bot@personal-bot","version":"0.3.0","scope":"project"},{"id":"personal-bot@personal-bot","version":"0.3.0","scope":"local"}]' ;;
  'plugin install personal-bot@personal-bot') echo '{"ok":true,"pluginId":"personal-bot@personal-bot","version":"0.3.1"}' ;;
esac
`);

    const env = {
      ...process.env,
      HOME: home,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };

    const allRun = spawnSync(
      process.execPath,
      [cliEntry, "install", "all", "--workspace", workspace, "--dsh-profile", "myprof", "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(allRun.status, 0, allRun.stderr + "\n" + allRun.stdout);
    const summary = JSON.parse(allRun.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.target, "all");
    const byHost = Object.fromEntries(summary.results.map(item => [item.host, item]));
    for (const host of ["pi", "dsh", "claude", "antigravity", "codex", "qoder"]) {
      assert.equal(byHost[host].state, "installed", `expected ${host} installed`);
    }
    assert.equal(byHost.dsh.scope, "profile:myprof");
    assert.equal(byHost.claude.scope, "project");
    assert.equal(byHost.qoder.scope, "project");
    assert.equal(byHost.pi.scope, "local");
    assert.equal(byHost.codex.scope, "project");
    assert.equal(byHost.antigravity.scope, "project");

    // Verify Antigravity shared bundle & project .agents/plugins.json (absolute path, never literal ~)
    const agyPluginsJson = JSON.parse(await readFile(join(workspace, ".agents", "plugins.json"), "utf8"));
    assert.deepEqual(agyPluginsJson.entries, [{ path: join(home, ".pbot", "antigravity", "plugins"), include_only: ["personal-bot"] }]);
    const sharedManifest = JSON.parse(await readFile(join(home, ".pbot", "antigravity", "plugins", "personal-bot", "plugin.json"), "utf8"));
    assert.equal(sharedManifest.name, "personal-bot");

    // Verify Codex user config disabled and project .codex/config.toml enabled
    assert.match(await readFile(join(home, ".codex", "config.toml"), "utf8"), /enabled = false/);
    assert.match(await readFile(join(workspace, ".codex", "config.toml"), "utf8"), /enabled = true/);

    const log = await readFile(logFile, "utf8");
    assert.match(log, /pi remove npm:personal-bot/);
    assert.match(log, /pi remove --local npm:personal-bot/);
    assert.match(log, /pi install --local npm:personal-bot/);
    assert.match(log, /dsh plugin --profile myprof add personal-bot@latest/);
    assert.match(log, /claude plugin uninstall personal-bot@personal-bot --scope user --keep-data/);
    assert.match(log, /claude plugin uninstall personal-bot@personal-bot --scope project --keep-data/);
    assert.match(log, /claude plugin uninstall personal-bot@personal-bot --scope local --keep-data/);
    assert.match(log, /claude plugin install personal-bot --marketplace realqiyan\/personal-bot --scope project --yes/);
    assert.match(log, /agy plugin uninstall personal-bot/);
    assert.match(log, /codex plugin marketplace add realqiyan\/personal-bot/);
    assert.match(log, /codex plugin add personal-bot@personal-bot/);
    assert.match(log, /qodercli plugin marketplace add realqiyan\/personal-bot --scope project/);
    assert.match(log, /qodercli plugin uninstall personal-bot@personal-bot --scope user --keep-data/);
    assert.match(log, /qodercli plugin uninstall personal-bot@personal-bot --scope project --keep-data/);
    assert.match(log, /qodercli plugin uninstall personal-bot@personal-bot --scope local --keep-data/);
    assert.match(log, /qodercli plugin install personal-bot@personal-bot --scope project --json/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});

test("pbot install all skips missing CLIs while explicit host install fails when CLI is missing", async () => {
  const home = await makeTempDir("pbot-install-miss-home-");
  const workspace = await makeTempDir("pbot-install-miss-ws-");
  const binDir = await makeTempDir("pbot-install-miss-bin-");

  try {
    await writeExecutable(binDir, "agy", `#!/bin/sh
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[]\\n'
fi
exit 0
`);
    const env = { ...process.env, HOME: home, PATH: binDir };

    // install all: agy installs, others skip, overall ok
    const allRun = spawnSync(
      process.execPath,
      [cliEntry, "install", "all", "--workspace", workspace, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(allRun.status, 0, allRun.stderr + "\n" + allRun.stdout);
    const allSummary = JSON.parse(allRun.stdout);
    assert.equal(allSummary.ok, true);
    const byHost = Object.fromEntries(allSummary.results.map(item => [item.host, item]));
    assert.equal(byHost.antigravity.state, "installed");
    assert.equal(byHost.pi.state, "skipped");
    assert.equal(byHost.claude.state, "skipped");

    // explicit install pi when pi is missing: fails with exit 1
    const piRun = spawnSync(
      process.execPath,
      [cliEntry, "install", "pi", "--workspace", workspace, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(piRun.status, 1);
    const piSummary = JSON.parse(piRun.stdout);
    assert.equal(piSummary.ok, false);
    assert.equal(piSummary.results[0].state, "failed");

    // removed commands fail cleanly
    for (const removed of ["setup", "install-antigravity"]) {
      const res = spawnSync(process.execPath, [cliEntry, removed], { env, encoding: "utf8" });
      assert.equal(res.status, 2);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});

test("failed Antigravity project install preserves existing user plugin, Codex preserves single-quoted TOML and 0600 mode, and Qoder registers project marketplace on second project", async () => {
  const { stat } = await import("node:fs/promises");
  const { setCodexPluginEnabled, readCodexPluginEnabled } = await import("../../dist/integrations/installation/codex-plugin.js");
  const home = await makeTempDir("pbot-safety-home-");
  const workspace = await makeTempDir("pbot-safety-ws-");
  const binDir = await makeTempDir("pbot-safety-bin-");
  const logFile = join(home, "invocations.log");

  try {
    // 1. Invalid .agents/plugins.json must fail BEFORE uninstalling user-scope Antigravity plugin.
    await mkdir(join(workspace, ".agents"), { recursive: true });
    await writeFile(join(workspace, ".agents", "plugins.json"), "{invalid json", "utf8");
    const logger = `printf '%s\\n' "$0 $*" >> ${JSON.stringify(logFile)}`;
    await writeExecutable(binDir, "agy", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"name":"personal-bot","version":"0.4.8","enabled":true}]\\n'
fi
exit 0
`);
    const env = { ...process.env, HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}` };
    const failedAgy = spawnSync(process.execPath, [cliEntry, "install", "antigravity", "--workspace", workspace, "--json"], { env, encoding: "utf8" });
    assert.equal(failedAgy.status, 1);
    const agyLog = await readFile(logFile, "utf8").catch(() => "");
    assert.doesNotMatch(agyLog, /agy plugin uninstall/);

    // 2. Codex TOML single-quoted header must be updated in place (no duplicate table) and preserve 0600 permissions.
    const tomlPath = join(home, ".codex", "config.toml");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(tomlPath, "[plugins.'personal-bot@personal-bot']\nenabled = true\n", { encoding: "utf8", mode: 0o600 });
    await chmod(tomlPath, 0o600);
    await setCodexPluginEnabled(tomlPath, false);
    const updatedToml = await readFile(tomlPath, "utf8");
    assert.equal(updatedToml.match(/personal-bot@personal-bot/g)?.length, 1);
    assert.equal(await readCodexPluginEnabled(tomlPath), false);
    assert.equal((await stat(tomlPath)).mode & 0o777, 0o600);

    // 3. Qoder second project still registers marketplace in project scope even when globally listed.
    await writeExecutable(binDir, "qodercli", `#!/bin/sh
${logger}
case "$1 $2 $3" in
  'plugin marketplace list') echo '[{"name":"personal-bot","source":{"repo":"realqiyan/personal-bot"}}]' ;;
  'plugin list --json') echo '[]' ;;
  'plugin install personal-bot@personal-bot') echo '{"ok":true,"pluginId":"personal-bot@personal-bot","version":"0.4.9"}' ;;
esac
`);
    const qoderRun = spawnSync(process.execPath, [cliEntry, "install", "qoder", "--workspace", workspace, "--json"], { env, encoding: "utf8" });
    assert.equal(qoderRun.status, 0, qoderRun.stderr + qoderRun.stdout);
    const qoderLog = await readFile(logFile, "utf8");
    assert.match(qoderLog, /qodercli plugin marketplace add realqiyan\/personal-bot --scope project/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});
