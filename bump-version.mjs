#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const read = path => readFile(join(root, path), "utf8");
const json = value => JSON.stringify(value, null, 2) + "\n";
const usage = "node bump-version.mjs patch|minor|major|MAJOR.MINOR.PATCH|--sync|--check|--plugin";

function parts(version) {
  const numbers = version.split(".").map(Number);
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || !numbers.every(Number.isSafeInteger)) {
    throw new Error("需要稳定版本 MAJOR.MINOR.PATCH");
  }
  return numbers;
}

function nextRelease(current, arg) {
  const values = parts(current);
  if (arg === "--sync" || arg === "--check" || arg === "--plugin") return current;
  const index = ["major", "minor", "patch"].indexOf(arg);
  if (index >= 0) {
    values[index]++;
    return parts(values.fill(0, index + 1).join(".")).join(".");
  }
  const target = parts(arg);
  const first = target.findIndex((value, i) => value !== values[i]);
  if (first !== -1 && target[first] < values[first]) throw new Error("新发布版本低于当前版本");
  return arg;
}

async function releaseFiles(pkg, version, bumpPlugin) {
  const files = new Map();
  const lock = JSON.parse(await read("npm-shrinkwrap.json"));
  if (lock.name !== pkg.name || lock.packages[""].name !== pkg.name) throw new Error("锁文件的包名不匹配");
  lock.version = lock.packages[""].version = version;
  lock.packages[""].engines = pkg.engines;
  files.set("npm-shrinkwrap.json", json(lock));

  const config = { ...(pkg.config ?? {}) };
  const shellVersion = bumpPlugin ? version : (config.pluginVersion ?? version);
  const minCliVersion = config.pluginMinCliVersion ?? shellVersion;
  parts(shellVersion);
  parts(minCliVersion);
  config.pluginVersion = shellVersion;
  config.pluginMinCliVersion = minCliVersion;

  const launch = `if pbot --at-least ${minCliVersion} </dev/null >/dev/null 2>&1; then exec pbot "$@"; fi
exec npx --yes --ignore-scripts --prefer-offline "personal-bot@>=${minCliVersion}" "$@"`;
  const metadata = { name: pkg.name, version: shellVersion, description: pkg.description };
  const claudePath = ".claude-plugin/plugin.json";
  const claude = { ...JSON.parse(await read(claudePath)), ...metadata };
  claude.engines = { ...claude.engines, "claude-code": pkg.engines["claude-code"] };
  files.set(claudePath, json({ ...claude, mcpServers: { pbot: {
    command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/lib/extension/mcp.js"], env: { PBOT_HOST: "claude" },
  } } }));
  const marketPath = ".claude-plugin/marketplace.json";
  const market = JSON.parse(await read(marketPath));
  Object.assign(market.plugins.find(entry => entry.name === pkg.name), { version: shellVersion, description: pkg.description });
  files.set(marketPath, json(market));
  const { mcpServers: _rootMcp, ...gitClaude } = claude;
  files.set("plugin/" + claudePath, json({ ...gitClaude, skills: ["./skills/manage/", "./skills/shared/"] }));
  // Existing CLIs interpret PBOT_PLUGIN_VERSION as the minimum required runtime.
  files.set("plugin/bin/pbot.sh", `#!/bin/sh\nexport PBOT_PLUGIN_VERSION=${minCliVersion}\n${launch}\n`);

  for (const host of ["codex", "qoder"]) {
    const manifest = `.${host}-plugin/plugin.json`;
    files.set(manifest, json({ ...metadata, skills: "./plugin/skills/manage/", hooks: `./plugin/hooks/${host}.json`, mcpServers: `./plugin/mcp/${host}.json` }));
    files.set(`plugin/${manifest}`, json({ ...metadata, skills: "./skills/manage/", hooks: `./hooks/${host}.json`, mcpServers: `./mcp/${host}.json` }));
    const hook = { type: "command", command: `PBOT_PLUGIN_VERSION=${minCliVersion} sh -c '${launch}' pbot plugin ${host} hook`, timeout: 120 };
    const group = [{ hooks: [hook] }];
    files.set(`plugin/hooks/${host}.json`, json({ hooks: { SessionStart: group, UserPromptSubmit: group, Stop: group } }));
    files.set(`plugin/mcp/${host}.json`, json({ mcpServers: { pbot: {
      command: "sh", args: ["-c", launch, "pbot", "mcp"], env: { PBOT_HOST: host, PBOT_PLUGIN_VERSION: minCliVersion },
    } } }));
  }
  // Publish the authoritative version last. --sync can repair an interrupted change.
  files.set("package.json", json({ ...pkg, version, config }));
  return files;
}

async function synchronize(arg) {
  const pkg = JSON.parse(await read("package.json"));
  const version = nextRelease(pkg.version, arg);
  const changes = new Map();
  for (const [path, content] of await releaseFiles(pkg, version, arg === "--plugin")) {
    const previous = await read(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (content !== previous) changes.set(path, content);
  }
  if (arg === "--check" && changes.size) throw new Error("发布配置未同步\n" + [...changes.keys()].join("\n"));
  if (changes.size) {
    const stage = await mkdtemp(join(root, ".pbot-release-"));
    try {
      for (const [path, content] of changes) {
        await mkdir(dirname(join(stage, path)), { recursive: true });
        await writeFile(join(stage, path), content);
        await mkdir(dirname(join(root, path)), { recursive: true });
      }
      for (const path of changes.keys()) await rename(join(stage, path), join(root, path));
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  if (arg !== "--check") {
    const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: "inherit" });
    if (existsSync(join(root, "lib/antigravity-plugin"))) {
      run(process.execPath, [join(root, "scripts/build-plugins.mjs")]);
    }
    if (existsSync(join(root, "lib/personal-bot-qoder.zip"))) run("npm", ["run", "--silent", "pack:qoder"]);
  }
  console.log(`Personal Bot ${version} (${changes.size} files updated)`);
}

const [arg, ...extra] = process.argv.slice(2);
if (arg === "--help" && !extra.length) console.log(usage);
else if (!arg || extra.length) { console.error(usage); process.exitCode = 2; }
else {
  try {
    if (arg === "--check") await synchronize(arg);
    else {
      const lock = join(root, ".pbot-release.lock");
      await mkdir(lock);
      try { await synchronize(arg); } finally { await rmdir(lock); }
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
