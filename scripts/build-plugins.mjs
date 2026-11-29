import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { bundleNode, compileProject, root } from "./compile-project.mjs";
import { buildCli } from "./build-cli.mjs";

const { version, repository, description } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));

async function copyLicenseAndDisclaimer(directory) {
  for (const file of ["LICENSE", "DISCLAIMER.md"]) {
    await cp(resolve(root, file), resolve(directory, file));
  }
}

async function writeJson(path, data) {
  await writeFile(path, JSON.stringify(data, null, 2) + "\n");
}

/** Generate the unified Git marketplace plugin in plugin/ for Claude Code, Codex, and Qoder. */
async function buildMarketplacePlugin() {
  const directory = resolve(root, "plugin");
  for (const path of [".claude-plugin", ".codex-plugin", ".qoder-plugin", "hooks", "mcp", "bin", "skills/manage/pbot/agents", "skills/shared"]) {
    await mkdir(resolve(directory, path), { recursive: true });
  }
  await copyLicenseAndDisclaimer(directory);
  await writeFile(resolve(directory, "skills/manage/pbot/agents/openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");

  const launcher = "${CLAUDE_PLUGIN_ROOT}/bin/pbot.sh";
  const hooks = JSON.parse(await readFile(resolve(root, "hooks/hooks.json"), "utf8"));
  for (const groups of Object.values(hooks.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        Object.assign(hook, { command: "sh", args: [launcher, "plugin", "claude", "hook"], timeout: 120 });
      }
    }
  }
  await writeJson(resolve(directory, "hooks/hooks.json"), hooks);
  await writeJson(resolve(directory, ".mcp.json"), {
    mcpServers: { pbot: { command: "sh", args: [launcher, "mcp"], env: { PBOT_HOST: "claude" } } },
  });
}

/** Assemble a self-contained Antigravity plugin bundle in lib/antigravity-plugin/. */
async function buildAntigravityPlugin({ version, repoUrl, runtime }) {
  const agyRoot = resolve(root, "lib/antigravity-plugin");
  await rm(agyRoot, { recursive: true, force: true });
  await mkdir(resolve(agyRoot, "skills"), { recursive: true });
  await mkdir(resolve(agyRoot, "resources/prompts"), { recursive: true });
  await copyLicenseAndDisclaimer(agyRoot);

  await cp(runtime, resolve(agyRoot, "lib"), {
    recursive: true,
    filter: path => !path.endsWith(".d.ts") && path !== resolve(runtime, "claude.js"),
  });
  await mkdir(resolve(agyRoot, "bin"));
  await cp(resolve(root, "bin/pbot-pi-acp.mjs"), resolve(agyRoot, "bin/pbot-pi-acp.mjs"));

  await writeFile(resolve(agyRoot, "package.json"), JSON.stringify({
    name: "personal-bot-antigravity-plugin",
    version,
    type: "module",
    private: true,
  }, null, 2) + "\n");

  await writeFile(resolve(agyRoot, "plugin.json"), JSON.stringify({
    name: "personal-bot",
    displayName: "Personal Bot",
    version,
    description,
    ...(repoUrl ? { repository: repoUrl } : {}),
  }, null, 2) + "\n");

  await writeFile(resolve(agyRoot, "hooks.json"), JSON.stringify({
    "personal-bot": {
      SessionStart: [
        { type: "command", command: "node ./lib/plugin.js antigravity hook", timeout: 30 },
      ],
      PreToolUse: [
        {
          matcher: "read_file",
          hooks: [
            { type: "command", command: "node ./lib/plugin.js antigravity hook", timeout: 10 },
          ],
        },
      ],
      Stop: [
        { type: "command", command: "node ./lib/plugin.js antigravity hook", timeout: 10 },
      ],
    },
  }, null, 2) + "\n");

  await writeFile(resolve(agyRoot, "mcp_config.json"), JSON.stringify({
    mcpServers: {
      pbot: {
        command: "node",
        args: ["./lib/extension/mcp.js"],
        env: {
          PBOT_HOST: "antigravity",
        },
      },
    },
  }, null, 2) + "\n");

  // Copy the shared and management skills into the self-contained Antigravity bundle.
  await cp(resolve(root, "plugin/skills/shared"), resolve(agyRoot, "plugin/skills/shared"), { recursive: true });
  for (const group of ["shared", "manage"]) {
    const source = resolve(root, "plugin/skills", group);
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      await cp(resolve(source, entry.name), resolve(agyRoot, "skills", entry.name), { recursive: true });
    }
  }

  await cp(resolve(root, "resources/agents"), resolve(agyRoot, "resources/agents"), { recursive: true });
  await cp(resolve(root, "resources/templates"), resolve(agyRoot, "resources/templates"), { recursive: true });
  for (const prompt of ["workspace.md", "plugin-coordinator.md", "history-summary.md", "history-monthly-summary.md"]) {
    await cp(resolve(root, "resources/prompts", prompt), resolve(agyRoot, "resources/prompts", prompt));
  }
}

/** Extensible list of plugin host build targets. */
const pluginTargets = [
  { id: "marketplace", build: buildMarketplacePlugin },
  { id: "antigravity", build: buildAntigravityPlugin },
];

const repoUrl = typeof repository === "string"
  ? repository
  : typeof repository?.url === "string"
    ? repository.url.replace(/^git\+/, "").replace(/\.git$/, "")
    : undefined;

// Both distributions receive the same isolated plugin runtime, without the optional host SDKs.
execFileSync(process.execPath, [resolve(root, "bump-version.mjs"), "--check"], { stdio: "inherit" });
const runtime = await mkdtemp(resolve(tmpdir(), "pbot-plugin-runtime-"));
try {
  compileProject("tsconfig.claude.json", runtime);
  await buildCli(runtime);
  await bundleNode("src/mcp.ts", resolve(runtime, "extension/mcp.js"));
  await bundleNode("src/extension/acp/worker.ts", resolve(runtime, "extension/acp-worker.js"));
  await cp(runtime, resolve(root, "lib"), { recursive: true });
  for (const target of pluginTargets) {
    await target.build({ version, repoUrl, runtime });
  }
} finally {
  await rm(runtime, { recursive: true, force: true });
}
