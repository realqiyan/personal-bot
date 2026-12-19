import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { schema } from "../../dist/common/schema.js";
import { runMessageCommand, runSearchCommand } from "../../dist/extension/messages/command.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { searchParameters, threadParameters, searchInput, threadInput, searchResultSchema } from "../../dist/tools/search/contract.js";
import { McpClient } from "../helpers/mcp-client.mjs";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-contract-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  const features = { messages: false, search: true, workers: false, mcp: false };
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, features }));
  const env = { PATH: process.env.PATH, PBOT_WORKSPACE_ROOT: root, HOME: root };
  const client = new McpClient(spawn(process.execPath, [resolve("lib/extension/mcp.js")], { cwd: root, env }));
  t.after(() => client.close());
  await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "contracts", version: "1" } });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "--json", ...args],
    { env, cwd: root, encoding: "utf8", stdio: "pipe" }));
  return { root, features, client, cli };
}

test("command and MCP contracts agree on common fields and bounds while routing stays protocol-specific", async t => {
  const { client, root } = await fixture(t);
  const tools = (await client.request("tools/list")).result.tools;
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  for (const [name, command, parse, valid, invalid] of [
    ["workspace_search", searchParameters, searchInput,
      [{}, { limit: 50, sessionOffset: 0 }, { scope: "messages", exact: true, host: "pi" }],
      [{ scope: "bogus" }, { exact: 1 }, { limit: 51 }, { sessionOffset: unsafe }, { host: "?" }, { host: "a_b" }, { extra: true }]],
    ["workspace_thread", threadParameters, threadInput,
      [{ id: "session" }, { id: "session", view: "turns", branch: 1, fromTurn: 1, limit: 100 }, { id: "s:0:x", before: 20, after: 30 }],
      [{}, { id: "" }, { id: "s", branch: unsafe }, { id: "s", fromTurn: unsafe }, { id: "s", after: 31 }, { id: "s", limit: 0 }]],
  ]) {
    const tool = tools.find(item => item.name === name);
    const validate = schema(tool.inputSchema);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, name === "workspace_search");
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [...Object.keys(command.properties), "workspace"].sort());
    for (const args of valid) {
      assert.equal(validate(args), true);
      assert.deepEqual(parse(args), args);
      assert.equal(validate({ ...args, workspace: root }), true);
      assert.throws(() => parse({ ...args, workspace: root }));
    }
    for (const args of invalid) {
      assert.equal(validate(args), false);
      assert.throws(() => parse(args));
      assert.equal((await client.call(name, args)).isError, true);
    }
  }
});

test("CLI, host commands and stdio agree on results, branch pages and root path semantics", async t => {
  const { client, root, features, cli } = await fixture(t);
  await writeFile(join(root, "release.md"), "index setup Orion");
  for (const text of ["Orion", "Pause", "Resume"]) {
    await recordMessageCapture(root, "pi", { kind: "input", sessionId: "sample", text });
  }
  const signal = new AbortController().signal;
  for (const [options, flags, counts] of [
    [{}, [], [0, 1]],
    [{ scope: "all" }, ["--scope", "all"], [1, 1]],
    [{ pathPrefix: "." }, ["--path", "."], [1, 0]],
    [{ pathPrefix: "./" }, ["--path", "./"], [1, 0]],
  ]) {
    const result = (await client.call("workspace_search", options)).data;
    assert.deepEqual([result.docs.total, result.conversations.totalSessions], counts);
    assert.deepEqual(cli("search", ...flags), result);
    assert.deepEqual(await runSearchCommand({ root, features }, JSON.stringify(options), signal), result);
  }
  const args = { query: "Orion", exact: true, limit: 1 };
  const found = (await client.call("workspace_search", args)).data;
  assert.deepEqual(cli("search", "Orion", "--exact", "--limit", "1"), found);
  assert.deepEqual(await runSearchCommand({ root, features }, JSON.stringify(args), signal), found);
  assert.equal(found.conversations.totalSessions, 1);
  for (const word of ["index", "setup"]) {
    assert.equal(cli("search", "--", word).docs.items[0].path, "release.md");
  }
  let read = { ...found.conversations.items[0].timelines[0].read, limit: 1 };
  const seen = [];
  while (read && seen.length < 4) {
    const page = (await client.call("workspace_thread", read)).data;
    assert.deepEqual(await runMessageCommand({ root, features }, "thread " + JSON.stringify(read), signal), page);
    assert.deepEqual(cli("message", "thread", read.id, "--branch", String(read.branch), "--limit", "1",
      "--from-turn", String(read.fromTurn), "--expected-turn-id", read.expectedTurnId), page);
    seen.push(page.turns[0].inputs[0]);
    read = page.next;
  }
  assert.deepEqual(seen, ["Orion", "Pause", "Resume"]);
});

test("CLI and stdio print identical search rows and accept the same read and next objects", async t => {
  const { client, root, cli } = await fixture(t);
  const validResult = schema(searchResultSchema);
  await writeFile(join(root, "notes.md"), '# Release notes\nOrion "release" [manual](https://example.org/manual)');
  for (const [i, text] of ["Orion release", "Wait for review", "Resume"].entries()) {
    await recordMessageCapture(root, "pi", { kind: "input", sessionId: "release", text, turnId: String(i) });
  }
  for (const full of [false, true]) {
    const query = "Orion release";
    const flags = full ? ["--full"] : [];
    const result = await client.call("workspace_search", { query, full });
    assert.ok(validResult(result.data), JSON.stringify(validResult.errors));
    const printed = execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "search", query, ...flags],
      { cwd: root, env: { HOME: root, PATH: process.env.PATH }, encoding: "utf8" });
    assert.equal(printed.trimEnd(), result.text);
    assert.deepEqual(cli("search", query, ...flags), result.data);
    const hit = result.data.conversations.items[0];
    const timeline = hit.timelines[0];
    const invalid = structuredClone(result.data);
    delete invalid.conversations.items[0].timelines[0].read;
    assert.equal(validResult(invalid), false);
    assert.equal(timeline.turns[0][full ? "speaker" : "match"], "user");
    assert.equal("path" in hit, full);
    assert.equal("id" in timeline.turns[0], full);
    assert.equal("id" in timeline.read, true);
    const read = { ...timeline.read, limit: 1 };
    const first = (await client.call("workspace_thread", read)).data;
    assert.deepEqual(cli("message", "thread", JSON.stringify(read)), first);
    const next = (await client.call("workspace_thread", first.next)).data;
    assert.deepEqual(cli("message", "thread", JSON.stringify(first.next)), next);
  }
});
