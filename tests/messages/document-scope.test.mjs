import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { readWorkspaceConfig } from "../../dist/services/workspace/workspace-config.js";

test("document scope is shared across discovery, literal prefilter, paths and setup", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-doc-scope-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "root");
  for (const dir of [".pbot/messages", "nested/node_modules/pkg", "nested/data", "lib"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  const configure = extensions => writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, features: { messages: false }, search: { extensions },
  }));
  const text = 'sample "needle"\nsecond';
  for (const path of ["manual.MD", "lib/generated.md", "nested/data/a.txt", "nested/data/b.js", "data.json", ".pbot/messages/demo.yaml",
    "nested/node_modules/pkg/README.md", "nested/data/multi\nline.md"]) await writeFile(join(root, path), text);
  await writeFile(join(root, "bad.md"), Buffer.from([0xff, 0x61]));
  await writeFile(join(root, "nul.txt"), Buffer.from([65, 0, 66]));
  await writeFile(join(root, ".gitignore"), "*.MD\n");
  await writeFile(join(root, ".rgignore"), "*.txt\n");
  await writeFile(join(base, "external.md"), text);
  await symlink(join(base, "external.md"), join(root, "link.md"));
  await symlink(join(root, "nested/data"), join(root, "alias"));
  for (const PATH of [process.env.PATH, base]) {
    const cli = (...args) => JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "search", ...args, "--json"],
      { cwd: root, env: { HOME: base, PATH }, encoding: "utf8" }));
    const paths = (...args) => cli("--scope", "docs", ...args).docs.items.map(hit => hit.path).sort();
    await configure(undefined);
    const docs = ["manual.MD", "nested/data/a.txt", "nested/data/multi\nline.md"];
    assert.deepEqual(paths(), docs);
    assert.deepEqual(paths("needle"), docs);
    assert.deepEqual(paths("--exact", '"needle"\nsecond'), docs);
    assert.deepEqual(paths("--path", "alias"), []);
    assert.deepEqual(paths("--path", "nested/node_modules/pkg"), []);
    await configure([".JS", "json", "yaml", "js"]);
    assert.deepEqual(cli("setup").extensions, ["js", "json", "yaml"]);
    assert.deepEqual(paths(), ["data.json", "nested/data/b.js"]);
    assert.deepEqual(paths("--path", "nested/data/b.js", "--exact", "needle"), ["nested/data/b.js"]);
    assert.deepEqual(paths("--path", ".pbot/messages", "--exact", '"needle"'), []);
    assert.deepEqual(paths("--path", ".pbot/config.json"), []);
    await configure([]);
    assert.deepEqual(paths(), []);
  }
  for (const invalid of ["js", [1], ["*"], ["../md"], ["."]]) {
    await configure(invalid);
    assert.equal((await readWorkspaceConfig(root)).enabled, false);
  }
});

test("browse totals are independent of page length and exact snippets locate long or multiline matches", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-doc-hits-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
  for (let i = 0; i < 39; i++) await writeFile(join(root, i + ".md"), "ordinary");
  await writeFile(join(root, "hit.md"), "İ".repeat(800) + "\n" + "长".repeat(760) + "Hit me\nPlease\n蓝/绿");
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "search", "--scope", "docs", ...args, "--json"],
    { cwd: root, env: { HOME: root, PATH: process.env.PATH }, encoding: "utf8" })).docs;
  for (const limit of [8, 12, 20, 50]) {
    const docs = cli("--limit", String(limit));
    assert.equal(docs.total, 40);
    assert.equal(docs.items.length, Math.min(limit, 40));
    assert.equal(docs.truncated, limit < 40);
  }
  for (const query of ["Hit me", "Hit me\nPlease"]) {
    const [hit] = cli("--exact", query).items;
    assert.equal(hit.line, 2);
    assert.ok(hit.snippet.includes(query));
  }
  assert.equal(cli("蓝/绿").total, 1);
});

test("every scoring term can retrieve candidates in both document and conversation engines", async t => {
  const { recordMessageCapture } = await import("../../dist/services/messages/message-capture.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-terms-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), '{"enabled":true}');
  await writeFile(join(root, "article.md"), "note wiki İSTANBUL");
  await recordMessageCapture(root, "pi", { kind: "input", sessionId: "terms", text: "note wiki İSTANBUL" });
  const query = "archive backup cluster deployment restore failover region snapshot storage latency note wiki";
  for (const PATH of [process.env.PATH, root]) {
    const cli = (...args) => JSON.parse(execFileSync(process.execPath, [resolve("bin/pbot.mjs"), "search", ...args, "--json"],
      { cwd: root, env: { HOME: root, PATH }, encoding: "utf8" }));
    for (const result of [cli(query), cli("İSTANBUL", "--exact")]) {
      assert.equal(result.docs.total, 1);
      assert.equal(result.conversations.totalSessions, 1);
    }
    for (const prefix of [".", "./", ".//"]) {
      const result = cli("note", "--path", prefix);
      assert.equal(result.docs.total, 1);
      assert.equal(result.conversations.totalSessions, 0);
    }
  }
});
