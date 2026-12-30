import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { packageVersion } from "../../dist/common/version.js";
import { workspaceFeatures } from "../../dist/services/workspace/workspace-config.js";
import { McpWorkerRuntime, nativePbotServer, parseWorkerCommand } from "../../dist/extension/mcp/workers.js";
import { AgentFiles } from "../../dist/storage/agent-files.js";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";

const general = { templateId: "general", name: "通用助手" };

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-templates-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { prompts: false } }));
  return root;
}

test("flat templates allow empty options, override general by ID, and reject mixed or dangerous settings", async t => {
  const root = await workspace(t);
  const runtime = new McpWorkerRuntime();
  t.after(() => runtime.close());
  const list = () => runtime.callTool("worker_list", { kind: "templates" }, undefined, root);
  const entries = {
    general: { name: "Local" },
    bare: {},
    analyst: { description: "Read only", backend: "@host", workspace: "./here", model: "p/m", thinking: "low", contextWindow: 16384 },
    wrong: { backend: "pi", create: { backend: "codex" } },
    blank: { backend: "" }, window: { contextWindow: -1 }, path: { cwd: "." }, unsafe: { permission: "allow" },
  };
  const file = await writeWorkerTemplates(root, entries);
  const catalog = await list();
  assert.deepEqual(catalog.templates, [
    { templateId: "analyst", name: "analyst", ...entries.analyst, workspace: join(root, "here") },
    { templateId: "bare", name: "bare" },
    { templateId: "general", name: "Local" },
  ]);
  assert.deepEqual(catalog.errors.map(e => e.templateId), ["blank", "path", "unsafe", "window", "wrong"]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), entries);
  await writeFile(file, JSON.stringify({ general: { name: " " } }));
  assert.deepEqual((await list()).templates, []);
  await assert.rejects(runtime.callTool("worker_send", { templateId: "general", backend: "pi", message: "blocked" }, undefined, root));
  await rm(file);
  assert.deepEqual((await list()).templates, [general]);
});

test("template discovery resolves portable paths against the bound workspace and preserves the source file", async t => {
  const root = await workspace(t);
  const runtime = new McpWorkerRuntime();
  t.after(() => runtime.close());
  const { tool, args } = parseWorkerCommand('list {"kind":"templates"}');
  const discover = () => runtime.callTool(tool, args, undefined, root);
  assert.deepEqual(await discover(), { kind: "templates", templates: [general] });
  assert.deepEqual(await readdir(join(root, ".pbot")), ["config.json"]);
  const paths = [
    [undefined, undefined], [".", root], ["lib/project", join(root, "lib/project")], ["./lib/project", join(root, "lib/project")],
    ["../project", join(root, "../project")], ["~", homedir()], ["~/", homedir()], ["~/code/project", join(homedir(), "code/project")],
    [join(root, "one") + "/../two", join(root, "two")],
  ];
  const entries = Object.fromEntries(paths.map(([workspace], index) =>
    ["worker-" + index, { description: "Role " + index, create: { backend: "target-only", workspace } }]).reverse());
  const file = await writeWorkerTemplates(root, entries);
  const catalog = await discover();
  assert.deepEqual(catalog.templates, [...paths.map(([, workspace], index) => ({
    templateId: "worker-" + index, name: "worker-" + index, description: "Role " + index, backend: "target-only", ...(workspace ? { workspace } : {}),
  })), general]);
  assert.equal(Object.hasOwn(catalog, "errors"), false);
  assert.equal(await readFile(file, "utf8"), JSON.stringify(entries));
  assert.deepEqual(await readdir(join(root, ".pbot/worker")), ["templates.json"]);
  const missing = catalog.templates[2];
  await assert.rejects(runtime.callTool("worker_send", { templateId: missing.templateId, message: "review" }, undefined, root), { code: "ENOENT" });
  await mkdir(missing.workspace, { recursive: true });
  await assert.rejects(runtime.callTool("worker_send", { templateId: missing.templateId, message: "review" }, undefined, root), /target-only/);
  await mkdir(join(missing.workspace, ".pbot"));
  for (const config of ['{"enabled":false}', "{invalid"]) {
    await writeFile(join(missing.workspace, ".pbot/config.json"), config);
    await assert.rejects(runtime.callTool("worker_send", { templateId: missing.templateId, message: "review" }, undefined, root), error => error.message.includes(missing.workspace));
  }
  for (const config of ['{"enabled":false}', "{invalid"]) {
    await writeFile(join(root, ".pbot/config.json"), config);
    await assert.rejects(discover(), error => error.message.includes(root) && !error.message.includes(".pbot"));
  }
});

test("template discovery reports unavailable entries without exposing storage and rereads user edits", async t => {
  const root = await workspace(t);
  const runtime = new McpWorkerRuntime();
  t.after(() => runtime.close());
  const discover = (fields = {}) => runtime.callTool("worker_list", { workspace: root, kind: "templates", ...fields }, undefined, root);
  const valid = { name: "Reviewer", description: "Review", create: { backend: "Claude Code", workspace: "./repo", model: "sonnet", thinking: "high" } };
  const entries = {
    review: valid, "Bad ID": valid, array: [], "blank-name": { ...valid, name: " " }, "bad-description": { description: " ", create: valid.create },
    "bad-create": { ...valid, create: null }, "mixed": { ...valid, backend: "pi" },
    "bad-model": { ...valid, create: { ...valid.create, model: 2 } },
    "bad-path": { ...valid, create: { ...valid.create, workspace: "" } },
    "unknown-field": { ...valid, instruction: "extra" }, "unknown-option": { ...valid, create: { ...valid.create, "private-setting": "extra" } },
  };
  const file = await writeWorkerTemplates(root, entries);
  const { templates, errors } = await discover();
  assert.deepEqual(templates, [{ templateId: "review", name: valid.name, description: valid.description, backend: "Claude Code", workspace: join(root, "repo"), model: "sonnet", thinking: "high" }, general]);
  assert.deepEqual(errors.map(item => item.templateId), Object.keys(entries).filter(id => id !== "review").sort());
  for (const item of errors) {
    assert.deepEqual(Object.keys(item).sort(), ["message", "templateId"]);
    assert.ok(item.message.length > 0);
  }
  assert.ok(!JSON.stringify(errors).includes("private-setting"));
  assert.ok(!JSON.stringify(errors).includes(file));
  for (const key of ["taskId", "backend", "model"]) await assert.rejects(discover({ [key]: null }), error => error.message.includes(key));
  const edited = { ...entries, review: { ...valid, name: "Updated" } };
  await writeFile(file, JSON.stringify(edited));
  assert.equal((await discover()).templates[0].name, "Updated");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), edited);
  await writeFile(file, "{}");
  assert.deepEqual(await discover(), { kind: "templates", templates: [general] });
  const unavailable = error => error instanceof Error && error.message.length > 0
    && !error.message.includes("templates.json") && !error.message.includes(root) && !error.message.includes("private-setting");
  for (const content of ["", "{private-setting", "null", "[]"]) {
    await writeFile(file, content);
    await assert.rejects(discover(), unavailable);
    assert.equal(await readFile(file, "utf8"), content);
  }
  await rm(file);
  await mkdir(file);
  await assert.rejects(discover(), unavailable);
});

test("discovery leaves owned records alone and worker lifecycle only uses the new runtime directory", async t => {
  const root = await workspace(t);
  const owner = "template-parent";
  const file = await writeWorkerTemplates(root, {});
  const oldDirectory = join(root, ".pbot/subagents");
  const newDirectory = join(root, ".pbot/worker/runtime");
  const override = process.env.PBOT_MCP_AGENT_DIR;
  delete process.env.PBOT_MCP_AGENT_DIR;
  t.after(() => { if (override !== undefined) process.env.PBOT_MCP_AGENT_DIR = override; });
  for (const [directory, agentId] of [[oldDirectory, "previous"], [newDirectory, "current"]]) {
    new AgentFiles(directory).create({ agentId, release: packageVersion, workspace: root, parentSessionId: owner, options: {} },
      { generation: agentId, sequence: 0, stop: false, startedAt: 1 },
      { host: "acp", backend: "pi", command: process.execPath, args: [], sessionId: null });
  }
  const oldRecord = join(oldDirectory, "previous/worker.json");
  const original = await readFile(oldRecord);
  const reader = new McpWorkerRuntime(undefined, owner);
  await reader.callTool("worker_list", { workspace: root, kind: "templates" }, undefined, root);
  await reader.close();
  await access(join(newDirectory, "current/worker.json"));

  const runtime = new McpWorkerRuntime(undefined, owner);
  t.after(() => runtime.close());
  assert.equal((await nativePbotServer(root, "pi", owner, workspaceFeatures())).env.PBOT_MCP_AGENT_DIR, newDirectory);
  const listed = await runtime.callTool("worker_list", { workspace: root }, undefined, root);
  assert.deepEqual(listed.tasks.map(task => task.taskId), ["current"]);
  await assert.rejects(runtime.callTool("worker_send", { taskId: "previous", message: "resume" }, undefined, root), { code: "ENOENT" });
  await runtime.close();
  assert.deepEqual(await readdir(join(root, ".pbot/worker")), ["templates.json"]);
  assert.equal(await readFile(file, "utf8"), "{}");
  assert.deepEqual(await readFile(oldRecord), original);
});
