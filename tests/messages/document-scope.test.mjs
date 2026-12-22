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
  for (const dir of [".pbot/messages", "nested/node_modules/pkg", "nested/data", "nested/old", "lib", "scratch/runs", "projects/scratch", "notes[1]"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  const configure = search => writeFile(join(root, ".pbot/config.json"), JSON.stringify({
    enabled: true, features: { messages: false }, ...(search ? { search } : {}),
  }));
  const text = 'sample "needle"\nsecond';
  for (const path of [
    "manual.MD", "lib/generated.md", "nested/data/a.txt", "nested/data/b.js", "nested/old/drop.md",
    "data.json", ".pbot/messages/demo.yaml", "nested/node_modules/pkg/README.md",
    "nested/data/multi\nline.md", "scratch/tmp.md", "scratch/runs/log.md", "projects/scratch/keep.md",
    "notes[1]/item.md",
  ]) await writeFile(join(root, path), text);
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
    const docs = ["manual.MD", "nested/data/a.txt", "nested/data/multi\nline.md", "nested/old/drop.md", "notes[1]/item.md", "projects/scratch/keep.md"];
    assert.deepEqual(paths(), docs);
    assert.deepEqual(paths("needle"), docs);
    assert.deepEqual(paths("--exact", '"needle"\nsecond'), docs);
    assert.deepEqual(paths("--path", "scratch"), []);
    assert.deepEqual(paths("--path", "alias"), []);
    assert.deepEqual(paths("--path", "nested/node_modules/pkg"), []);
    assert.deepEqual(cli("setup").exclude, ["scratch"]);
    assert.equal(cli("setup").include, undefined);

    // Clearing exclude opts scratch back in while built-in technical dirs stay excluded.
    await configure({ exclude: [] });
    assert.deepEqual(paths(), [...docs, "scratch/runs/log.md", "scratch/tmp.md"].sort());
    assert.deepEqual(paths("--path", "scratch"), ["scratch/runs/log.md", "scratch/tmp.md"]);
    assert.deepEqual(paths("--path", "lib"), []);

    // include narrows the scope, deduplicates normalized paths, and exclude takes precedence over include (including glob metacharacters).
    await configure({ include: ["./nested/", "nested", "manual.MD", "nested/data", "notes[1]", "missing", "manual.MD/sub"], exclude: ["nested/old/", "./notes[1]"] });
    const setupPreview = cli("setup");
    assert.deepEqual(setupPreview.include, ["nested", "manual.MD", "nested/data", "notes[1]", "missing", "manual.MD/sub"]);
    assert.deepEqual(setupPreview.exclude, ["nested/old", "notes[1]"]);
    assert.deepEqual(paths(), ["manual.MD", "nested/data/a.txt", "nested/data/multi\nline.md"]);
    assert.deepEqual(paths("needle"), ["manual.MD", "nested/data/a.txt", "nested/data/multi\nline.md"]);
    assert.deepEqual(paths("--path", "nested/old"), []);
    assert.deepEqual(paths("--path", "notes[1]"), []);
    assert.deepEqual(paths("--path", "projects"), []);

    await configure({ include: [] });
    assert.deepEqual(paths(), []);

    await configure({ extensions: [".JS", "json", "yaml", "js"] });
    assert.deepEqual(cli("setup").extensions, ["js", "json", "yaml"]);
    assert.deepEqual(paths(), ["data.json", "nested/data/b.js"]);
    assert.deepEqual(paths("--path", "nested/data/b.js", "--exact", "needle"), ["nested/data/b.js"]);
    assert.deepEqual(paths("--path", ".pbot/messages", "--exact", '"needle"'), []);
    assert.deepEqual(paths("--path", ".pbot/config.json"), []);
    await configure({ extensions: [] });
    assert.deepEqual(paths(), []);
  }
  for (const invalid of ["js", [1], ["*"], ["../md"], ["."]]) {
    await configure({ extensions: invalid });
    assert.equal((await readWorkspaceConfig(root)).enabled, false);
  }
  for (const key of ["include", "exclude"]) {
    for (const invalid of ["scratch", [1], [""], [" "], ["."], ["./"], ["/abs"], ["../up"], ["a\\b"], ["C:foo"], ["a\nb"]]) {
      await configure({ [key]: invalid });
      assert.equal((await readWorkspaceConfig(root)).enabled, false);
    }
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
