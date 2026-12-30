import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { bundledSkills } from "../tests/helpers/bundled-skills.mjs";

if (!process.argv[2]) throw new Error("Pass a package tarball or npm:personal-bot@<version>.");
const installation = process.argv[2].startsWith("npm:") ? process.argv[2].slice(4) : resolve(process.argv[2]);
const source = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const npmVersion = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
const root = await mkdtemp(join(tmpdir(), "pbot-consumer-"));
const consumer = join(root, "consumer"), home = join(root, "home"), workspace = join(root, "workspace");
await Promise.all([consumer, home, workspace].map(path => mkdir(path)));
const env = { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: join(home, "data"),
  LANG: "C.UTF-8", npm_config_cache: join(root, "cache"), npm_config_engine_strict: "true" };
const npm = args => execFileSync("npm", args, { cwd: consumer, env, stdio: "inherit", timeout: 180_000 });
try {
  await writeFile(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org", installation]);
  const packed = join(consumer, "node_modules/personal-bot");
  for (const base of [join(consumer, "package.json"), join(packed, "package.json")]) {
    const require = createRequire(base);
    for (const host of [...Object.keys(source.peerDependencies), "@deepseek-ai/dsh", "typescript"]) {
      assert.throws(() => require.resolve(host), { code: "MODULE_NOT_FOUND" });
    }
  }
  const version = execFileSync(process.execPath, [join(packed, "bin/pbot.mjs"), "--version"],
    { cwd: workspace, env, encoding: "utf8" }).trim();
  const filename = basename(installation);
  if (filename.startsWith(`${source.name}-${source.version}-dev.`) && filename.endsWith(".tgz")) {
    assert.equal(filename, `${source.name}-${version}.tgz`);
  } else {
    assert.equal(version, source.version);
  }

  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund",
    `@earendil-works/pi-coding-agent@${source.devDependencies["@earendil-works/pi-coding-agent"]}`]);
  // Run the real Pi SDK with an isolated home and no model credentials.
  const driver = join(consumer, "verify.mjs");
  await writeFile(driver, `
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createAgentSession, createMcpExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
const [workspace, agentDir, packed] = process.argv.slice(2);
await mkdir(agentDir);
const settingsManager = SettingsManager.inMemory({ packages: [packed] });
const loader = new DefaultResourceLoader({ cwd: workspace, agentDir, settingsManager, noContextFiles: true, extensionFactories: [createMcpExtension()] });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.deepEqual(loader.getExtensions().warnings ?? [], []);
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
const { session } = await createAgentSession({ cwd: workspace, agentDir, settingsManager, resourceLoader: loader,
  modelRuntime, model: modelRuntime.getModels("openai-codex")[0], sessionManager: SessionManager.inMemory(workspace) });
const errors = [];
try {
  await session.bindExtensions({ mode: "json", onError: error => errors.push(error),
    commandContextActions: { waitForIdle: () => session.waitForIdle(), reload: () => session.reload() } });
  assert.deepEqual(loader.getSkills().skills, []);
  assert.equal(session.getAllTools().some(tool => tool.name === "mcp__pbot__workspace_search"), false);
  await session.prompt("/pbot init");
  await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: session.sessionManager.getCwd() });
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.name).sort(), ${JSON.stringify(bundledSkills)});
  assert.deepEqual(session.getAllTools().map(tool => tool.name).filter(name => name === "mcp__pbot__workspace_search").sort(),
    ["mcp__pbot__workspace_search"]);
  assert.ok((await readdir(workspace)).includes("AGENTS.md"));
  assert.equal(session.messages.length, 0);
  assert.deepEqual(errors, []);
} finally {
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
}
console.log("Packed Pi extension, skills, tools and initialization passed without a model request.");
`);
  execFileSync(process.execPath, [driver, workspace, join(root, "agent"), packed],
    { cwd: workspace, env, stdio: "inherit", timeout: 30_000 });
  console.log(`Consumer acceptance passed: personal-bot@${version}, Node ${process.version}, npm ${npmVersion}.`);
} finally {
  await rm(root, { recursive: true, force: true });
}
