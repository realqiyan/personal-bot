import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { directories, prepareWorkspace } from "../../dist/services/workspace/workspace-preparation.js";

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "pbot-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("optional preparation creates documents without state and preserves existing files on repeat", async t => {
  const root = await directory(t);
  await prepareWorkspace(root);
  assert.deepEqual((await readdir(root)).sort(), [".pbot", "AGENTS.md", ...directories].sort());
  assert.deepEqual(await readdir(join(root, ".pbot")), []);
  const navigation = await readFile(join(root, "AGENTS.md"), "utf8");
  const targets = new Set(Array.from(navigation.matchAll(/\]\(([^)]+)\)/g), ([, path]) => resolve(root, path)));
  // Navigation covers the material directories. Local role overrides live separately in agents/.
  const materials = ["areas", "projects", "knowledge", "tools", "scratch"];
  assert.deepEqual(targets, new Set(materials.map(name => join(root, name))));
  assert.deepEqual(await readdir(join(root, "agents")), []);
  await writeFile(join(root, "AGENTS.md"), "User instructions");
  await writeFile(join(root, "projects/research.txt"), "Evidence");
  await writeFile(join(root, "tools/AGENTS.md"), "User tool index");
  await prepareWorkspace(root);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), "User instructions");
  assert.equal(await readFile(join(root, "projects/research.txt"), "utf8"), "Evidence");
  assert.equal(await readFile(join(root, "tools/AGENTS.md"), "utf8"), "User tool index");
});

test("preparation ignores and preserves legacy state and history", async t => {
  const root = await directory(t), internal = join(root, ".legacy");
  await mkdir(internal);
  const records = Buffer.from([0, 255, 17, 42]);
  const previousNavigation = join(root, ".pbot", "AGENTS.md");
  await mkdir(join(root, ".pbot"));
  await writeFile(previousNavigation, "Earlier project entries");
  await writeFile(join(internal, "workspace.json"), "unreadable old state");
  await writeFile(join(internal, "records.bin"), records);
  await prepareWorkspace(root);
  assert.equal(await readFile(previousNavigation, "utf8"), "Earlier project entries");
  assert.equal(await readFile(join(internal, "workspace.json"), "utf8"), "unreadable old state");
  assert.deepEqual(await readFile(join(internal, "records.bin")), records);
  assert.deepEqual((await readdir(internal)).sort(), ["records.bin", "workspace.json"]);
});

test("preparation does not follow directory aliases or overwrite an existing AGENTS alias", async t => {
  const root = await directory(t), outside = await directory(t);
  await symlink(outside, join(root, "areas"));
  await assert.rejects(prepareWorkspace(root));
  assert.deepEqual(await readdir(outside), []);
  await rm(join(root, "areas"));
  await writeFile(join(outside, "AGENTS.md"), "External instructions");
  await symlink(join(outside, "AGENTS.md"), join(root, "AGENTS.md"));
  await prepareWorkspace(root);
  assert.equal(await readFile(join(outside, "AGENTS.md"), "utf8"), "External instructions");
});
