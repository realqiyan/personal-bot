import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { resourceRoot } from "../../dist/common/paths.js";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";

const exec = promisify(execFile), entry = resolve("dist/claude.js");
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot plain claude hooks ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), cwd = join(workspace, "nested");
  await mkdir(cwd, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: join(root, "home"), XDG_DATA_HOME: join(root, "data"), CLAUDE_PROJECT_DIR: workspace,
    CLAUDE_CONFIG_DIR: join(root, "config") };
  const run = async (args, input) => {
    const child = exec(process.execPath, [entry, ...args], { cwd, env, timeout: 30_000 });
    child.child.stdin.end(input ? JSON.stringify(input) : undefined);
    const output = await child;
    return JSON.parse(output.stdout);
  };
  const hook = (hook_event_name, values = {}) => run(["hook"], { hook_event_name, cwd, ...values });
  return { root, workspace, cwd, env, run, hook };
}

test("disabled command hooks use the bound root and leave workspace and user data untouched", async t => {
  const { root, workspace, env, run, hook } = await fixture(t);
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  const status = await run(["status"]);
  assert.equal(status.workspaceRoot, workspace);
  assert.equal(status.configuration.enabled, false);
  assert.deepEqual(await hook("SessionStart", { source: "startup" }), {});
  assert.deepEqual(await hook("UserPromptSubmit"), {});
  const skill = skill => hook("PreToolUse", { tool_name: "Skill", tool_input: { skill } });
  assert.equal((await skill("personal-bot:project-maintenance")).hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(await skill("personal-bot:pbot"), {});
  assert.deepEqual(await skill("other:project-maintenance"), {});
  const expand = command_name => hook("UserPromptExpansion", { expansion_type: "slash_command", command_name });
  assert.equal((await expand("personal-bot:project-maintenance")).decision, "block");
  assert.deepEqual(await expand("personal-bot:pbot"), {});
  assert.deepEqual(await expand("other:project-maintenance"), {});
  assert.deepEqual(await hook("UserPromptExpansion", { expansion_type: "mcp_prompt", command_name: "personal-bot:project-maintenance" }), {});
  await assert.rejects(access(join(workspace, ".pbot")), { code: "ENOENT" });
  await assert.rejects(access(env.HOME), { code: "ENOENT" });
  await assert.rejects(access(env.CLAUDE_CONFIG_DIR), { code: "ENOENT" });
});

test("init preserves user configuration and materials without interfering with native Claude subagents", async t => {
  const { workspace, env, run, hook } = await fixture(t);
  await mkdir(join(workspace, ".pbot"));
  const stored = { enabled: false, custom: { keep: true } };
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify(stored));
  await writeFile(join(workspace, "AGENTS.md"), "User workspace guidance\n");
  await writeFile(join(workspace, "CLAUDE.md"), "Native user instructions\n");
  const result = await run(["init"]);
  assert.equal(result.configuration.enabled, true);
  assert.equal(result.workspaceRoot, workspace);
  assert.deepEqual(JSON.parse(await readFile(join(workspace, ".pbot/config.json"), "utf8")), {
    ...stored,
    enabled: true,
    features: { prompts: true, skills: true, mcp: true, history: true },
    summary: { backend: "pi", concurrency: 3 },
  });
  assert.equal(await readFile(join(workspace, "AGENTS.md"), "utf8"), "User workspace guidance\n");
  assert.equal(await readFile(join(workspace, "CLAUDE.md"), "utf8"), "Native user instructions\n");
  for (const directory of ["areas", "projects", "knowledge", "providers", "scratch", "agents"]) await access(join(workspace, directory));
  const context = (await hook("SessionStart", { source: "startup" })).hookSpecificOutput;
  assert.equal(context.hookEventName, "SessionStart");
  const environment = JSON.parse(context.additionalContext.slice(context.additionalContext.lastIndexOf("\n\n") + 2));
  assert.deepEqual(environment, { host: "claude", workspaceRoot: workspace, resourceRoot });
  for (const prompt of ["first", "second"]) assert.deepEqual(await hook("UserPromptSubmit", { prompt }), {});
  for (const source of ["resume", "compact"]) assert.deepEqual(await hook("SessionStart", { source }), {});
  // Native Claude subagents (bearing agent_id) are left untouched.
  assert.deepEqual(await hook("SessionStart", { agent_id: "native-subagent-1" }), {});
  assert.deepEqual(await hook("UserPromptSubmit", { agent_id: "native-subagent-1" }), {});
  assert.deepEqual(await hook("PreToolUse", { tool_name: "Skill", tool_input: { skill: "personal-bot:project-maintenance" } }), {});
  assert.deepEqual(await hook("UserPromptExpansion", { expansion_type: "slash_command", command_name: "personal-bot:project-maintenance" }), {});
  assert.deepEqual(await readdir(join(workspace, ".pbot")), ["config.json"]);
  await assert.rejects(access(env.CLAUDE_CONFIG_DIR), { code: "ENOENT" });
});

test("invalid configuration remains read-only and managed ACP targets skip duplicate plugin context", async t => {
  const { workspace, env, run, hook } = await fixture(t);
  await mkdir(join(workspace, ".pbot"));
  const invalid = "{invalid";
  await writeFile(join(workspace, ".pbot/config.json"), invalid);
  assert.equal((await run(["status"])).configuration.enabled, false);
  await assert.rejects(run(["init"]));
  assert.equal(await readFile(join(workspace, ".pbot/config.json"), "utf8"), invalid);
  assert.deepEqual(await hook("SessionStart"), {});
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  env.PBOT_SUBAGENT_RUN_ID = "managed-target";
  assert.deepEqual(await hook("SessionStart"), {});
  assert.deepEqual(await hook("UserPromptSubmit"), {});
});

test("Claude hooks inject workspace .agents/skills metadata and honor optional feature toggles", async t => {
  const { workspace, hook } = await fixture(t);
  await mkdir(join(workspace, ".pbot"), { recursive: true });
  await mkdir(join(workspace, ".agents/skills/data-audit"), { recursive: true });
  await writeFile(join(workspace, ".agents/skills/data-audit/SKILL.md"), "---\nname: data-audit\ndescription: Cross-harness data audit workflow\n---\nDetailed steps\n");
  await writeFile(join(workspace, "AGENTS.md"), "ROOT_AGENTS_MARKER\n");
  const duty = "CLAUDE_COORDINATOR_TEMPLATE";
  await writeWorkerTemplates(workspace, { review: { description: duty, create: { backend: "codex" } } });
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true }));

  const full = (await hook("SessionStart")).hookSpecificOutput.additionalContext;
  assert.equal(full.split(duty).length - 1, 1);
  assert.deepEqual(await hook("SessionStart", { agent_id: "child" }), {});
  assert.ok(full.includes("ROOT_AGENTS_MARKER"));
  assert.ok(full.includes("data-audit"));
  assert.ok(full.includes(".agents/skills/data-audit/SKILL.md"));
  assert.equal(full.includes("Detailed steps"), false);
  const envFull = JSON.parse(full.slice(full.lastIndexOf("\n\n") + 2));
  assert.equal(envFull.host, "claude");

  // Prompts disabled, skills still enabled -> injects workspace skills index only, omits workspace/AGENTS prompts.
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { prompts: false, skills: true } }));
  const skillsOnly = (await hook("SessionStart")).hookSpecificOutput.additionalContext;
  assert.equal(skillsOnly.includes(duty), false);
  assert.equal(skillsOnly.includes("ROOT_AGENTS_MARKER"), false);
  assert.ok(skillsOnly.includes("data-audit"));
  assert.deepEqual(await hook("PreToolUse", { tool_name: "Skill", tool_input: { skill: "personal-bot:project-maintenance" } }), {});

  // Worker-only mode (prompts: false, skills: false, mcp: false) -> skips prompt injection and gates bundled skills.
  await writeFile(join(workspace, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { prompts: false, skills: false, mcp: false } }));
  assert.deepEqual(await hook("SessionStart"), {});
  assert.deepEqual(await hook("UserPromptSubmit"), {});
  assert.equal((await hook("PreToolUse", { tool_name: "Skill", tool_input: { skill: "personal-bot:project-maintenance" } })).hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(await hook("PreToolUse", { tool_name: "Skill", tool_input: { skill: "personal-bot:pbot" } }), {});
});
