import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readWorkspaceConfig, saveWorkspaceSearchConfig, shouldRefreshSearch } from "../../dist/services/workspace/workspace-config.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";

const offline = { url: "http://127.0.0.1:0/v1", model: "offline" };

async function fixture(t, overrides = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "pbot-startup-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "workspace");
  await mkdir(join(root, ".pbot"), { recursive: true });
  const path = join(root, ".pbot/config.json");
  await writeFile(path, JSON.stringify({ enabled: true, custom: "user-owned", ...overrides }));
  const env = { PATH: process.env.PATH, HOME: home, PBOT_SEARCH_CACHE_DIR: join(home, "cache") };
  const run = (args, event) => execFileSync(process.execPath, args, {
    cwd: root, env, encoding: "utf8", timeout: 8000, stdio: ["pipe", "pipe", "pipe"],
    input: event ? JSON.stringify(event) : "",
  });
  const cli = (...args) => JSON.parse(run([resolve("bin/pbot.mjs"), "--json", ...args]));
  const hook = (session_id, source) => run([resolve("lib/plugin.js"), "codex", "hook"],
    { cwd: root, session_id, hook_event_name: "SessionStart", source });
  const worker = (id, host = "codex") => run([resolve("lib/extension/search-refresh.js"), host, id]);
  const status = () => cli("search", "index", "--status");
  return { root, path, cli, hook, worker, status };
}

test("setup preview is offline, apply fails without changing the workspace, and status omits secrets", async t => {
  const { root, cli, path } = await fixture(t);
  const initial = await readFile(path, "utf8");
  const args = ["search", "setup", "--url", offline.url, "--model", offline.model];
  const preview = cli(...args);
  assert.equal(preview.applied, false);
  assert.equal(preview.refreshOnStart, true);
  assert.equal(cli(...args, "--manual").refreshOnStart, false);
  assert.equal(cli("status").search.mode, "lexical");
  assert.throws(() => cli(...args, "--apply"));
  assert.equal(await readFile(path, "utf8"), initial);
  const search = { embedding: { ...offline, apiKey: "fixture-secret" }, refreshOnStart: true };
  await saveWorkspaceSearchConfig(root, search);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.search, search);
  assert.equal(saved.custom, "user-owned");
  assert.equal(JSON.stringify(cli("status")).includes("fixture-secret"), false);
  assert.equal(JSON.stringify(cli("search", "setup")).includes("fixture-secret"), false);
  await assert.rejects(saveWorkspaceSearchConfig(root, { engine: "lexical" }));
});

test("a resumed session skips its own messages, idle refresh leaves the index untouched and offline failure preserves it", async t => {
  const { root, hook, worker, status, cli } = await fixture(t, {
    features: { prompts: false, skills: false, workers: false, mcp: false },
    search: { embedding: offline, refreshOnStart: true },
  });
  const input = { kind: "input", sessionId: "active", text: "CURRENT_ONLY" };
  await recordMessageCapture(root, "codex", input);
  hook("active", "resume");
  let first;
  for (let i = 0; i < 40; i++) {
    first = status();
    if (first.indexed && !first.refreshing) break;
    await delay(50);
  }
  assert.ok(first.indexed);
  assert.equal(first.messageFiles, 0);
  assert.equal(first.lastStartupFailure, undefined);
  const meta = join(first.cacheDir, "meta.json");
  const before = await stat(meta);
  worker("active");
  assert.equal((await stat(meta)).mtimeMs, before.mtimeMs);
  assert.equal(status().indexedAt, first.indexedAt);
  assert.equal(cli("search", "CURRENT_ONLY", "--exact").conversations.totalSessions, 1);
  assert.throws(() => worker("next"));
  const after = status();
  assert.ok(after.lastStartupFailure);
  assert.equal(after.indexedAt, first.indexedAt);
  assert.equal(after.refreshing, false);
  assert.throws(() => worker("active", "pi"));
  assert.equal(cli("search", "CURRENT_ONLY").conversations.totalSessions, 1);
});

test("startup indexes existing history independently of capture and honors search opt-in", async t => {
  const { root, path, worker, status } = await fixture(t);
  const search = { embedding: offline, refreshOnStart: true };
  for (const config of [
    { enabled: false, search },
    { enabled: true, search: { embedding: offline } },
    { enabled: true, search: { ...search, engine: "lexical" } },
    { enabled: true, search: { refreshOnStart: true } },
    { enabled: true, search, features: { search: false } },
  ]) {
    await writeFile(path, JSON.stringify(config));
    assert.equal(shouldRefreshSearch(await readWorkspaceConfig(root)), false);
    worker("x");
  }
  await writeFile(path, JSON.stringify({ enabled: true, search, features: { messages: false } }));
  assert.equal(status().exists, false);
  await recordMessageCapture(root, "pi", { kind: "input", sessionId: "private", text: "not indexed" });
  assert.throws(() => worker("x"));
  assert.ok(status().lastStartupFailure);
  worker("private", "pi");
  assert.equal(status().indexed, true);
  assert.equal(status().messageFiles, 0);
});

test("credentials in invalid URLs and malformed bearer values stay out of diagnostics", async t => {
  const { path, root } = await fixture(t);
  const { embedTexts } = await import("../../dist/services/search/semantic-index.js");
  const secret = "sensitive-test-token";
  for (const url of ["https://" + secret + "@example.invalid", "https://example.invalid/v1?key=" + secret,
    "https://example.invalid/v1#" + secret]) {
    await writeFile(path, JSON.stringify({ enabled: true, search: { embedding: { url, model: "local" } } }));
    const config = await readWorkspaceConfig(root);
    assert.equal(config.enabled, false);
    assert.ok(!JSON.stringify(config).includes(secret));
  }
  await writeFile(path, '{"enabled":true,"search":{"embedding":{"apiKey":' + secret + '}}}');
  const invalid = await readWorkspaceConfig(root);
  assert.equal(invalid.enabled, false);
  assert.ok(!JSON.stringify(invalid).includes(secret));
  for (const apiKey of [secret + "\ninvalid", "非ASCII" + secret]) {
    await assert.rejects(embedTexts({ ...offline, apiKey }, ["input"], { timeoutMs: 1000 }),
      error => !String(error).includes(secret) && !error.cause);
  }
});

test("search dispatch keeps option positions and CLI rebuild requires explicit confirmation", async t => {
  const { root, cli, status } = await fixture(t, { search: { embedding: offline } });
  assert.equal(cli("search", "--json", "index").summary.query, "index");
  assert.equal(cli("search", "--workspace", root, "setup").summary.query, "setup");
  assert.equal(cli("search", "--exact", "index").summary.query, "index");
  assert.equal(cli("search", "--", "setup").summary.query, "setup");
  assert.equal(cli("--workspace", root, "search", "setup").applied, false);
  assert.throws(() => cli("search", "index", "--exact"));
  assert.throws(() => cli("search", "index", "--yes"));
  assert.throws(() => cli("search", "index", "--rebuild"), error => error.status === 1);
  assert.equal(status().exists, false);
  assert.equal(cli("search", "index", "--rebuild", "--yes").totalChunks, 0);
  assert.equal(status().indexed, true);
});
