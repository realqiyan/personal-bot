import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { host } from "../helpers/pi-host.mjs";
import { writeWorkerTemplates } from "../helpers/worker-templates.mjs";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { MessageFiles } from "../../dist/storage/message-files.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { resourceRoot } from "../../dist/common/paths.js";
import { buildSystemPrompt } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";

test("Pi declares only pbot for workspace servers and connects to the selected tool on demand", async t => {
  const { root, session, api } = await host(t, { prepare: async root => {
    const docs = join(root, "docs");
    await mkdir(join(docs, ".pbot"), { recursive: true });
    await writeFile(join(docs, ".pbot/config.json"), '{"enabled":true,"features":{"mcp":false,"workers":false}}');
    await writeFile(join(root, ".pbot/config.json"), '{"enabled":true,"features":{"search":false,"workers":false}}');
    await writeFile(join(root, ".pbot/mcp.json"), JSON.stringify({ mcpServers: {
      docs: { command: process.execPath, args: [resolve("lib/extension/mcp.js")], env: { PBOT_WORKSPACE_ROOT: docs } },
      http: { url: "${PBOT_TEST_ABSENT_URL}", description: "remote" },
    } }));
  } });
  await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: root });
  assert.deepEqual(api.getMcpServers().map(server => server.name), ["pbot"]);
  const tools = session.agent.state.tools.filter(tool => tool.name.startsWith("mcp__"));
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["mcp__pbot__shared_tool_call", "mcp__pbot__shared_tool_discover"]);
  const [discover, call] = ["discover", "call"].map(action => tools.find(tool => tool.name.endsWith("_" + action)));
  const list = JSON.parse((await discover.execute("servers", {})).content[0].text);
  assert.deepEqual(list.servers.map(item => item.name), ["docs", "http"]);
  const reply = await call.execute("search", { server: "docs", tool: "workspace_search", arguments: { exact: true, query: "probe" } });
  assert.equal(JSON.parse(JSON.parse(reply.content[0].text).content[0].text).docs.total, 0);
  assert.equal((await discover.execute("missing", { server: "http" })).isError, true);
});

test("Pi without Personal Bot configured does not activate from AGENTS.md or legacy files", async t => {
  const { root, session, loader, errors } = await host(t, { enabled: false, prepare: async root => {
    await writeFile(join(root, "AGENTS.md"), "User instructions");
    await mkdir(join(root, ".legacy"));
    await writeFile(join(root, ".legacy/workspace.json"), '{"format":"legacy/1","status":"ready"}');
  } });
  assert.deepEqual(session.getAllTools().filter(tool => tool.name.startsWith("pbot_")), []);
  assert.equal(loader.getSkills().skills.length, 0);
  const started = await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: root });
  assert.equal(Object.hasOwn(started.systemPromptOptions.sections, "pbot_environment"), false);
  assert.deepEqual(errors, []);
});

test("Pi archives images in a user turn with no prompt text", async t => {
  const { root, session } = await host(t);
  const images = [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9UvEYaAAAAAASUVORK5CYII=" }];
  await session._prepareRun({ messageType: "user", prompt: "", images });
  const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
  const [archive] = files.list("pi");
  assert.equal(archive?.sessionId, session.sessionManager.getSessionId());
  assert.deepEqual(archive.exchanges[0].inputs, ["[图片]"]);
});

test("native autocomplete exposes current command contracts", async t => {
  const { root, session } = await host(t);
  const command = session.extensionRunner.getRegisteredCommands().find(command => command.name === "pbot");
  assert.ok(command);
  const autocomplete = new CombinedAutocompleteProvider([command], root);
  const suggest = text => autocomplete.getSuggestions([text], 0, text.length, { force: false });
  const all = await suggest("/pbot ");
  assert.equal(all.prefix, "");
  assert.deepEqual(all.items.map(item => item.value), ["init", "status", "search", "message", "worker"]);
  const filtered = await suggest("/pbot st");
  assert.deepEqual(filtered.items.map(item => item.value), ["status"]);
  const completed = autocomplete.applyCompletion(["/pbot st"], 0, 8, filtered.items[0], filtered.prefix);
  assert.equal(completed.lines[0].trimEnd(), "/pbot status");
  for (const text of ["/pbot unknown", "/pbot upgrade", "/pbot init "]) {
    assert.equal(await suggest(text), null);
  }
});

for (const legacy of [undefined, '{"format":"legacy/1","status":"pending"}', "invalid historical JSON"]) {
  test("an opted-in workspace enables workspace_search, registers unified MCP server, and preserves legacy state: " + (legacy ?? "empty"), async t => {
    const { root, loader, session, errors, api } = await host(t, { prepare: async root => {
      if (legacy === undefined) return;
      await mkdir(join(root, ".legacy"));
      await writeFile(join(root, ".legacy/workspace.json"), legacy);
    } });
    assert.deepEqual(loader.getExtensions().warnings ?? [], []);
    const started = await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: root });
    assert.doesNotThrow(() => buildSystemPrompt(started.systemPromptOptions));
    const environment = JSON.parse(started.systemPromptOptions.sections.pbot_environment);
    assert.deepEqual(environment, { host: "pi", workspaceRoot: root, resourceRoot });
    assert.deepEqual(errors, []);
    assert.ok(session.getAllTools().some(t => t.name === "mcp__pbot__workspace_search"));
    assert.equal(session.getAllTools().some(t => t.name.startsWith("pbot_")), false);
    assert.ok(api.getMcpServers().some(server => server.name === "pbot"));
    assert.ok(loader.getSkills().skills.length > 0);
    assert.deepEqual((await readdir(root)).sort(), legacy === undefined ? [".pbot"] : [".legacy", ".pbot"]);
    if (legacy !== undefined) assert.equal(await readFile(join(root, ".legacy/workspace.json"), "utf8"), legacy);
    await session.prompt("/pbot init");
    assert.deepEqual(errors, []);
    await writeFile(join(root, "AGENTS.md"), "User instructions");
    await session.prompt("/pbot init");
    assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), "User instructions");
    assert.ok(session.getAllTools().some(t => t.name === "mcp__pbot__workspace_search"));
  });
}

async function runScript(session, id, code, signal) {
  const model = session.model;
  assert.ok(model);
  session.sessionManager.appendMessage({ role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }], stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  session.agent.state.messages = session.sessionManager.buildSessionContext().messages;
  return session.agent.state.tools.find(tool => tool.name === "codemode").execute(id, { code }, signal);
}
function scriptValue(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  return JSON.parse(result.content.slice(1).map(part => part.text).join(""));
}

test("real codemode discovers Personal Bot and uses native CLI without initialization", async t => {
  const { session } = await host(t);
  await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: session.sessionManager.getCwd() });
  const result = await runScript(session, "native-tools", `
    const names = ALL_TOOLS.filter(tool => tool.name === "mcp__pbot__workspace_search" || tool.name === "mcp__pbot__workspace_thread").map(tool => tool.name).sort();
    const output = await tools.bash({ command: "printf '%s' 42" });
    const search = JSON.parse((await tools.mcp__pbot__workspace_search({})).content[0].text);
    return { names, search, output };
  `);
  const data = scriptValue(result);
  assert.deepEqual(data.names, ["mcp__pbot__workspace_search", "mcp__pbot__workspace_thread"]);
  assert.equal(data.search.docs.total, 0);
  assert.equal(data.search.conversations.totalSessions, 0);
  assert.ok(result.details.calls.every(call => call.status === "ok"));
});

test("native write works without extra workspace-boundary blocking", async t => {
  const { root, session } = await host(t);
  const result = await runScript(session, "file-edits", `
    await tools.write({ path: "projects/report.txt", content: "Research" });
    await tools.write({ path: "../outside/report.txt", content: "Outside" });
    return { ok: true };
  `);
  assert.equal(scriptValue(result).ok, true);
  assert.equal(await readFile(join(root, "projects/report.txt"), "utf8"), "Research");
  assert.equal(await readFile(join(root, "../outside/report.txt"), "utf8"), "Outside");
});

test("a coordinator can discover worker templates and pick up changes made by the workspace user", async t => {
  const templates = {
    review: { description: "Review payments", create: { backend: "codex", workspace: "../payments" } },
    notes: { description: "Index notes", create: { backend: "pi", workspace: "~/notes" } },
  };
  const { root, session } = await host(t, { prepare: root => writeWorkerTemplates(root, templates) });
  await session._prepareRun({ messageType: "user", prompt: "Find the payments reviewer" });
  const discover = async id => scriptValue(await runScript(session, id, `
    const result = await tools.mcp__pbot__worker_list({ kind: "templates" });
    return JSON.parse(result.content[0].text).templates;
  `));
  const previous = await discover("before-update");
  templates.review.description = "Review refunds";
  const file = await writeWorkerTemplates(root, templates);
  const current = await discover("after-update");
  const [notes, review, general] = current;
  assert.equal(general.templateId, "general");
  assert.deepEqual(notes, previous[0]);
  assert.equal(previous[1].description, "Review payments");
  assert.equal(review.description, "Review refunds");
  assert.equal(review.workspace, join(root, "../payments"));
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), templates);
  assert.deepEqual(await readdir(join(root, ".pbot/worker")), ["templates.json"]);
});

test("remaining tool declarations and structured outputs match their contracts", async t => {
  const { session } = await host(t);
  await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: session.sessionManager.getCwd() });
  const tools = session.agent.state.tools.filter(t => t.name === "mcp__pbot__workspace_search" || t.name === "mcp__pbot__workspace_thread");
  assert.deepEqual(tools.map(t => t.name).sort(), ["mcp__pbot__workspace_search", "mcp__pbot__workspace_thread"]);
  for (const tool of JSON.parse(JSON.stringify(convertResponsesTools(tools)))) {
    assert.equal(tool.parameters.type, "object", tool.name);
    for (const keyword of ["anyOf", "oneOf", "allOf"]) assert.equal(tool.parameters[keyword], undefined);
  }
  const search = tools.find(t => t.name === "mcp__pbot__workspace_search");
  const found = await search.execute("search", {});
  const payload = JSON.parse(found.content[0].text);
  assert.equal(payload.docs.total, 0);
  assert.equal(payload.conversations.totalSessions, 0);
  assert.equal(session.getAllTools().some(t => t.name === "workspace_search"), false);
  assert.equal((await search.execute("bad-scope", { scope: "summary" })).isError, true);
});

test("workspace shutdown invalidates previously acquired tools and unregisters MCP server", async t => {
  const { session, api } = await host(t);
  await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: session.sessionManager.getCwd() });
  const search = session.agent.state.tools.find(t => t.name === "mcp__pbot__workspace_search");
  assert.ok(api.getMcpServers().some(server => server.name === "pbot"));
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
  await assert.rejects(search.execute("stale", {}));
  assert.ok(!session.getCallableToolNames().includes("mcp__pbot__workspace_search"));
  assert.equal(api.getMcpServers().some(server => server.name === "pbot"), false);
});

test("Pi mounts one pbot server for any active tool group independently of message capture", async t => {
  const pi = await host(t, { workspaceEnabled: false });
  const { root, session } = pi;
  await mkdir(join(root, ".pbot"));
  for (const [workers, search, messages, mcp] of [
    [false, true, false, false], [true, false, true, false], [false, false, false, true],
    [true, true, true, true], [false, false, true, false],
  ]) {
    await writeFile(join(root, ".pbot/config.json"), JSON.stringify({
      enabled: true, features: { workers, search, messages, mcp },
    }));
    await session.reload();
    await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: root });
    const names = session.getCallableToolNames();
    const declared = session.agent.state.tools.map(tool => tool.name);
    assert.deepEqual(declared.filter(name => name.startsWith("mcp__pbot__")).sort(), names.filter(name => name.startsWith("mcp__pbot__")).sort());
    assert.equal(pi.api.getMcpServers().filter(server => server.name === "pbot").length, Number(workers || search || mcp));
    assert.equal(names.includes("mcp__pbot__shared_tool_discover"), mcp);
    assert.equal(names.includes("mcp__pbot__shared_tool_call"), mcp);
    assert.equal(names.includes("mcp__pbot__workspace_search"), search);
    assert.equal(names.includes("mcp__pbot__workspace_thread"), search);
    assert.equal(names.includes("mcp__pbot__worker_list"), workers);
    assert.ok(!names.includes("workspace_search") && !names.includes("workspace_thread"));
  }
});

test("Pi tree navigation preserves native fork paths in MCP search and thread across reload", async t => {
  const { root, session, errors } = await host(t);
  const manager = session.sessionManager;
  async function input(prompt) {
    await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt }, { cwd: root });
    return manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
  }
  async function call(name, args) {
    const tool = session.agent.state.tools.find(tool => tool.name === "mcp__pbot__workspace_" + name);
    const result = await tool.execute(name, args);
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  }
  await input("Start");
  const fork = await input("Redbird");
  const oldTip = await input("Stop everything");
  await session.navigateTree(fork);
  const newTip = await input("Bluebird");
  const path = tip => manager.getBranch(tip).filter(e => e.type === "message").map(e => e.message.content);
  assert.deepEqual(path(oldTip), ["Start", "Redbird", "Stop everything"]);
  assert.deepEqual(path(newTip), ["Start", "Bluebird"]);
  assert.equal((await call("search", { query: "Bluebird Redbird Saffron", scope: "messages" })).conversations.totalSessions, 0);
  for (const [query, tip] of [["Bluebird", newTip], ["Redbird", oldTip]]) {
    const hit = (await call("search", { query, exact: true })).conversations.items[0];
    const page = await call("thread", hit.timelines[0].read);
    assert.equal(page.totalBranches, 2);
    assert.deepEqual(page.turns.flatMap(turn => turn.inputs), path(tip));
  }
  manager.appendMessage({ role: "user", content: "Intervention", timestamp: Date.now() });
  await session.extensionRunner.emit({ type: "agent_settled" });
  await session.reload();
  await input("Continue");
  const hit = (await call("search", { query: "Continue", exact: true })).conversations.items[0];
  const page = await call("thread", hit.timelines[0].read);
  assert.deepEqual(page.turns.flatMap(turn => turn.inputs), ["Start", "Bluebird", "Intervention", "Continue"]);
  assert.deepEqual(errors, []);
});

test("Pi settling preserves the final reply and tree jumps cannot inherit a discarded answer", async t => {
  const { session, root } = await host(t);
  const manager = session.sessionManager;
  const prompt = async text => {
    await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: text }, { cwd: root });
    return manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  };
  await prompt("Start");
  const model = session.model;
  const reply = (text, stopReason) => manager.appendMessage({
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "text", text }], stopReason, timestamp: Date.now(),
  });
  const partial = reply("Partial", "error");
  await session.extensionRunner.emit({ type: "agent_end", messages: [] });
  reply("Completed", "stop");
  await session.extensionRunner.emit({ type: "agent_settled" });
  await prompt("Old path");
  await session.navigateTree(partial);
  await prompt("New path");
  const [archive] = new MessageFiles(join(root, ".pbot/messages"), "pi").list();
  assert.equal(archive.exchanges[0].assistant, "Completed");
  const paths = archive.branches.map(ids => ids.map(id => archive.exchanges.find(e => e.id === id).inputs[0]));
  assert.deepEqual(paths, [["Start", "Old path"], ["New path"]]);
});

test("Pi keeps the native parent across an aborted empty reply", async t => {
  const { session, root } = await host(t);
  const manager = session.sessionManager;
  async function input(prompt) {
    await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt }, { cwd: root });
    manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
  }
  await input("start");
  for (const content of [[{ type: "text", text: "temporary" }], []]) {
    manager.appendMessage({ role: "assistant", content, timestamp: Date.now(), stopReason: "aborted" });
  }
  await session.extensionRunner.emit({ type: "agent_settled" });
  await input("continue");
  const [archive] = new MessageFiles(join(root, ".pbot/messages"), "pi").list();
  assert.equal(archive.exchanges[0].assistant, undefined);
  assert.equal(archive.exchanges[0].completed, false);
  assert.deepEqual(archive.branches, [archive.exchanges.map(turn => turn.id)]);
});

for (const scenario of ["full history", "late activation", "repeated opening"]) {
  test(`Pi resumes a generated-ID archive across reload and tree navigation: ${scenario}`, async t => {
    const { session, root } = await host(t);
    const manager = session.sessionManager;
    const files = new MessageFiles(join(root, ".pbot/messages"), "pi");
    const sessionId = manager.getSessionId();
    const repeated = scenario === "repeated opening";
    if (repeated) {
      // The first archived Q&A also occurred before recording. Only the two-turn sequence is unique.
      manager.appendMessage({ role: "user", content: "Repeat", timestamp: Date.now() });
      manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "First" }], timestamp: Date.now(), stopReason: "stop" });
    }
    if (scenario !== "full history") {
      manager.appendMessage({ role: "user", content: "Before activation", timestamp: Date.now() });
    }
    const questions = [];
    for (const assistantText of ["First", "Second"]) {
      questions.push(manager.appendMessage({ role: "user", content: "Repeat", timestamp: Date.now() }));
      manager.appendMessage({ role: "assistant", content: [{ type: "text", text: assistantText }], timestamp: Date.now(), stopReason: "stop" });
      await recordMessageCapture(root, "pi", { kind: "input", sessionId, text: "Repeat" });
      await recordMessageCapture(root, "pi", { kind: "answer", sessionId, assistantText, completed: true });
    }
    const [old] = files.list();
    for (const prompt of ["Continue", "Next"]) {
      await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt }, { cwd: root });
      manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
      await session.extensionRunner.emit({ type: "agent_settled" });
      await session.reload();
    }
    const [archive] = files.list();
    assert.deepEqual(archive.exchanges.slice(0, 2), old.exchanges);
    assert.equal(archive.exchanges.length, 4);
    assert.deepEqual(archive.branches, [archive.exchanges.map(turn => turn.id)]);

    // Returning to the first reply must exclude both the second reply and the new native continuation.
    await session.navigateTree(questions[1]);
    await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "Fork" }, { cwd: root });
    const [forked] = files.list();
    const parent = repeated ? [] : [old.exchanges[0].id];
    assert.deepEqual(forked.branches, [...archive.branches, [...parent, forked.exchanges.at(-1).id]]);
  });
}

test("Pi never guesses between identical generated-ID branches", async t => {
  const { session, root } = await host(t);
  const manager = session.sessionManager;
  const sessionId = manager.getSessionId();
  const branches = ["aaaaaaaa", "bbbbbbbb"].map(id => [{
    entryIds: ["pi:1234567890000:" + id], inputs: ["Repeat"], from: "", to: "", completed: false,
  }]);
  await recordMessageCapture(root, "pi", { kind: "session", session: { sessionId, name: "", branches } });
  manager.appendMessage({ role: "user", content: "Repeat", timestamp: Date.now() });
  await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "Continue" }, { cwd: root });
  const [archive] = new MessageFiles(join(root, ".pbot/messages"), "pi").list();
  assert.deepEqual(archive.branches.map(path => path.length), [1, 1, 1]);
});
