import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { dshHost } from "../helpers/dsh-host.mjs";
import * as pbot from "../../dist/dsh.js";
import { initializeWorkspaceConfig } from "../../dist/services/workspace/workspace-config.js";
import { readWorkspaceMessages, searchWorkspaceMessages } from "../../dist/services/messages/message-query.js";

function emitDshExchange(session, turn, question, answer) {
  session.append("turn/start", { turn });
  session.append("step/start", { turn, step: 1 });
  session.append("user/message", createUserMessage({ content: [{ type: "text", text: question }], source: { kind: "user" } }), { surfaceOp: "append" });
  session.append("assistant/message", {
    turn,
    step: 1,
    interrupted: false,
    message: createAssistantMessage({ content: [{ type: "text", text: answer }], source: { provider: "deepseek-official", model: "deepseek-flash" } }),
    stream: [
      { type: "text-chunks", index: 0, time0: Date.now(), dt: [0], texts: [answer] },
      { type: "chunk", time: Date.now(), chunk: { type: "finish", reason: { kind: "stop" } } },
    ],
  }, { surfaceOp: "append" });
  session.append("step/end", { turn, step: 1 });
  session.append("turn/end", { turn, reason: { kind: "completed" } });
}

test("dsh records root-session YAML messages and exposes /pbot search, /pbot message, and workspace_search tool", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-dsh-messages-")));
  const saved = { DSH_HOME: process.env.DSH_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, HOME: process.env.HOME };
  Object.assign(process.env, { HOME: join(root, "user"), XDG_DATA_HOME: join(root, "user/data"), DSH_HOME: join(root, "home") });
  await initializeWorkspaceConfig(root);
  await mkdir(join(root, "knowledge"), { recursive: true });
  await writeFile(join(root, "knowledge/notes.md"), "# 知识库\n\n包含 DSH_DOC_FACT。\n");
  const host = await dshHost(join(root, "sessions"));
  t.after(async () => {
    await host.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  await host.ctx.plugin(pbot);
  const parentHandle = await host.ctx.agents.create({
    sessionId: randomUUID(),
    meta: { cwd: root },
    agentOptions: { provider: "not-configured", model: "none" },
  });
  const parent = parentHandle.agent;
  t.after(() => parentHandle.dispose());

  assert.ok(host.ctx.tools.getAll(parent).some(tool => tool.name === "mcp__pbot__workspace_search"));
  assert.ok(host.ctx.tools.getAll(parent).some(tool => tool.name === "mcp__pbot__workspace_thread"));
  assert.equal(host.ctx.tools.getAll(parent).some(tool => tool.name === "pbot_history"), false);

  emitDshExchange(parent.session, 1, "请记录这条 dsh 对话", "已经记录完成。");
  await host.ctx.sessions.flush(parent.session);

  const msgNames = (await readdir(join(root, ".pbot/messages"), { recursive: true })).filter(name => name.endsWith(".yaml"));
  assert.equal(msgNames.length, 1);
  assert.ok(msgNames[0].includes("/dsh-"));

  const signal = new AbortController().signal;
  const runCmd = async command => {
    const output = await host.ctx.commands.execute(parent, command, [], signal);
    assert.equal(output.result.kind, "success", output.result.text);
    return JSON.parse(output.result.text);
  };

  assert.ok(!host.ctx.tools.getAll(parent).some(tool => tool.name === "workspace_search" || tool.name === "workspace_thread"));
  const { results: [{ result: mcpSearch }] } = await host.ctx.tools.execute({
    agent: parent, signal, calls: [{ type: "tool-call", id: randomUUID(), name: "mcp__pbot__workspace_search",
      arguments: JSON.stringify({ query: "DSH_DOC_FACT", exact: true }) }],
  });
  assert.ok(JSON.stringify(mcpSearch).includes("knowledge/notes.md"), JSON.stringify(mcpSearch));

  const status = await runCmd("/pbot message status");
  assert.equal(status.count, 1);
  assert.equal(status.legacyCount, 0);

  const migrateEmpty = await runCmd("/pbot message migrate --dry-run");
  assert.equal(migrateEmpty.dryRun, true);
  assert.equal(migrateEmpty.moved.length, 0);

  const docSearch = await runCmd("/pbot search DSH_DOC_FACT");
  assert.equal(docSearch.docs.total, 1);
  assert.equal(docSearch.docs.items[0].path, "knowledge/notes.md");

  const searchResult = await runCmd('/pbot message {"query":"请记录这条 dsh 对话","full":true}');
  assert.equal(searchResult.conversations.totalSessions, 1);
  assert.ok(searchResult.conversations.items[0].path.startsWith(".pbot/messages/"));
  assert.ok(searchResult.conversations.items[0].path.endsWith(".yaml"));

  const threadResult = await runCmd(`/pbot message thread ${searchResult.conversations.items[0].id}`);
  assert.equal(threadResult.turns.length, 1);
  assert.deepEqual(threadResult.turns[0].inputs, ["请记录这条 dsh 对话"]);

  const msgSearch = searchWorkspaceMessages(root, { query: "请记录这条 dsh 对话" });
  assert.equal(msgSearch.total, 1);
  const readNode = readWorkspaceMessages(root, msgSearch.matches[0].id);
  assert.equal(readNode.kind, "exchange");
  assert.deepEqual(readNode.inputs, ["请记录这条 dsh 对话"]);
  assert.equal(readNode.assistant, "已经记录完成。");

  const lock = join(root, ".pbot/messages/.write-dsh");
  await mkdir(lock);
  emitDshExchange(parent.session, 2, "写锁期间的提问", "写锁释放后的回答");
  const release = delay(150).then(() => rmdir(lock));
  try {
    await host.ctx.sessions.flush(parent.session);
    const queued = searchWorkspaceMessages(root, { query: "写锁期间的提问" });
    assert.equal(queued.total, 1);
    assert.equal(readWorkspaceMessages(root, queued.matches[0].id).assistant, "写锁释放后的回答");
  } finally {
    await release;
  }
});
