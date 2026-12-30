import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { AgentFiles, status, workerRecord } from "../../dist/storage/agent-files.js";
import { AgentRun } from "../../dist/services/agents/agent-run.js";
import { taskHistory } from "../../dist/services/agents/task-history.js";
import { packageVersion } from "../../dist/common/version.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pbot-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new AgentFiles(root), id = randomUUID(), generation = randomUUID();
  files.create({ agentId: id, release: packageVersion, workspace: root, parentSessionId: "parent", options: {} },
    { generation, sequence: 0, stop: false, startedAt: 1 },
    { host: "acp", backend: "local", command: process.execPath, args: [], sessionId: null });
  return { files, id, generation };
}

test("a replacement session retains quoted JSON from the most recent completed turn within its history budget", async t => {
  const { files, id, generation } = await fixture(t);
  const run = new AgentRun(files, id, generation);
  const fields = JSON.stringify(Array(4800).fill(""));
  for (let i = 1; i <= 4; i++) {
    const input = files.enqueue(id, "Schema " + i + fields, "followUp");
    run.claim(input.requestId); run.consume(input.requestId); run.begin();
    run.finish({ state: "completed", answer: "Values " + i + fields });
  }
  const encoded = taskHistory(files, id, 5);
  assert.ok(encoded.length <= 32_000);
  const { history, omittedTurns } = JSON.parse(encoded);
  assert.ok(omittedTurns > 0);
  assert.equal(history.length + omittedTurns, 4);
  const latest = history.at(-1);
  assert.equal(latest?.turn, 4);
  assert.ok(latest.message.startsWith("Schema 4["));
  assert.ok(latest.report.startsWith("Values 4["));
  assert.equal(latest.truncated, true);
  assert.equal(files.output(id).text, "Values 4" + fields);
});

test("a durable receipt does not become consumed work, and reload seals it without replay", async t => {
  const { files, id, generation } = await fixture(t);
  const request = files.enqueue(id, "local work", "steer");
  const execution = new AgentRun(files, id, generation);
  execution.claim(request.requestId);
  execution.begin();
  execution.finish({ state: "completed", answer: "An unrelated answer" });
  assert.equal(files.output(id).state, "failed");
  assert.deepEqual(files.output(id).requestIds, []);
  const restored = new AgentRun(files, id, generation);
  restored.recover();
  const interrupted = files.output(id);
  assert.equal(interrupted.state, "interrupted");
  assert.deepEqual(interrupted.requestIds, [request.requestId]);
  const before = files.output(id);
  restored.recover();
  assert.deepEqual(files.output(id), before);
  restored.consume(request.requestId);
  assert.equal(restored.pending, 0);
  assert.equal(files.messages(id).length, 1);
  assert.equal(files.worker(id).generation, generation);
});

test("a native claim without model admission cannot complete", async t => {
  const { files, id, generation } = await fixture(t);
  const execution = new AgentRun(files, id, generation);
  const claimed = files.enqueue(id, "claimed", "steer");
  execution.claim(claimed.requestId);
  execution.begin(); execution.enter(claimed.requestId);
  execution.finish({ state: "completed", answer: "Unrelated response" });
  assert.equal(files.output(id).state, "failed");
  assert.deepEqual(files.output(id).requestIds, [claimed.requestId]);
  assert.equal(files.messages(id).length, 0);
});

test("closing publishes cancellation for every unclaimed message and preserves the active turn's result", async t => {
  const { files, id, generation } = await fixture(t);
  const execution = new AgentRun(files, id, generation);
  const [active, next, last] = ["active", "next", "last"].map(text => files.enqueue(id, text, "followUp").requestId);
  execution.claim(active);
  execution.consume(active);
  execution.begin();
  execution.finish({ state: "completed", answer: "Active report" });
  const published = files.output(id);
  files.write(id, "worker.json", { ...files.worker(id), stop: true }, workerRecord);
  execution.close();

  const cancelled = files.output(id);
  assert.equal(cancelled.generation, generation);
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(cancelled.requestIds, [next, last]);
  assert.equal(cancelled.text, "");
  const reopened = new AgentFiles(files.root);
  assert.deepEqual(reopened.output(id, active), published);
  for (const requestId of [next, last]) assert.deepEqual(reopened.output(id, requestId), cancelled);
  assert.deepEqual(files.messages(id), []);
  assert.equal(files.read(id, "state.json", status).accepted, undefined);
});

test("only the active generation can close its queue and publish unclaimed requests", async t => {
  const { files, id, generation } = await fixture(t);
  const previous = new AgentRun(files, id, generation);
  const stale = files.enqueue(id, "stale", "steer");
  const next = randomUUID();
  files.write(id, "worker.json", { ...files.worker(id), generation: next }, workerRecord);
  const pending = files.enqueue(id, "pending", "steer");
  assert.equal(pending.sequence, 2);
  assert.deepEqual(files.turn(id, 1), stale);
  assert.deepEqual(files.turn(id, 2), pending);
  const execution = new AgentRun(files, id, next);
  previous.close();
  assert.deepEqual(files.messages(id, stale.requestId), [stale]);
  assert.deepEqual(files.messages(id, pending.requestId), [pending]);
  assert.equal(files.output(id), undefined);
  files.write(id, "worker.json", { ...files.worker(id), stop: true }, workerRecord);
  execution.close("connection closed during stop");
  assert.deepEqual(files.output(id).requestIds, [pending.requestId]);
  assert.equal(files.output(id).state, "cancelled");
});

test("unexpected failure keeps claimed and queued inputs for reconciliation", async t => {
  const { files, id, generation } = await fixture(t);
  const execution = new AgentRun(files, id, generation);
  const active = files.enqueue(id, "active", "steer");
  execution.claim(active.requestId);
  const queued = files.enqueue(id, "pending", "followUp");
  execution.close("connection failed");
  const saved = files.read(id, "state.json", status);
  assert.equal(saved.state, "error");
  assert.deepEqual(saved.accepted, [active.requestId]);
  assert.deepEqual(files.messages(id), [active, queued]);
  assert.equal(files.output(id), undefined);
});

test("consumed requests complete cleanly, prune inbox, and ignore old generation receipts", async t => {
  const { files, id, generation } = await fixture(t);
  const request = files.enqueue(id, "parent work", "steer");
  const execution = new AgentRun(files, id, generation);
  execution.claim(request.requestId);
  execution.consume(request.requestId);
  execution.begin();
  execution.consume(request.requestId);
  execution.finish({ state: "completed", answer: "Stored report" });
  const completed = files.output(id);
  assert.equal(completed.state, "completed");
  assert.equal(completed.text, "Stored report");
  assert.deepEqual(completed.requestIds, [request.requestId]);
  assert.equal(files.messages(id).length, 0);
  execution.consume(request.requestId);
  assert.equal(execution.pending, 0);
  const next = randomUUID();
  files.write(id, "worker.json", { ...files.worker(id), generation: next }, workerRecord);
  files.write(id, "state.json", { generation: next, state: "idle", activity: "idle", updatedAt: 2, accepted: [request.requestId] }, status);
  const reopened = new AgentRun(files, id, next);
  reopened.recover([{ generation, requestId: request.requestId }]);
  assert.equal(reopened.accepted(request.requestId), false);
  assert.deepEqual(files.turn(id, 1), request);
  assert.deepEqual(files.output(id), completed);
});

for (const linked of [false, true]) {
  test("a staged turn is never consumed or renumbered after the sender exits " + (linked ? "after linking the inbox" : "before linking the inbox"), async t => {
    const { files, id, generation } = await fixture(t);
    const run = new AgentRun(files, id, generation);
    const first = files.enqueue(id, "existing", "followUp");
    run.claim(first.requestId);
    run.consume(first.requestId);
    run.begin();
    run.finish({ state: "completed", answer: "intact" });
    const committed = files.worker(id);
    // Reproduce the exact files visible before the final worker.json replacement.
    const staged = files.enqueue(id, "uncommitted", "followUp");
    if (!linked) files.removeMessage(id, staged.requestId);
    files.write(id, "worker.json", committed, workerRecord);
    assert.deepEqual(run.unclaimed(), []);
    assert.throws(() => run.claim(staged.requestId));
    const reopened = new AgentFiles(files.root);
    const next = reopened.control(() => reopened.enqueue(id, "only new work", "followUp"));
    assert.equal(next.sequence, 3);
    assert.deepEqual(reopened.turn(id, 2), staged);
    assert.deepEqual(reopened.messages(id), [next]);
    assert.equal(reopened.output(id, staged.requestId).state, "interrupted");
    assert.equal(reopened.output(id, first.requestId).text, "intact");
  });
}

test("a process lost after output publication cannot lose the previous turn on next publication", async t => {
  const { files, id, generation } = await fixture(t);
  const run = new AgentRun(files, id, generation);
  const finish = text => {
    const input = files.enqueue(id, text, "followUp");
    run.claim(input.requestId);
    run.consume(input.requestId);
    run.begin();
    run.finish({ state: "completed", answer: text });
    return input;
  };
  const first = finish("saved report");
  const latest = files.output(id);
  files.remove(id, "reports/message-" + first.requestId + ".json");
  assert.deepEqual(files.output(id, first.requestId), latest);
  const reopened = new AgentFiles(files.root);
  reopened.retainOutput(id, reopened.output(id));
  reopened.retainOutput(id, reopened.output(id));
  finish("new report");
  assert.deepEqual(reopened.output(id, first.requestId), latest);
});
