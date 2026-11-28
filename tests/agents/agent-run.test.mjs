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
