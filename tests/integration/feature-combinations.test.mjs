import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { workspaceFeatureDefaults } from "../../dist/model/workspace-config.js";
import { shouldRefreshSearch } from "../../dist/services/workspace/workspace-config.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { MessageFiles } from "../../dist/storage/message-files.js";
import { McpClient } from "../helpers/mcp-client.mjs";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";

test("workspace feature combinations independently govern hook context, history capture and MCP tool discovery", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-feature-combinations-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root, PBOT_HOST: "claude" };
  const hook = resolve("lib/plugin.js");
  const roles = join(root, "agents");
  const skills = join(root, ".agents/skills/matrix");
  await Promise.all([mkdir(roles), mkdir(skills, { recursive: true })]);
  const role = randomUUID(), skill = randomUUID(), duty = randomUUID();
  await writeFile(join(roles, "coordinator.md"), role);
  await writeFile(join(skills, "SKILL.md"), "---\nname: matrix\ndescription: " + skill + "\n---\n");
  await writeWorkerTemplates(root, { reviewer: { description: duty, create: { backend: "pi" } } });
  const messages = new MessageFiles(join(root, ".pbot/messages"), "claude");
  const mcp = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], {
    cwd: root, env, stdio: ["pipe", "pipe", "pipe"],
  }));
  t.after(() => mcp.close());

  const keys = ["prompts", "skills", "workers", "messages", "mcp", "search"];
  assert.deepEqual(new Set(keys), new Set(Object.keys(workspaceFeatureDefaults)));
  for (let mask = 0; mask < 2 ** keys.length; mask++) {
    const features = Object.fromEntries(keys.map((key, index) => [key, Boolean(mask & (1 << index))]));
    const config = JSON.stringify({ enabled: true, features, workers: { defaultBackend: "@host" } });
    for (const refreshOnStart of [false, true]) {
      const search = { embedding: { url: "http://127.0.0.1:0/v1", model: "offline" }, refreshOnStart };
      assert.equal(shouldRefreshSearch({ enabled: true, features, search }), features.search && refreshOnStart);
    }
    await writeFile(join(root, ".pbot/config.json"), config);
    const sessionId = randomUUID();
    const event = payload => JSON.parse(execFileSync(process.execPath, [hook, "claude", "hook"], {
      cwd: root, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ cwd: root, session_id: sessionId, ...payload }),
    }));
    const context = event({ hook_event_name: "SessionStart", source: "startup" }).hookSpecificOutput?.additionalContext ?? "";
    assert.equal(context.includes(role), features.prompts, config);
    assert.equal(context.includes(skill), features.skills, config);
    assert.equal(context.includes(resolve("resources/skills/design-discussion/SKILL.md")), features.skills, config);
    assert.equal(context.includes(duty), features.prompts && features.workers, config);
    event({ hook_event_name: "UserPromptSubmit", prompt: "question" });
    event({ hook_event_name: "Stop", last_assistant_message: "answer" });
    assert.equal(messages.list().some(archive => archive.sessionId === sessionId), features.messages, config);

    const catalog = await mcp.call("worker_list", { kind: "templates" });
    assert.equal(catalog.isError, !features.workers, config);
    if (features.workers) assert.deepEqual(catalog.data.templates.map(t => t.templateId), ["reviewer", "general"]);
    const tools = (await mcp.request("tools/list")).result.tools;
    for (const [prefix, enabled, count] of [
      ["worker_", features.workers, 5],
      ["shared_tool_", features.mcp, 2],
      ["workspace_search", features.search, 1],
      ["workspace_thread", features.search, 1],
    ]) {
      assert.equal(tools.filter(tool => tool.name.startsWith(prefix)).length, enabled ? count : 0, config);
    }
  }
});

test("bound MCP search and thread honor both workspaces' search switches independently of recording on each call", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-search-features-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "coordinator");
  const workspace = join(base, "target");
  const config = async (directory, search) => {
    await mkdir(join(directory, ".pbot"), { recursive: true });
    await writeFile(join(directory, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { messages: false, search } }));
  };
  await config(root, true);
  await config(workspace, true);
  await writeFile(join(workspace, "guide.md"), "Orion document");
  const env = { PATH: process.env.PATH, HOME: base, PBOT_WORKSPACE_ROOT: root };
  await recordMessageCapture(workspace, "codex", { kind: "input", sessionId: "target", text: "Orion message" });
  const client = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], { cwd: root, env }));
  t.after(() => client.close());
  await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const search = () => client.call("workspace_search", { workspace, query: "Orion" });
  const read = (await search()).data.conversations.items[0].timelines[0].read;
  for (const [coordinator, target] of [[false, true], [true, false], [false, false], [true, true]]) {
    await config(root, coordinator);
    await config(workspace, target);
    const result = await search();
    assert.equal(result.isError, !(coordinator && target));
    if (!result.isError) {
      assert.equal(result.data.docs.total, 1);
      assert.equal(result.data.conversations.totalSessions, 1);
    }
    assert.equal((await client.call("workspace_thread", read)).isError, !(coordinator && target));
  }
});
