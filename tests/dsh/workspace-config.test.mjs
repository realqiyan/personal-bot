import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { assembleContextFor } from "@deepseek-ai/dsh-agent";
import * as pbot from "../../dist/dsh.js";
import { initializeWorkspaceConfig, workspaceConfigPath } from "../../dist/services/workspace/workspace-config.js";
import { dshHost } from "../helpers/dsh-host.mjs";
import { bundledSkills } from "../helpers/bundled-skills.mjs";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";

const expectedMcpTools = [
  "mcp__pbot__worker_create",
  "mcp__pbot__worker_close",
  "mcp__pbot__worker_send",
  "mcp__pbot__worker_reply",
  "mcp__pbot__worker_result",
  "mcp__pbot__worker_discover",
];

test("one dsh profile applies workspace opt-in independently, mounts split MCP worker_* tools, and leaves native subagents intact", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-dsh-config-")));
  const saved = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, DSH_HOME: process.env.DSH_HOME };
  Object.assign(process.env, { HOME: join(root, "user"), XDG_DATA_HOME: join(root, "user/data"), DSH_HOME: join(root, "home") });
  const host = await dshHost(join(root, "sessions"), { presets: true });
  const signal = new AbortController().signal;
  try {
    const onebase = join(root, "onebase"), other = join(root, "other"), nested = join(onebase, "projects", "child"), invalid = join(root, "invalid");
    for (const directory of [onebase, other, nested, invalid]) await mkdir(directory, { recursive: true });
    await initializeWorkspaceConfig(onebase);
    const duty = randomUUID();
    await writeWorkerTemplates(onebase, { review: { description: duty, create: { backend: "codex" } } });
    await initializeWorkspaceConfig(invalid);
    await writeFile(workspaceConfigPath(invalid), '{"enabled":"true"}');
    const create = cwd => host.ctx.agents.create({ sessionId: randomUUID(), meta: { cwd, agentPreset: "pbot-test-standard" },
      agentOptions: { provider: "not-configured", model: "none" },
      setup: async ctx => { await host.ctx.agentPresets.mount(ctx, "pbot-test-standard"); } });
    const handles = [await create(onebase), await create(other)];
    let extension = await host.ctx.plugin(pbot);
    handles.push(await create(nested), await create(invalid));
    const status = async agent => JSON.parse((await host.ctx.commands.execute(agent, "/pbot status", [], signal)).result.text);
    for (let index = 0; index < handles.length; index++) {
      const agent = handles[index].agent, enabled = index === 0;
      const view = await status(agent);
      assert.equal(view.enabled, enabled);
      assert.equal(view.state, index === 3 ? "error" : enabled ? "running" : "disabled");
      if (!enabled && index !== 3) assert.equal(view.nextStep, "/pbot init");
      const toolNames = host.ctx.tools.getAll(agent).map(tool => tool.name);
      assert.equal(toolNames.includes("mcp__pbot__workspace_search"), enabled);
      for (const mcpTool of expectedMcpTools) assert.equal(toolNames.includes(mcpTool), enabled, mcpTool);
      assert.equal(toolNames.includes("mcp__pbot__pbot_worker"), false);
      assert.equal(toolNames.includes("pbot_agent"), false);
      assert.equal(toolNames.includes("pbot_team"), false);
      // Native tools including native subagent_fork stay untouched.
      assert.ok(toolNames.includes("read"));
      assert.ok(toolNames.includes("subagent_fork"));
      const skills = await host.ctx.skills.list({ scope: agent, cwd: agent.session.header.cwd });
      assert.equal(skills.some(skill => skill.provider === "pbot"), enabled);
      const context = await host.ctx.systemPrompt.assemble(assembleContextFor(agent, signal));
      assert.equal(context.sections.map(section => section.text).join("\n").split(duty).length - 1, enabled ? 1 : 0);
      assert.equal(context.sections.some(section => section.name === "pbot:workspace"), enabled);
      assert.equal(agent.session.snapshotEvents().some(event => event.type === "turn/start"), false);
    }
    const agent = handles[0].agent;
    for (const name of bundledSkills) {
      const skill = await host.ctx.skills.get(name, { scope: agent, cwd: onebase });
      assert.equal(skill.provider, "pbot");
      assert.ok(skill.content.trim());
      assert.ok((await readFile(skill.path, "utf8")).includes(skill.content.trim()));
    }
    const { results: [{ result }] } = await host.ctx.tools.execute({
      agent, signal, calls: [{ type: "tool-call", id: randomUUID(), name: "mcp__pbot__worker_discover",
        arguments: JSON.stringify({ target: "templates" }) }],
    });
    assert.ok(JSON.stringify(result).includes(duty), JSON.stringify(result));
    const nextDuty = randomUUID();
    await writeWorkerTemplates(onebase, { review: { description: nextDuty, create: { backend: "pi" } } });
    const updated = await host.ctx.systemPrompt.assemble(assembleContextFor(handles[0].agent, signal));
    const role = updated.sections.find(section => section.name === "pbot:role").text;
    assert.equal(role.split(nextDuty).length - 1, 1);
    assert.equal(role.includes(duty), false);
    assert.equal(typeof (await status(handles[3].agent)).configuration.error, "string");
    await assert.rejects(host.ctx.commands.execute(handles[1].agent, "/pbot worker status", [], signal));
    assert.deepEqual(await readdir(other), []);
    assert.deepEqual(await readdir(nested), []);
    const sibling = await create(other); handles.push(sibling);
    const initialized = await Promise.all([handles[1].agent, sibling.agent].map(agent =>
      host.ctx.commands.execute(agent, "/pbot init", [], signal)));
    for (const result of initialized) assert.equal(JSON.parse(result.result.text).state, "running");
    assert.equal((await status(sibling.agent)).enabled, true);
    assert.ok(host.ctx.tools.getAll(sibling.agent).some(tool => tool.name === "mcp__pbot__workspace_search"));
    for (const mcpTool of expectedMcpTools) {
      assert.ok(host.ctx.tools.getAll(sibling.agent).some(tool => tool.name === mcpTool), mcpTool);
    }
    assert.equal((await status(handles[2].agent)).enabled, false);
    assert.deepEqual(JSON.parse(await readFile(workspaceConfigPath(other), "utf8")), {
      enabled: true,
      features: { prompts: true, skills: true, mcp: true, messages: true },
    });
    await assert.rejects(host.ctx.commands.execute(handles[3].agent, "/pbot init", [], signal));
    assert.equal(await readFile(workspaceConfigPath(invalid), "utf8"), '{"enabled":"true"}');
    await writeFile(workspaceConfigPath(onebase), '{"enabled":true,"features":{"skills":false}}');
    await extension.dispose();
    extension = await host.ctx.plugin(pbot);
    const catalog = await host.ctx.skills.list({ scope: agent, cwd: onebase });
    assert.ok(catalog.every(skill => skill.provider !== "pbot"));
    assert.ok(host.ctx.tools.getAll(agent).some(tool => tool.name === "mcp__pbot__worker_discover"));
    const withoutSkills = await host.ctx.systemPrompt.assemble(assembleContextFor(agent, signal));
    assert.ok(withoutSkills.sections.some(section => section.text.includes(nextDuty)));
    await writeFile(workspaceConfigPath(onebase), '{"enabled":false}');
    await initializeWorkspaceConfig(other);
    // Current instances keep their captured configuration until the native component is reloaded.
    assert.equal((await status(handles[0].agent)).enabled, true);
    await extension.dispose();
    extension = await host.ctx.plugin(pbot);
    assert.equal((await status(handles[0].agent)).enabled, false);
    assert.equal((await status(handles[1].agent)).enabled, true);
    assert.equal(host.ctx.tools.getAll(handles[0].agent).some(tool => tool.name === "mcp__pbot__workspace_search"), false);
    for (const mcpTool of expectedMcpTools) {
      assert.equal(host.ctx.tools.getAll(handles[0].agent).some(tool => tool.name === mcpTool), false, mcpTool);
    }
    assert.equal(host.ctx.tools.getAll(handles[1].agent).some(tool => tool.name === "mcp__pbot__workspace_search"), true);
    for (const mcpTool of expectedMcpTools) {
      assert.equal(host.ctx.tools.getAll(handles[1].agent).some(tool => tool.name === mcpTool), true, mcpTool);
    }
    await extension.dispose();
    for (const handle of handles) await handle.dispose();
  } finally {
    await host.close();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});

test("dsh reaches workspace servers only through pbot and independently gates all three tool groups", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-dsh-mcp-features-")));
  const saved = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, DSH_HOME: process.env.DSH_HOME };
  Object.assign(process.env, { HOME: join(root, "user"), XDG_DATA_HOME: join(root, "user/data"), DSH_HOME: join(root, "home") });
  const host = await dshHost(join(root, "sessions"), { presets: true });
  const signal = new AbortController().signal;
  try {
    const fullWs = join(root, "full");
    const workerOnlyWs = join(root, "worker-only");
    const stdioBin = join(root, "mini-mcp.mjs");
    const key = "PBOT_DSH_TEST_" + randomUUID().replaceAll("-", "");
    process.env[key] = stdioBin;
    t.after(() => { delete process.env[key]; });
    await Promise.all([
      mkdir(join(fullWs, ".pbot"), { recursive: true }),
      mkdir(join(workerOnlyWs, ".pbot"), { recursive: true }),
      writeFile(stdioBin, `#!/usr/bin/env node
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => {
  buf += c;
  for (;;) {
    const i = buf.indexOf("\\n");
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mini", version: "1.0.0" } } }) + "\\n");
    else if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_tool", description: "Ping", inputSchema: { type: "object" } }] } }) + "\\n");
    else if (msg.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong" }] } }) + "\\n");
    else process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  }
});
`, { mode: 0o755 }),
    ]);
    await writeFile(workspaceConfigPath(fullWs), JSON.stringify({ enabled: true }));
    await writeFile(join(fullWs, ".pbot/mcp.json"), JSON.stringify({
      mcpServers: { mini: { command: process.execPath, args: ["${" + key + "}"] } },
    }));
    await writeFile(workspaceConfigPath(workerOnlyWs), JSON.stringify({
      enabled: true,
      features: { prompts: false, skills: false, mcp: false, search: false },
    }));
    await writeFile(join(workerOnlyWs, ".pbot/mcp.json"), JSON.stringify({
      mcpServers: { mini: { command: process.execPath, args: [stdioBin] } },
    }));
    const duty = randomUUID();
    await writeWorkerTemplates(workerOnlyWs, { review: { description: duty, create: { backend: "codex" } } });

    const extension = await host.ctx.plugin(pbot);
    const create = cwd => host.ctx.agents.create({
      sessionId: randomUUID(),
      meta: { cwd, agentPreset: "pbot-test-standard" },
      agentOptions: { provider: "not-configured", model: "none" },
      setup: async ctx => { await host.ctx.agentPresets.mount(ctx, "pbot-test-standard"); },
    });
    const fullHandle = await create(fullWs);
    const workerOnlyHandle = await create(workerOnlyWs);

    const fullTools = host.ctx.tools.getAll(fullHandle.agent).map(tool => tool.name);
    assert.equal(fullTools.includes("mcp__mini__ping_tool"), false);
    assert.ok(fullTools.includes("mcp__pbot__shared_tool_discover"));
    assert.ok(fullTools.includes("mcp__pbot__shared_tool_call"));
    assert.ok(fullTools.includes("mcp__pbot__worker_create"));
    const { results: [{ result }] } = await host.ctx.tools.execute({
      agent: fullHandle.agent, signal, calls: [{ type: "tool-call", id: randomUUID(), name: "mcp__pbot__shared_tool_call",
        arguments: JSON.stringify({ server: "mini", tool: "ping_tool" }) }],
    });
    assert.ok(JSON.stringify(result).includes("pong"), JSON.stringify(result));

    // Worker-only workspace: NO prompts, NO pbot skills, NO native mini MCP, NO shared_tool_*; ONLY worker_* stays active.
    const workerOnlyTools = host.ctx.tools.getAll(workerOnlyHandle.agent).map(tool => tool.name);
    assert.equal(workerOnlyTools.includes("mcp__pbot__workspace_search"), false);
    assert.ok(workerOnlyTools.includes("mcp__pbot__worker_create"));
    assert.ok(workerOnlyTools.includes("mcp__pbot__worker_discover"));
    assert.equal(workerOnlyTools.includes("mcp__pbot__shared_tool_discover"), false);
    assert.equal(workerOnlyTools.includes("mcp__mini__ping_tool"), false);
    const workerOnlySkills = await host.ctx.skills.list({ scope: workerOnlyHandle.agent, cwd: workerOnlyWs });
    assert.equal(workerOnlySkills.some(skill => skill.provider === "pbot"), false);
    const workerOnlyPrompt = await host.ctx.systemPrompt.assemble(assembleContextFor(workerOnlyHandle.agent, signal));
    assert.equal(workerOnlyPrompt.sections.some(section => section.name === "pbot:workspace"), false);
    assert.ok(workerOnlyPrompt.sections.every(section => !section.text.includes(duty)));
    const found = await host.ctx.commands.execute(workerOnlyHandle.agent, '/pbot worker discover {"target":"templates"}', [], signal);
    assert.equal(JSON.parse(found.result.text).templates[0].description, duty);

    await writeFile(workspaceConfigPath(fullWs), JSON.stringify({ enabled: true, features: { workers: false } }));
    await writeWorkerTemplates(fullWs, { reviewer: { description: duty, create: { backend: "dsh" } } });
    const noWorkers = await create(fullWs);
    const otherTools = host.ctx.tools.getAll(noWorkers.agent).map(tool => tool.name);
    assert.equal(otherTools.includes("mcp__mini__ping_tool"), false);
    assert.ok(otherTools.includes("mcp__pbot__shared_tool_call"));
    assert.ok(otherTools.includes("mcp__pbot__workspace_search"));
    assert.equal(otherTools.some(name => name.startsWith("mcp__pbot__worker_")), false);
    const prompt = await host.ctx.systemPrompt.assemble(assembleContextFor(noWorkers.agent, signal));
    assert.ok(prompt.sections.some(section => section.name === "pbot:role"));
    assert.ok(prompt.sections.every(section => !section.text.includes(duty)));
    await assert.rejects(host.ctx.commands.execute(noWorkers.agent, "/pbot worker status", [], signal),
      error => error.message.includes(fullWs));
    await noWorkers.dispose();

    await writeFile(workspaceConfigPath(fullWs), '{"enabled":true,"features":{"workers":false,"search":false}}');
    const sharedOnly = await create(fullWs);
    assert.deepEqual(host.ctx.tools.getAll(sharedOnly.agent).map(tool => tool.name).filter(name => name.startsWith("mcp__")).sort(),
      ["mcp__pbot__shared_tool_call", "mcp__pbot__shared_tool_discover"]);
    await sharedOnly.dispose();

    await extension.dispose();
    await fullHandle.dispose();
    await workerOnlyHandle.dispose();
  } finally {
    await host.close();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});

test("dsh serves workspace history without native session query or skills services", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-dsh-minimal-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, DSH_HOME: process.env.DSH_HOME };
  Object.assign(process.env, { HOME: join(root, "user"), XDG_DATA_HOME: join(root, "user/data"), DSH_HOME: join(root, "home") });
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const host = await dshHost(join(root, "sessions"), { skills: false, sessionQuery: false });
  try {
    await mkdir(join(root, ".pbot"));
    await writeFile(workspaceConfigPath(root), JSON.stringify({ enabled: true, features: { workers: false, mcp: false } }));
    await host.ctx.plugin(pbot);
    const handle = await host.ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: root }, agentOptions: { provider: "unconfigured", model: "none" },
    });
    try {
      const reply = await host.ctx.commands.execute(handle.agent, "/pbot message status", [], new AbortController().signal);
      assert.equal(reply.result.kind, "success");
      assert.equal(JSON.parse(reply.result.text).count, 0);
      const searchRegistered = () => host.ctx.tools.getAll(handle.agent).some(tool => tool.name === "mcp__pbot__workspace_search");
      assert.ok(searchRegistered());
      const context = await host.ctx.systemPrompt.assemble(assembleContextFor(handle.agent, new AbortController().signal));
      assert.ok(context.sections.some(section => section.name === "pbot:workspace"));
      const { default: Skills } = await import("@deepseek-ai/dsh-skill");
      const skills = await host.ctx.plugin(Skills);
      try {
        await t.waitFor(async () => {
          const list = await skills.ctx.skills.list({ scope: handle.agent, cwd: root });
          assert.ok(list.some(item => item.provider === "pbot"));
        }, { interval: 10, timeout: 3000 });
      } finally { await skills.dispose(); }
      assert.ok(searchRegistered());
    } finally { await handle.dispose(); }
  } finally { await host.close(); }
});
