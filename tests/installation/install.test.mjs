import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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

test("Codex plugin edits address the same setting in inline, dotted and table TOML", async t => {
  const { codexPluginId: id, readCodexPluginEnabled, setCodexPluginEnabled, removeCodexPluginSection }
    = await import("../../dist/integrations/installation/codex-plugin.js");
  const root = await makeTempDir("pbot-codex-toml-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "config.toml");
  const unrelated = 'model = "example" # keep this comment\r\n';
  const sibling = '"other@market"';
  for (const entries of [
    `plugins = { "${id}" = { enabled = false }, ${sibling} = { enabled = true } }`,
    `plugins."${id}".enabled = false\r\nplugins.${sibling}.enabled = true`,
    `[plugins]\r\n'${id}' = { enabled = false }\r\n${sibling} = { enabled = true }`,
    `[plugins.'${id}']\r\nenabled = false\r\n[plugins.${sibling}]\r\nenabled = true`,
  ]) {
    await writeFile(path, unrelated + entries + "\r\n");
    assert.equal(await readCodexPluginEnabled(path), false);
    await setCodexPluginEnabled(path, true);
    const updated = await readFile(path, "utf8");
    assert.ok(updated.startsWith(unrelated));
    assert.equal(await readCodexPluginEnabled(path), true);
    await setCodexPluginEnabled(path, true);
    assert.equal(await readFile(path, "utf8"), updated);
    assert.equal(await removeCodexPluginSection(path), true);
    assert.equal(await readCodexPluginEnabled(path), undefined);
    assert.equal(await readCodexPluginEnabled(path, "other@market"), true);
    assert.equal(await removeCodexPluginSection(path), false);
    assert.ok((await readFile(path, "utf8")).startsWith(unrelated));
  }
  const invalid = `[plugins]\n"${id}" = { enabled = true }\n"${id}" = { enabled = false }\n`;
  await writeFile(path, invalid);
  await assert.rejects(setCodexPluginEnabled(path, false));
  assert.equal(await readFile(path, "utf8"), invalid);
});

test("Pi doctor reads the package registered by a local directory install", async t => {
  const root = await makeTempDir("pbot-pi-doctor-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), bin = join(root, "bin");
  await mkdir(join(workspace, ".pi"), { recursive: true });
  await mkdir(bin);
  const which = spawnSync("which", ["pi"], { encoding: "utf8" });
  if (which.status !== 0) return t.skip("pi is not installed");
  await symlink(which.stdout.trim(), join(bin, "pi"));
  await symlink(process.execPath, join(bin, "node"));
  const env = { HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"), PI_OFFLINE: "1", PATH: bin + ":/usr/bin:/bin" };
  const run = (command, args, expected = 0) => {
    const result = spawnSync(command, args, { cwd: workspace, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    return result.stdout;
  };
  await symlink(repoRoot, join(root, "extension"));
  run("pi", ["install", join(root, "extension")]);
  assert.ok(run("pi", ["list"]).includes("extension"));
  await writeFile(join(workspace, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:personal-bot-helper"] }));
  const report = JSON.parse(run(process.execPath, [cliEntry, "doctor", "--json"]));
  const pi = report.hosts.find(item => item.host === "pi");
  assert.equal(pi.state, "ok");
  assert.equal(pi.version, report.cliVersion);
  assert.equal(pi.scope, "user");

  // A directory installation stays at the version supplied by its owner.
  const directory = join(root, "older-extension");
  await mkdir(directory);
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "personal-bot", version: "0.1.0" }));
  run("pi", ["remove", join(root, "extension")]);
  run("pi", ["install", directory]);
  const settings = join(env.PI_CODING_AGENT_DIR, "settings.json");
  const before = await readFile(settings, "utf8");
  await writeFile(join(bin, "npm"), `#!/bin/sh\nif [ "$1" = "view" ]; then printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(report.cliVersion)}; exit 0; fi\nexit 1\n`);
  await chmod(join(bin, "npm"), 0o755);
  const result = JSON.parse(run(process.execPath, [cliEntry, "upgrade", "--hosts", "pi", "--json"], 1));
  assert.equal(result.ok, false);
  assert.equal(result.results[0].state, "skipped");
  assert.equal(result.results[0].version, "0.1.0");
  assert.equal(await readFile(settings, "utf8"), before);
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

    // Verify Antigravity project plugin bundle inside <workspace>/.agents/plugins/personal-bot (no external plugins.json entry)
    await assert.rejects(readFile(join(workspace, ".agents", "plugins.json"), "utf8"), { code: "ENOENT" });
    const projectManifest = JSON.parse(await readFile(join(workspace, ".agents", "plugins", "personal-bot", "plugin.json"), "utf8"));
    assert.equal(projectManifest.name, "personal-bot");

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
