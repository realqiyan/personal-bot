import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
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

/** Refresh the shared assets of the checked-in Git marketplace plugin. */
async function buildMarketplacePlugin() {
  const directory = resolve(root, "plugin");
  await copyLicenseAndDisclaimer(directory);
  const skills = resolve(root, "resources/skills");
  const entryBody = await readFile(resolve(root, "resources/prompts/plugin-skill-entry.md"), "utf8");
  const entries = resolve(directory, "skills");
  await rm(entries, { recursive: true, force: true });
  for (const dir of await readdir(skills, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const source = await readFile(resolve(skills, dir.name, "SKILL.md"), "utf8");
    const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!frontmatter) throw new Error(`Missing skill frontmatter in ${dir.name}/SKILL.md`);
    const destination = resolve(entries, dir.name);
    await mkdir(resolve(destination, "agents"), { recursive: true });
    await writeFile(resolve(destination, "agents/openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
    // Automatic discovery uses the gated SessionStart index. These entries add slash commands.
    const body = entryBody.replaceAll("{{skill}}", dir.name);
    await writeFile(resolve(destination, "SKILL.md"), `---\n${frontmatter[1]}\ndisable-model-invocation: true\n---\n\n${body}`);
  }
}

/** Assemble a self-contained Antigravity plugin bundle in lib/antigravity-plugin/. */
async function buildAntigravityPlugin({ version, repoUrl, runtime }) {
  const agyRoot = resolve(root, "lib/antigravity-plugin");
  await rm(agyRoot, { recursive: true, force: true });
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
      Stop: [
        { type: "command", command: "node ./lib/plugin.js antigravity hook", timeout: 10 },
      ],
    },
  }, null, 2) + "\n");

  await writeFile(resolve(agyRoot, "mcp_config.json"), JSON.stringify({
    mcpServers: {
      pbot: {
        command: "node",
        args: ["${PLUGIN_ROOT}/lib/extension/mcp.js"],
        env: {
          PBOT_HOST: "antigravity",
        },
      },
    },
  }, null, 2) + "\n");

  const excludeDsStore = path => basename(path) !== ".DS_Store";
  await cp(resolve(root, "resources/skills"), resolve(agyRoot, "resources/skills"), { recursive: true, filter: excludeDsStore });
  await cp(resolve(root, "plugin/skills"), resolve(agyRoot, "skills"), { recursive: true, filter: excludeDsStore });

  await cp(resolve(root, "resources/agents"), resolve(agyRoot, "resources/agents"), { recursive: true, filter: excludeDsStore });
  await cp(resolve(root, "resources/templates"), resolve(agyRoot, "resources/templates"), { recursive: true, filter: excludeDsStore });
  for (const prompt of ["workspace.md", "task-history.md"]) {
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
  const require = createRequire(import.meta.url);
  await bundleNode("src/common/yaml.ts", resolve(runtime, "common/yaml.js"));
  await cp(resolve(dirname(require.resolve("js-yaml/package.json")), "LICENSE"), resolve(runtime, "common/js-yaml.LICENSE"));
  await bundleNode("src/extension/messages/index-worker.ts", resolve(runtime, "extension/search-refresh.js"));
  await bundleNode("src/mcp.ts", resolve(runtime, "extension/mcp.js"));
  await bundleNode("src/extension/acp/worker.ts", resolve(runtime, "extension/acp-worker.js"));
  await cp(runtime, resolve(root, "lib"), { recursive: true });
  for (const target of pluginTargets) {
    await target.build({ version, repoUrl, runtime });
  }
} finally {
  await rm(runtime, { recursive: true, force: true });
}
