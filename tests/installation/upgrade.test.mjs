import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HostUpgraderRegistry, listHostUpgraders } from "../../dist/integrations/installation/upgraders/registry.js";
import { executeWorkspaceUpgrade, parseUpgradeArgs } from "../../dist/services/installation/upgrade-service.js";

import { installPluginTestCli } from "../helpers/npm-plugin-cli.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliEntry = resolve(repoRoot, "bin/pbot.mjs");
const { version: currentVersion } = JSON.parse(await readFile(resolve(repoRoot, "package.json"), "utf8"));

async function makeTempDir(prefix) {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function writeExecutable(dir, name, content) {
  const path = join(dir, name);
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
  return path;
}

test("parseUpgradeArgs parses flags and rejects invalid inputs", () => {
  assert.deepEqual(parseUpgradeArgs([]), { help: false, forcePlugins: false, json: false });
  assert.deepEqual(
    parseUpgradeArgs(["--workspace", "/tmp/ws", "--hosts", "claude,codex,claude", "--dsh-profile", "pbot", "--force-plugins", "--json"]),
    { help: false, workspace: "/tmp/ws", hosts: ["claude", "codex"], dshProfile: "pbot", forcePlugins: true, json: true },
  );
  assert.deepEqual(parseUpgradeArgs(["--help"]), { help: true, forcePlugins: false, json: false });
  assert.throws(() => parseUpgradeArgs(["--version", "0.3.3"]), /不支持的参数：--version/);
  assert.throws(() => parseUpgradeArgs(["--version=0.3.3"]), /不支持的参数：--version=0\.3\.3/);
  assert.throws(() => parseUpgradeArgs(["--unknown"]), /不支持的参数：--unknown/);
});

test("HostUpgraderRegistry isolates hosts and supports custom upgrader extension without modifying core orchestration", async () => {
  const builtIns = listHostUpgraders();
  for (const host of ["pi", "claude", "antigravity", "codex", "qoder", "dsh"]) {
    assert.ok(builtIns.includes(host), `missing built-in upgrader: ${host}`);
  }

  const registry = new HostUpgraderRegistry();
  registry.register({
    host: "custom-host",
    async upgrade(ctx) {
      return { host: "custom-host", state: "updated", version: ctx.targetVersion, detail: "custom upgraded" };
    },
  });
  registry.register({
    host: "failing-host",
    async upgrade() {
      throw new Error("boom");
    },
  });

  const controller = new AbortController();
  const summary = await executeWorkspaceUpgrade({
    workspaceRoot: "/tmp/ws",
    targetVersion: "0.3.3",
    cli: { state: "up-to-date", previousVersion: "0.3.3", version: "0.3.3", detail: "ok" },
    targets: [
      { host: "failing-host" },
      { host: "custom-host" },
      { host: "unregistered-host" },
    ],
    resolveUpgrader: host => registry.get(host),
    createContext: () => ({
      workspace: "/tmp/ws",
      targetVersion: "0.3.3",
      packageRoot: repoRoot,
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
  assert.equal(summary.results[1].state, "updated");
  assert.equal(summary.results[1].version, "0.3.3");
  assert.equal(summary.results[2].state, "skipped");
});

test("pbot update discovers installed hosts and reports versions that did not reach the target", async () => {
  const home = await makeTempDir("pbot-upgrade-home-");
  const workspace = await makeTempDir("pbot-upgrade-ws-");
  const binDir = await makeTempDir("pbot-upgrade-bin-");
  const logFile = join(home, "invocations.log");

  try {
    await mkdir(join(workspace, ".pbot"), { recursive: true });
    await writeFile(join(workspace, ".pbot", "config.json"), JSON.stringify({ enabled: true }), "utf8");

    // Project-scoped Pi installation at older version + project Codex & Qoder at current version
    const piManifest = join(workspace, ".pi", "npm", "node_modules", "personal-bot", "package.json");
    await mkdir(resolve(piManifest, ".."), { recursive: true });
    await writeFile(piManifest, JSON.stringify({ name: "personal-bot", version: "0.3.1" }), "utf8");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), '[plugins."personal-bot@personal-bot"]\nenabled = false\n', "utf8");
    await mkdir(join(workspace, ".codex"), { recursive: true });
    await writeFile(join(workspace, ".codex", "config.toml"), '[plugins."personal-bot@personal-bot"]\nenabled = true\n', "utf8");

    const logger = `printf '%s\\n' "$0 $*" >> ${JSON.stringify(logFile)}`;
    await writeExecutable(binDir, "claude", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"id":"personal-bot@personal-bot","version":"0.3.1","scope":"project"}]\\n'
  exit 0
fi
exit 0
`);
    await writeExecutable(binDir, "agy", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"name":"personal-bot","version":"0.3.1","enabled":true}]\\n'
  exit 0
fi
exit 0
`);
    await writeExecutable(binDir, "codex", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '{"installed":[{"pluginId":"personal-bot@personal-bot","version":"%s","installed":true,"enabled":false}]}\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 0
`);
    await writeExecutable(binDir, "qodercli", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"id":"personal-bot@personal-bot","name":"personal-bot","version":"%s","scope":"project"}]\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 0
`);
    await writeExecutable(binDir, "pi", `#!/bin/sh\n${logger}\nexit 0\n`);
    await writeExecutable(binDir, "dsh", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$4" = "list" ]; then
  printf '[{"name":"dsh-profile-pbot","dependencies":{"personal-bot":{"version":"0.3.1"}}}]\\n'
  exit 0
fi
exit 0
`);

    await writeExecutable(binDir, "npm", `#!/bin/sh
if [ "$1" = "view" ]; then
  printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 1
`);

    const env = {
      ...process.env,
      HOME: home,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };

    const npmCli = await installPluginTestCli(home, "antigravity-plugin");
    const upgradeRun = spawnSync(
      process.execPath,
      [npmCli, "update", "--workspace", workspace, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(upgradeRun.status, 1, upgradeRun.stderr + "\n" + upgradeRun.stdout);
    const summary = JSON.parse(upgradeRun.stdout);
    assert.equal(summary.ok, false);
    assert.equal(summary.targetVersion, currentVersion);
    assert.equal(summary.cli.state, "up-to-date");

    const byHost = Object.fromEntries(summary.results.map(item => [item.host, item]));
    assert.equal(byHost.claude.state, "failed");
    assert.equal(byHost.claude.version, "0.3.1");
    assert.equal(byHost.claude.scope, "project");
    assert.equal(byHost.antigravity.state, "updated");
    assert.equal(byHost.antigravity.version, currentVersion);
    assert.equal(byHost.antigravity.scope, "project");
    assert.equal(byHost.codex.state, "up-to-date");
    assert.equal(byHost.codex.scope, "project");
    assert.equal(byHost.qoder.state, "up-to-date");
    assert.equal(byHost.qoder.scope, "project");
    assert.equal(byHost.pi.state, "failed");
    assert.equal(byHost.pi.version, "0.3.1");
    assert.equal(byHost.pi.scope, "local");
    assert.equal(byHost.dsh.state, "failed");
    assert.equal(byHost.dsh.version, "0.3.1");
    assert.equal(byHost.dsh.scope, "profile:pbot");

    const log = await readFile(logFile, "utf8");
    assert.match(log, /claude plugin uninstall personal-bot@personal-bot --scope project --keep-data/);
    assert.match(log, /claude plugin install personal-bot@personal-bot --scope project --yes/);
    assert.match(log, /agy plugin uninstall personal-bot/);
    assert.match(log, /codex plugin list --json --marketplace personal-bot/);
    assert.doesNotMatch(log, /codex plugin (add|marketplace)/);
    assert.doesNotMatch(log, /qodercli plugin (install|update|marketplace)/);
    assert.match(log, /pi remove --local npm:personal-bot/);
    assert.match(log, new RegExp(`pi install --local npm:personal-bot@${currentVersion.replaceAll(".", "\\.")}`));
    assert.ok(log.includes(`dsh plugin --profile pbot update personal-bot@${currentVersion}`));

    // pbot doctor reports all hosts clearly in one pass
    const doctorRun = spawnSync(
      process.execPath,
      [cliEntry, "doctor", "--workspace", workspace, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(doctorRun.status, 1, doctorRun.stderr + "\n" + doctorRun.stdout);
    const doctor = JSON.parse(doctorRun.stdout);
    assert.equal(doctor.workspaceEnabled, true);
    assert.equal(doctor.cliVersion, currentVersion);
    const docByHost = Object.fromEntries(doctor.hosts.map(item => [item.host, item]));
    assert.equal(docByHost.pi.state, "outdated");
    assert.equal(docByHost.dsh.state, "outdated");
    assert.equal(docByHost.dsh.version, "0.3.1");
    assert.equal(docByHost.claude.state, "outdated");
    assert.equal(docByHost.antigravity.state, "ok");
    assert.equal(docByHost.antigravity.scope, "project");
    assert.equal(docByHost.codex.state, "ok");
    assert.equal(docByHost.codex.scope, "project");
    assert.equal(docByHost.qoder.state, "ok");
    assert.equal(docByHost.qoder.scope, "project");

    const npmOnlyBin = join(home, "npm-only-bin");
    await mkdir(npmOnlyBin, { recursive: true });
    await writeExecutable(npmOnlyBin, "npm", `#!/bin/sh
if [ "$1" = "view" ]; then
  printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 1
`);
    const missingPi = spawnSync(process.execPath, [cliEntry, "update", "--workspace", workspace, "--hosts", "pi",
      "--json"], { env: { HOME: home, PATH: npmOnlyBin }, encoding: "utf8" });
    assert.equal(missingPi.status, 1, missingPi.stderr);
    const missing = JSON.parse(missingPi.stdout);
    assert.equal(missing.ok, false);
    assert.equal(missing.results[0].state, "failed");
    assert.equal(missing.results[0].version, "0.3.1");
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});

test("pbot update migrates a user-scoped Antigravity plugin to project .agents/plugins/personal-bot and uninstalls user scope", async t => {
  const home = await makeTempDir("pbot-upgrade-agy-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = join(home, "workspace");
  const npmBin = join(home, "npm-bin");
  await mkdir(workspace);
  await mkdir(npmBin);
  await writeExecutable(npmBin, "npm", `#!/bin/sh
if [ "$1" = "view" ]; then
  printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 1
`);
  const options = { cwd: workspace, env: { HOME: home, PATH: `${npmBin}:${process.env.PATH}` }, encoding: "utf8" };
  const agy = (...args) => execFileSync("agy", args, options);
  try { agy("--version"); }
  catch (error) {
    if (error.code === "ENOENT") return t.skip("agy is not installed");
    throw error;
  }
  const source = join(home, "plugin");
  await cp(resolve(repoRoot, "lib/antigravity-plugin"), source, { recursive: true });
  const path = join(source, "plugin.json");
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), version: "0.1.0" }));
  agy("plugin", "install", source);
  agy("plugin", "disable", "personal-bot");
  const npmCli = await installPluginTestCli(home, "antigravity-plugin");
  const { results: [result] } = JSON.parse(execFileSync(npmCli, ["update", "--workspace", workspace, "--hosts", "antigravity", "--json"], options));
  assert.equal(result.state, "updated");
  assert.equal(result.previousVersion, "0.1.0");
  assert.equal(result.scope, "project");
  assert.deepEqual(JSON.parse(agy("plugin", "list", "--json")), []);
  const projectManifest = JSON.parse(await readFile(join(workspace, ".agents/plugins/personal-bot/plugin.json"), "utf8"));
  assert.equal(projectManifest.version, currentVersion);
  await assert.rejects(readFile(join(workspace, ".agents/plugins.json"), "utf8"), { code: "ENOENT" });
});

test("Codex doctor/upgrade migrate user scope to project while skipping cached-only workspaces, Qoder upgrade registers scoped marketplace, and doctor flags legacy Antigravity ~ path", async () => {
  const home = await makeTempDir("pbot-codex-scope-home-");
  const wsA = await makeTempDir("pbot-codex-scope-a-");
  const wsB = await makeTempDir("pbot-codex-scope-b-");
  const binDir = await makeTempDir("pbot-codex-scope-bin-");
  const logFile = join(home, "invocations.log");
  try {
    const logger = `printf '%s\\n' "$0 $*" >> ${JSON.stringify(logFile)}`;
    await writeExecutable(binDir, "npm", `#!/bin/sh
if [ "$1" = "view" ]; then
  printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 1
`);
    await writeExecutable(binDir, "codex", `#!/bin/sh
${logger}
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '{"installed":[{"pluginId":"personal-bot@personal-bot","version":"%s","installed":true,"enabled":false}]}\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 0
`);
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), '[plugins."personal-bot@personal-bot"]\nenabled = false\n', "utf8");
    await mkdir(join(wsA, ".codex"), { recursive: true });
    await writeFile(join(wsA, ".codex", "config.toml"), '[plugins."personal-bot@personal-bot"]\nenabled = true\n', "utf8");
    const env = { ...process.env, HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}` };

    // Workspace B has no .codex/config.toml and global enabled=false -> doctor reports not-installed, upgrade skips without creating B/.codex/config.toml.
    const docB = JSON.parse(spawnSync(process.execPath, [cliEntry, "doctor", "--workspace", wsB, "--json"], { env, encoding: "utf8" }).stdout);
    assert.equal(docB.hosts.find(h => h.host === "codex").state, "not-installed");
    const upB = JSON.parse(spawnSync(process.execPath, [cliEntry, "upgrade", "--workspace", wsB, "--hosts", "codex", "--json"], { env, encoding: "utf8" }).stdout);
    assert.equal(upB.results[0].state, "skipped");
    await assert.rejects(readFile(join(wsB, ".codex", "config.toml"), "utf8"), { code: "ENOENT" });

    // Workspace A with project enabled=true -> doctor reports project/ok.
    const docA = JSON.parse(spawnSync(process.execPath, [cliEntry, "doctor", "--workspace", wsA, "--json"], { env, encoding: "utf8" }).stdout);
    const codexA = docA.hosts.find(h => h.host === "codex");
    assert.equal(codexA.state, "ok");
    assert.equal(codexA.scope, "project");

    // Plain upgrade in a user-scoped workspace migrates Codex to project scope and disables global user config.
    await writeFile(join(home, ".codex", "config.toml"), '[plugins."personal-bot@personal-bot"]\nenabled = true\n', "utf8");
    const upUser = JSON.parse(spawnSync(process.execPath, [cliEntry, "upgrade", "--workspace", wsB, "--hosts", "codex", "--json"], { env, encoding: "utf8" }).stdout);
    assert.equal(upUser.results[0].state, "updated");
    assert.equal(upUser.results[0].scope, "project");
    assert.match(await readFile(join(home, ".codex", "config.toml"), "utf8"), /enabled = false/);
    assert.match(await readFile(join(wsB, ".codex", "config.toml"), "utf8"), /enabled = true/);

    // Qoder migration from user to project registers scoped marketplace, uninstalls old scope, then installs project scope.
    const qoderState = join(home, "qoder-scope.txt");
    await writeFile(qoderState, "user", "utf8");
    await writeExecutable(binDir, "qodercli", `#!/bin/sh
${logger}
case "$1 $2 $3" in
  'plugin marketplace list') echo '[{"name":"personal-bot","source":{"repo":"realqiyan/personal-bot"}}]' ;;
  'plugin list --json')
    scope=$(cat ${JSON.stringify(qoderState)})
    printf '[{"id":"personal-bot@personal-bot","name":"personal-bot","version":"%s","scope":"%s"}]\\n' ${JSON.stringify(currentVersion)} "$scope"
    ;;
  'plugin install personal-bot@personal-bot')
    printf 'project' > ${JSON.stringify(qoderState)}
    printf '{"ok":true,"pluginId":"personal-bot@personal-bot","version":"%s"}\\n' ${JSON.stringify(currentVersion)}
    ;;
esac
exit 0
`);
    const upQoder = JSON.parse(spawnSync(process.execPath, [cliEntry, "upgrade", "--workspace", wsB, "--hosts", "qoder", "--json"], { env, encoding: "utf8" }).stdout);
    assert.equal(upQoder.results[0].state, "updated");
    assert.equal(upQoder.results[0].scope, "project");
    const qoderLog = await readFile(logFile, "utf8");
    assert.match(qoderLog, /qodercli plugin marketplace add realqiyan\/personal-bot --scope project/);
    assert.match(qoderLog, /qodercli plugin uninstall personal-bot@personal-bot --scope user --keep-data/);
    assert.match(qoderLog, /qodercli plugin install personal-bot@personal-bot --scope project --json/);

    // Doctor flags legacy out-of-workspace entries in .agents/plugins.json (both ~ and expanded $HOME) as outdated.
    await writeExecutable(binDir, "agy", `#!/bin/sh\nprintf '[]\\n'\nexit 0\n`);
    await mkdir(join(wsB, ".agents"), { recursive: true });
    for (const legacyPath of ["~/.pbot/antigravity/plugins", join(home, ".pbot", "antigravity", "plugins")]) {
      await writeFile(join(wsB, ".agents", "plugins.json"), JSON.stringify({ entries: [{ path: legacyPath, include_only: ["personal-bot"] }] }), "utf8");
      const docLegacyAgy = JSON.parse(spawnSync(process.execPath, [cliEntry, "doctor", "--workspace", wsB, "--json"], { env, encoding: "utf8" }).stdout);
      const agyDoc = docLegacyAgy.hosts.find(h => h.host === "antigravity");
      assert.equal(agyDoc.state, "outdated");
      assert.equal(agyDoc.scope, "project");
    }
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(wsA, { recursive: true, force: true });
    await rm(wsB, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});

test("upgraders skip hosts where personal-bot is not installed or uses non-npm custom source", async () => {
  const home = await makeTempDir("pbot-upgrade-skip-home-");
  const workspace = await makeTempDir("pbot-upgrade-skip-ws-");
  const binDir = await makeTempDir("pbot-upgrade-skip-bin-");
  const logFile = join(home, "invocations.log");
  try {
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ packages: ["/local/dev/personal-bot"] }), "utf8");

    const logger = `printf '%s\\n' "$0 $*" >> ${JSON.stringify(logFile)}`;
    await writeExecutable(binDir, "npm", `#!/bin/sh
if [ "$1" = "view" ]; then
  printf '{"version":"%s","engines":{"node":"*"}}\\n' ${JSON.stringify(currentVersion)}
  exit 0
fi
exit 1
`);
    await writeExecutable(binDir, "claude", `#!/bin/sh\n${logger}\nprintf '[]\\n'\nexit 0\n`);
    await writeExecutable(binDir, "agy", `#!/bin/sh\n${logger}\nprintf '[]\\n'\nexit 0\n`);
    await writeExecutable(binDir, "codex", `#!/bin/sh\n${logger}\necho '{"installed":[],"available":[]}'\n`);
    await writeExecutable(binDir, "qodercli", `#!/bin/sh\n${logger}\nprintf '[]\\n'\nexit 0\n`);
    await writeExecutable(binDir, "pi", `#!/bin/sh\n${logger}\nexit 1\n`);
    await writeExecutable(binDir, "dsh", `#!/bin/sh\n${logger}\nprintf '[{"name":"dsh-profile-pbot","dependencies":{}}]\\n'\nexit 0\n`);

    const env = { ...process.env, HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}` };
    const run = spawnSync(
      process.execPath,
      [cliEntry, "upgrade", "--workspace", workspace, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr + "\n" + run.stdout);
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.ok, true);
    const byHost = Object.fromEntries(summary.results.map(item => [item.host, item]));
    for (const host of ["pi", "claude", "antigravity", "codex", "qoder", "dsh"]) {
      assert.equal(byHost[host].state, "skipped", `expected ${host} to be skipped`);
    }
    const log = await readFile(logFile, "utf8");
    assert.doesNotMatch(log, /install|update|add/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});
