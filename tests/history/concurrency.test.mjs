import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { indexHistory } from "../../dist/services/history/history-index.js";
import { recordHistoryCapture } from "../../dist/services/history/history-capture.js";
import { runWorkspaceSummaries } from "../../dist/services/history/summary-runner.js";
import { HistoryFiles } from "../../dist/storage/history-files.js";

function makeExchange(index) {
  const time = new Date(Date.UTC(2026, 10, 27, 11, index)).toISOString();
  return { entryIds: [`u${index}`, `a${index}`], text: `并发测试对话 ${index}`, from: time, to: time, completed: true };
}

test("raw host locks and dimension summary locks serialize conflicts without blocking other hosts or dimensions", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-history-lock-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const piFiles = new HistoryFiles(join(root, ".pbot/history"), "pi");
  const dshFiles = new HistoryFiles(join(root, ".pbot/history"), "dsh");

  piFiles.control(() => {
    // Same host lock is busy.
    assert.throws(
      () => new HistoryFiles(piFiles.directory, "pi").control(() => writeFileSync(join(root, "blocked"), "no")),
      { code: "PBOT_HISTORY_BUSY" },
    );
    // Different host raw lock succeeds independently.
    assert.equal(dshFiles.control(() => "ok"), "ok");
    // Dimension summary lock is independent of raw host lock.
    piFiles.controlSummary("session", () => {
      assert.throws(
        () => dshFiles.controlSummary("session", () => "blocked"),
        { code: "PBOT_HISTORY_BUSY" },
      );
      assert.equal(dshFiles.controlSummary("daily", () => "ok"), "ok");
    });
  });
});

test("history capture persists every input after another writer releases the host lock", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-history-writers-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new HistoryFiles(join(root, ".pbot/history"), "codex");
  const pending = files.control(() => Array.from({ length: 12 }, (_, i) => recordHistoryCapture(root, "codex", {
    kind: "input", sessionId: i % 2 ? "shared" : "session-" + i, turnId: String(i), text: "input-" + i,
  })));
  await Promise.all(pending);
  const raws = files.listRaw("codex");
  assert.equal(raws.length, 7);
  const shared = raws.find(raw => raw.sessionId === "shared");
  assert.deepEqual(shared.exchanges.map(exchange => exchange.text),
    [1, 3, 5, 7, 9, 11].map(i => "用户：\ninput-" + i));
  const turns = raws.flatMap(raw => raw.exchanges.map(exchange => exchange.text));
  for (let i = 0; i < 12; i++) assert.ok(turns.includes("用户：\ninput-" + i));
});

test("a damaged raw archive leaves other sessions writable and remains available for diagnosis", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-history-damaged-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new HistoryFiles(join(root, ".pbot/history"), "codex");
  const record = (host, sessionId, text) => recordHistoryCapture(root, host, {
    kind: "input", sessionId, text, timestamp: "2026-11-27T12:00:00.000Z",
  });
  await record("codex", "old", "old input");
  const [old] = files.listRaw();
  const damaged = join(files.rawDirectory, "2026/11", old.id + ".json");
  await writeFile(damaged, "{");
  await record("claude", "other-host", "new Claude input");
  await record("codex", "same-host", "new Codex input");
  await record("claude", "other-host", "second Claude input");
  const raws = files.listRaw();
  assert.deepEqual(raws.map(raw => [raw.host, raw.sessionId, raw.exchanges.length]).sort(), [
    ["claude", "other-host", 2], ["codex", "same-host", 1],
  ]);
  assert.equal(files.warnings.length, 1);
  assert.ok(files.warnings[0].includes(old.id));
  assert.equal(await readFile(damaged, "utf8"), "{");
});

test("runWorkspaceSummaries executes tasks concurrently, isolates per-task failures, and respects AbortSignal", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-history-concurrency-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const files = new HistoryFiles(join(root, ".pbot/history"), "pi");
  for (let i = 1; i <= 5; i++) {
    const raw = indexHistory({ sessionId: `s-${i}`, name: `会话 ${i}`, branches: [[makeExchange(i)]] }, undefined, "pi");
    files.saveRaw(raw);
  }

  let active = 0;
  let maxActive = 0;
  const progressEvents = [];

  const report = await runWorkspaceSummaries({
    root,
    dimensions: ["session"],
    concurrency: 3,
    onProgress: event => progressEvents.push(event),
    summarizer: async ({ prompt }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 25));
      active--;
      if (prompt.includes("会话 3")) throw new Error("单条模型失败");
      return "摘要结果：" + prompt.slice(0, 20);
    },
  });

  assert.ok(maxActive >= 2, `expected concurrent execution, got maxActive=${maxActive}`);
  assert.equal(report.dimensions[0].created, 4);
  assert.equal(report.dimensions[0].failed.length, 1);
  assert.equal(progressEvents.length, 5);

  // Cancellation stops pending work cleanly.
  const controller = new AbortController();
  await assert.rejects(
    runWorkspaceSummaries({
      root,
      force: true,
      concurrency: 1,
      signal: controller.signal,
      summarizer: async (_req, signal) => {
        controller.abort();
        signal.throwIfAborted();
        return "unreachable";
      },
    }),
    { name: "AbortError" },
  );
});

for (const [title, append] of [
  ["parallel summaries of identical history reuse the published result", false],
  ["a slow summary cannot replace a summary published from newer history", true],
]) test(title, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-summary-publish-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new HistoryFiles(join(root, ".pbot/history"), "pi");
  const save = exchanges => files.saveRaw(indexHistory({
    sessionId: "growing", name: "growing", branches: [exchanges],
  }, files.listRaw()[0], "pi"));
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const excerpt = ({ prompt }) => prompt.split("\n").filter(line => line.includes("并发测试对话")).join("\n");
  save([makeExchange(1)]);
  const slow = runWorkspaceSummaries({
    root, dimensions: ["session"],
    summarizer: async request => {
      started.resolve();
      await release.promise;
      return excerpt(request);
    },
  });
  await started.promise;
  try {
    if (append) save([makeExchange(1), makeExchange(2)]);
    const fast = await runWorkspaceSummaries({ root, dimensions: ["session"], summarizer: async request => excerpt(request) });
    assert.equal(fast.dimensions[0].created, 1);
    const [published] = files.listSummaries("session");
    assert.equal(published.source.exchangeIds.length, append ? 2 : 1);
    release.resolve();
    const result = await slow;
    assert.deepEqual(files.readSummary("session", published.id), published);
    assert.equal(result.dimensions[0].failed.length, append ? 1 : 0);
    assert.equal(result.dimensions[0].skipped, append ? 0 : 1);
  } finally {
    release.resolve();
    await slow;
  }
});
