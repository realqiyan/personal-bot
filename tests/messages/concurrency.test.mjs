import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import { MessageFiles } from "../../dist/storage/message-files.js";

test("message host locks and migration locks serialize conflicts without blocking other hosts", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-message-lock-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const piFiles = new MessageFiles(join(root, ".pbot/messages"), "pi");
  const dshFiles = new MessageFiles(join(root, ".pbot/messages"), "dsh");

  piFiles.control(() => {
    assert.throws(
      () => new MessageFiles(piFiles.directory, "pi").control(() => writeFileSync(join(root, "blocked"), "no")),
      { code: "PBOT_MESSAGE_BUSY" },
    );
    assert.equal(dshFiles.control(() => "ok"), "ok");
    assert.throws(
      () => piFiles.controlMigration(() => "blocked"),
      { code: "PBOT_MESSAGE_BUSY" },
    );
  });

  piFiles.controlMigration(() => {
    assert.throws(
      () => dshFiles.controlMigration(() => "blocked"),
      { code: "PBOT_MESSAGE_BUSY" },
    );
    assert.throws(
      () => dshFiles.control(() => "blocked"),
      { code: "PBOT_MESSAGE_BUSY" },
    );
  });
});

test("message capture persists every input after another writer releases the host lock", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-message-writers-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new MessageFiles(join(root, ".pbot/messages"), "codex");
  const pending = files.control(() => Array.from({ length: 12 }, (_, i) => recordMessageCapture(root, "codex", {
    kind: "input", sessionId: i % 2 ? "shared" : "session-" + i, turnId: String(i), text: "input-" + i,
  })));
  await Promise.all(pending);
  const archives = files.list("codex");
  assert.equal(archives.length, 7);
  const shared = archives.find(archive => archive.sessionId === "shared");
  assert.deepEqual(shared.exchanges.map(exchange => exchange.inputs),
    [1, 3, 5, 7, 9, 11].map(i => ["input-" + i]));
  const turns = archives.flatMap(archive => archive.exchanges.flatMap(exchange => exchange.inputs));
  for (let i = 0; i < 12; i++) assert.ok(turns.includes("input-" + i));
});

test("a damaged message archive leaves other sessions writable and remains available for diagnosis", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-message-damaged-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new MessageFiles(join(root, ".pbot/messages"), "codex");
  const record = (host, sessionId, text) => recordMessageCapture(root, host, {
    kind: "input", sessionId, text, timestamp: "2026-11-27T12:00:00.000Z",
  });
  await record("codex", "old", "old input");
  const [old] = files.list();
  const damaged = join(files.directory, "2026/11", old.id + ".yaml");
  await writeFile(damaged, ": [invalid yaml");
  await record("claude", "other-host", "new Claude input");
  await record("codex", "same-host", "new Codex input");
  await record("claude", "other-host", "second Claude input");
  const archives = files.list();
  assert.deepEqual(archives.map(archive => [archive.host, archive.sessionId, archive.exchanges.length]).sort(), [
    ["claude", "other-host", 2], ["codex", "same-host", 1],
  ]);
  assert.equal(files.warnings.length, 1);
  assert.ok(files.warnings[0].includes(old.id));
  assert.equal(await readFile(damaged, "utf8"), ": [invalid yaml");
});
