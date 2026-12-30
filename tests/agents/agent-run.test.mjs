import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { AgentFiles, status, workerRecord } from "../../dist/storage/agent-files.js";
import { AgentRun } from "../../dist/services/agents/agent-run.js";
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

test("closing publishes cancellation to every unclaimed waiter and preserves the active turn's result", async t => {
  const { files, id, generation } = await fixture(t);
  const execution = new AgentRun(files, id, generation);
  const [active, next, last] = ["active", "next", "last"].map(text => files.enqueue(id, text, "followUp").requestId);
  const observers = [active, next, last].map(requestId => files.observeOutput(id, requestId));
  t.after(() => observers.forEach(observer => observer[Symbol.dispose]()));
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
  assert.deepEqual(observers[0].read(), published);
  for (const observer of observers.slice(1)) assert.deepEqual(observer.read(), cancelled);
  assert.deepEqual(files.messages(id), []);
  assert.equal(files.read(id, "state.json", status).accepted, undefined);
});

test("only the active generation can close its queue and publish unclaimed requests", async t => {
  const { files, id, generation } = await fixture(t);
  const previous = new AgentRun(files, id, generation);
  const stale = files.enqueue(id, "stale", "steer");
  const next = randomUUID();
  files.write(id, "worker.json", { ...files.worker(id), generation: next, sequence: 0 }, workerRecord);
  const pending = files.enqueue(id, "pending", "steer");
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
  files.write(id, "worker.json", { ...files.worker(id), generation: next, sequence: 0 }, workerRecord);
  files.write(id, "state.json", { generation: next, state: "idle", activity: "idle", updatedAt: 2, accepted: [request.requestId] }, status);
  const reopened = new AgentRun(files, id, next);
  reopened.recover([{ generation, requestId: request.requestId }]);
  assert.equal(reopened.accepted(request.requestId), false);
  assert.deepEqual(files.output(id), completed);
});
