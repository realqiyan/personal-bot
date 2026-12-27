import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { McpClient } from "../helpers/mcp-client.mjs";

const { version } = JSON.parse(await readFile("package.json", "utf8"));
const bundled = ["project-maintenance", "tool-connections", "workspace-maintenance"];

async function createFixture(t, executable) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot native session ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const env = {
    HOME: root, PATH: join(root, "bin") + ":" + process.env.PATH,
    CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", npm_config_offline: "true",
  };
  await Promise.all([cwd, join(root, "bin"), env.CODEX_HOME].map(dir => mkdir(dir)));
  const cli = resolve("bin/pbot.mjs");
  await symlink(cli, join(root, "bin/pbot"));
  const run = (command, args) => execFileSync(command, args, { cwd, env, encoding: "utf8", timeout: 30_000 });
  try { run(executable, ["--version"]); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    t.skip(executable + " is not installed");
    return;
  }
  assert.equal(run("pbot", ["--version"]).trim(), version);
  run(process.execPath, [cli, "init"]);
  const role = randomUUID();
  await writeFile(join(cwd, "agents/coordinator.md"), role);
  const managed = ".pbot/skills/test-managed/SKILL.md";
  const native = ".agents/skills/test-native/SKILL.md";
  for (const [path, name] of [[managed, "test-managed"], [native, "test-native"]]) {
    await mkdir(join(cwd, path, ".."), { recursive: true });
    await writeFile(join(cwd, path), "---\nname: " + name + "\ndescription: Inspect fixture files\n---\n" + randomUUID());
  }
  return { cwd, env, run, role, managed, native };
}

function checkContext(text, fixture, { prompts, skills }) {
  for (const path of [fixture.managed, ...bundled.map(name => resolve("resources/skills", name, "SKILL.md"))]) {
    assert.equal(text.includes(path), skills, path);
  }
  assert.equal(text.split(fixture.role).length - 1, prompts ? 1 : 0);
}

test("Claude native session reports connected MCP tools and SessionStart skill and role context", async t => {
  const fixture = await createFixture(t, "claude");
  if (!fixture) return;
  for (const [enabled, skills] of [[true, true], [true, false], [false, false]]) {
    await writeFile(join(fixture.cwd, ".pbot/config.json"), JSON.stringify({ enabled, features: { skills } }));
    // /context is a local Claude command and does not call a model.
    const lines = fixture.run("claude", ["--plugin-dir", resolve("plugin"), "--include-hook-events", "--no-session-persistence",
      "--verbose", "--output-format", "stream-json", "-p", "/context"]).trim().split("\n").map(line => JSON.parse(line));
    const init = lines.find(row => row.subtype === "init");
    for (const name of bundled) {
      assert.ok(init.skills.includes("personal-bot:" + name));
      assert.ok(init.slash_commands.includes("personal-bot:" + name));
    }
    const server = init.mcp_servers.find(server => server.name === "plugin:personal-bot:pbot");
    assert.equal(server.status, "connected");
    for (const tool of ["worker_discover", "shared_tool_discover", "workspace_search"]) {
      assert.equal(init.tools.includes("mcp__plugin_personal-bot_pbot__" + tool), enabled, tool);
    }
    const start = lines.find(row => row.subtype === "hook_response" && row.hook_event === "SessionStart");
    assert.equal(start.exit_code, 0);
    const text = JSON.parse(start.stdout).hookSpecificOutput?.additionalContext ?? "";
    checkContext(text, fixture, { prompts: enabled, skills });
    assert.equal(text.includes(fixture.native), skills);
  }
});

test("Codex app-server exposes plugin MCP, native skills and trusted SessionStart context", async t => {
  const fixture = await createFixture(t, "codex");
  if (!fixture) return;
  fixture.run("codex", ["plugin", "marketplace", "add", resolve(".")]);
  fixture.run("codex", ["plugin", "add", "personal-bot@personal-bot"]);
  const config = join(fixture.env.CODEX_HOME, "config.toml");
  await appendFile(config, "\n[projects." + JSON.stringify(fixture.cwd) + ']\ntrust_level = "trusted"\n');
  // Check discovery before SessionStart hooks can contribute tool names.
  const modelInput = fixture.run("codex", ["debug", "prompt-input"]);
  const child = spawn("codex", ["app-server"], { cwd: fixture.cwd, env: { ...fixture.env, OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
    stdio: ["pipe", "pipe", "ignore"] });
  const client = new McpClient(child);
  const request = async (method, params) => {
    const response = await client.request(method, params);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result;
  };
  try {
    await request("initialize", { clientInfo: { name: "pbot-test", version }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    const { data: [catalog] } = await request("skills/list", { cwds: [fixture.cwd] });
    assert.ok(catalog.skills.some(skill => skill.path === join(fixture.cwd, fixture.native) && skill.enabled));
    const entries = catalog.skills.filter(skill => skill.pluginId === "personal-bot@personal-bot" && skill.enabled);
    assert.deepEqual(entries.map(skill => skill.name).sort(), bundled.map(name => "personal-bot:" + name));
    for (const entry of entries) assert.ok((await readFile(entry.path, "utf8")).trim());
    const hooks = (await request("hooks/list", { cwds: [fixture.cwd] })).data[0].hooks.filter(h => h.pluginId === "personal-bot@personal-bot");
    assert.deepEqual(hooks.map(h => h.eventName).sort(), ["sessionStart", "stop", "userPromptSubmit"]);
    // Trust only the reviewed fixture plugin in this temporary Codex profile.
    for (const hook of hooks) {
      const [declaration, contents] = hook.currentHash.split("/");
      await appendFile(config, "\n[hooks.state." + JSON.stringify(hook.key) + "]\ntrusted_hash = " + JSON.stringify(declaration)
        + "\ntrusted_content_hash = " + JSON.stringify(contents) + "\n");
    }
    for (const skills of [true, false]) {
      await writeFile(join(fixture.cwd, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { skills } }));
      const { thread } = await request("thread/start", { cwd: fixture.cwd });
      const threadId = thread.id;
      const { data: [server] } = await request("mcpServerStatus/list", { threadId, serverName: "pbot" });
      assert.equal(server.serverInfo.version, version);
      for (const name of ["worker_discover", "shared_tool_discover", "workspace_search", "workspace_thread"]) assert.ok(server.tools[name], name);
      for (const name of Object.keys(server.tools)) assert.ok(modelInput.includes(name), `Codex omitted ${name} from initial tool discovery`);
      const call = await request("mcpServer/tool/call", { threadId, server: "pbot", tool: "workspace_search", arguments: { query: randomUUID() } });
      const parsed = JSON.parse(call.content[0].text);
      assert.equal(parsed.docs.total, 0);
      assert.equal(parsed.conversations.totalSessions, 0);
      const { turn } = await request("turn/start", { threadId, input: [{ type: "text", text: "Inspect fixture context." }] });
      const hookResult = () => client.notifications.find(n => n.method === "hook/completed" && n.params.turnId === turn.id
        && n.params.run.eventName === "sessionStart")?.params.run;
      await t.waitFor(() => assert.ok(hookResult()), { timeout: 10_000 });
      assert.equal(hookResult().status, "completed");
      checkContext(hookResult().entries.filter(entry => entry.kind === "context").map(entry => entry.text).join("\n"), fixture, { prompts: true, skills });
      await request("turn/interrupt", { threadId, turnId: turn.id });
    }
  } finally {
    await client.close();
  }
});
