import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { host } from "../helpers/pi-host.mjs";
import { bundledSkills } from "../helpers/bundled-skills.mjs";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";
import { resourceRoot } from "../../dist/common/paths.js";

for (const [filter, expected] of [
  [{ skills: [] }, []],
  [{ skills: ["!resources/skills/tool-connections"] }, bundledSkills.filter(name => name !== "tool-connections")],
  [{ skills: ["plugin/skills/shared/tool-connections"] }, ["tool-connections"]],
  [{ skills: ["!**", "+plugin/skills/shared/tool-connections"] }, ["tool-connections"]],
  [{ autoload: false, extensions: ["+src/pbot.ts"], skills: ["+plugin/skills/shared/tool-connections"] }, ["tool-connections"]],
]) {
  test("Pi applies package filters to workspace-owned skill discovery: " + JSON.stringify(filter), async t => {
    const { loader, session } = await host(t, { packageEntry: { source: resolve("."), ...filter } });
    assert.deepEqual(loader.getSkills().skills.map(skill => skill.name).sort(), expected);
    await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: session.sessionManager.getCwd() });
    assert.ok(session.getAllTools().some(tool => tool.name === "mcp__pbot__workspace_search"));
  });
}

test("Pi expands the managed skill by name without a collision and restores the bundle on reload", async t => {
  const name = "design-discussion", marker = randomUUID();
  const { root, loader, session } = await host(t, { prepare: async root => {
    const dir = join(root, ".pbot/skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Local method\n---\n${marker}\n`);
  } });
  const check = (dir, local) => {
    const { skills, diagnostics } = loader.getSkills();
    const path = join(dir, "SKILL.md");
    assert.deepEqual(skills.filter(skill => skill.name === name).map(skill => skill.filePath), [path]);
    assert.deepEqual(diagnostics.filter(item => item.type === "collision"), []);
    const expanded = session._expandSkillCommand("/skill:" + name);
    assert.ok(expanded.includes(path));
    assert.equal(expanded.includes(marker), local);
  };
  const managed = join(root, ".pbot/skills", name);
  check(managed, true);
  const renamed = join(root, ".pbot/skills/team-method");
  await rename(managed, renamed);
  await session.reload();
  check(renamed, true);
  await unlink(join(renamed, "SKILL.md"));
  await session.reload();
  check(join(resourceRoot, "skills", name), false);
});

test("Pi keeps an already loaded native skill ahead of same-name managed and bundled methods", async t => {
  const name = "design-discussion", native = randomUUID(), managed = randomUUID();
  const { loader, session } = await host(t, { prepare: async root => {
    for (const [source, marker] of [[".agents", native], [".pbot", managed]]) {
      const dir = join(root, source, "skills", name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Selected method\n---\n${marker}\n`);
    }
  } });
  const expanded = session._expandSkillCommand("/skill:" + name);
  assert.ok(expanded.includes(native));
  assert.equal(expanded.includes(managed), false);
  assert.deepEqual(loader.getSkills().diagnostics.filter(item => item.type === "collision"), []);
});

test("Pi prepares managed and bundled skill paths in the model context only when enabled", async t => {
  const method = randomUUID(), role = randomUUID();
  const managed = ".pbot/skills/local-check";
  const pi = await host(t, { prepare: async root => {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents/coordinator.md"), role);
    await mkdir(join(root, managed), { recursive: true });
    await writeFile(join(root, managed, "SKILL.md"), `---\nname: local-check\ndescription: Local fixture\n---\n${method}\n`);
  } });
  const { root, loader, session } = pi;
  const paths = [join(root, managed, "SKILL.md"), ...bundledSkills.map(name => join(resourceRoot, "skills", name, "SKILL.md"))];
  for (const enabled of [true, false]) {
    if (!enabled) {
      await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { skills: false } }));
      await session.reload();
    }
    await session._prepareRun({ messageType: "user", prompt: "Inspect available skills" });
    const files = loader.getSkills().skills.map(skill => skill.filePath);
    for (const path of paths) {
      assert.equal(files.includes(path), enabled, path);
      assert.equal(session.systemPrompt.includes(path), enabled, path);
    }
    assert.ok(pi.api.getMcpServers().some(server => server.name === "pbot"));
    assert.ok(session.systemPrompt.includes(role));
    assert.equal(session.systemPrompt.includes(method), false);
    assert.equal(session._expandSkillCommand("/skill:local-check").includes(method), enabled);
  }
});

test("Pi first run includes native workspace files and local role, then emits only changed sections", async t => {
  const native = randomUUID(), local = randomUUID(), duty = randomUUID();
  const template = { name: "Review", description: duty, create: { backend: "codex", workspace: "../code", model: "review-model", thinking: "high" } };
  const { root, session, loader, errors } = await host(t, { noContextFiles: false, prepare: async root => {
    await writeFile(join(root, "AGENTS.md"), native);
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents/coordinator.md"), local);
    await writeWorkerTemplates(root, { reviewer: template, invalid: { name: "" } });
  } });
  assert.ok(loader.getAgentsFiles().agentsFiles.some(file => file.path === join(root, "AGENTS.md")));
  // Observe the real SDK preparation before authentication/streaming, without generating responses.
  const prepare = () => session._prepareRun({ messageType: "user", prompt: "Local context inspection" });
  const first = await prepare();
  assert.equal(session.systemPrompt.split(native).length - 1, 1);
  assert.ok(session.systemPrompt.includes(local));
  const sections = first.find(message => message.role === "system").sections;
  assert.equal(session.systemPrompt.split(duty).length - 1, 1);
  for (const field of ["reviewer", template.name]) assert.ok(sections.pbot.includes(field), field);
  for (const value of Object.values(template.create)) assert.equal(sections.pbot.includes(value), false, value);
  const environment = JSON.parse(session._runSystemPromptOptions.sections.pbot_environment);
  assert.deepEqual(environment, { host: "pi", workspaceRoot: root, resourceRoot });
  assert.equal(Object.hasOwn(sections, "pbot_team"), false);
  for (const message of first) session.sessionManager.appendMessage(message);
  session.agent.state.messages = session.sessionManager.buildSessionContext().messages;
  assert.equal((await prepare()).some(message => message.role === "system"), false);
  const replacement = randomUUID();
  await writeFile(join(root, "agents/coordinator.md"), replacement);
  const newDuty = randomUUID();
  const file = await writeWorkerTemplates(root, { reviewer: { ...template, description: newDuty } });
  const changed = (await prepare()).find(message => message.role === "system");
  assert.deepEqual(Object.keys(changed.sections), ["pbot"]);
  assert.ok(changed.sections.pbot.includes(replacement));
  assert.equal(changed.sections.pbot.includes(local), false);
  assert.equal(changed.sections.pbot.split(newDuty).length - 1, 1);
  assert.equal(changed.sections.pbot.includes(duty), false);
  await writeFile(file, "{");
  await prepare();
  assert.ok(session.systemPrompt.includes(replacement));
  assert.equal(session.systemPrompt.includes(newDuty), false);
  assert.deepEqual(errors, []);
});

test("Pi can use workspace prompts and history with worker delegation disabled", async t => {
  const duty = randomUUID(), local = randomUUID();
  const { session, api } = await host(t, { prepare: async root => {
    await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { workers: false } }));
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents/coordinator.md"), local);
    await writeWorkerTemplates(root, { reviewer: { description: duty, create: { backend: "pi" } } });
  } });
  assert.equal(api.getMcpServers().some(server => server.name === "pbot"), true);
  await session._prepareRun({ messageType: "user", prompt: "Inspect context" });
  assert.ok(session.getAllTools().some(tool => tool.name === "mcp__pbot__workspace_search"));
  assert.equal(session.getAllTools().some(tool => tool.name.startsWith("mcp__pbot__worker_")), false);
  assert.ok(session.systemPrompt.includes(local));
  assert.equal(session.systemPrompt.includes(duty), false);
});

test("Pi reload discovers the root navigation created by init", async t => {
  const { root, session, loader, errors } = await host(t, { noContextFiles: false });
  const file = join(root, "AGENTS.md");
  await session.prompt("/pbot init");
  const navigation = await readFile(file, "utf8");
  assert.equal(loader.getAgentsFiles().agentsFiles.some(entry => entry.path === file), false);
  await session.reload();
  assert.equal(loader.getAgentsFiles().agentsFiles.find(entry => entry.path === file)?.content, navigation);
  assert.deepEqual(errors, []);
});

test("Pi aborts before a provider request if a required role cannot be read", async t => {
  const { session, errors, api } = await host(t, { prepare: async root => {
    await mkdir(join(root, "agents/coordinator.md"), { recursive: true });
  } });
  let providerRequests = 0, abortedAtStart = false;
  api.on("before_provider_request", () => { providerRequests++; });
  api.on("agent_start", (_event, ctx) => { abortedAtStart = ctx.signal?.aborted === true; });
  // A real custom-message run exercises before_agent_start without provider credentials.
  // The resource failure must cancel it before the native provider stream is reached.
  await session.sendCustomMessage({ customType: "local-inspection", content: "Inspect required resources", display: false }, { triggerTurn: true });
  assert.ok(errors.some(error => error.event === "before_agent_start"));
  assert.equal(session.isIdle, true);
  assert.equal(providerRequests, 0);
  assert.equal(abortedAtStart, true);
  assert.ok(session.agent.state.messages.filter(message => message.role === "assistant").every(message =>
    ["aborted", "error"].includes(message.stopReason) && message.usage.totalTokens === 0));
});
