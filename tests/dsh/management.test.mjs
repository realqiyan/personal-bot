import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { dshHost } from "../helpers/dsh-host.mjs";
import { projectAntigravityTranscript } from "../../dist/integrations/hosts/antigravity/adapter.js";
import { recordMessageCapture } from "../../dist/services/messages/message-capture.js";
import * as pbot from "../../dist/dsh.js";
import { initializeWorkspaceConfig } from "../../dist/services/workspace/workspace-config.js";

test("dsh management exposes snapshot, history, and /pbot worker while rejecting child sessions and disposed owners", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-dsh-management-")));
  const saved = { DSH_HOME: process.env.DSH_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, HOME: process.env.HOME };
  Object.assign(process.env, { HOME: join(root, "user"), XDG_DATA_HOME: join(root, "user/data"), DSH_HOME: join(root, "home") });
  await initializeWorkspaceConfig(root);
  const host = await dshHost(join(root, "sessions")), signal = new AbortController().signal;
  try {
    const extension = await host.ctx.plugin(pbot);
    let management;
    await host.ctx.plugin({ inject: ["pbotManagement"], apply(ctx) { management = ctx.pbotManagement; } });
    const parentHandle = await host.ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: root },
      agentOptions: { provider: "not-configured", model: "none" },
    });
    const parent = parentHandle.agent;
    const run = async command => {
      const output = await host.ctx.commands.execute(parent, command, [], signal);
      assert.equal(output.result.kind, "success", output.result.text);
      return JSON.parse(output.result.text);
    };
    const request = { parentSessionId: parent.id };
    const before = parent.session.snapshotEvents();
    const snap = await management.snapshot(request, signal);
    assert.equal(snap.enabled, true);
    assert.equal(snap.state, "running");
    assert.deepEqual(parent.session.snapshotEvents(), before);
    await assert.rejects(management.snapshot({ ...request, input: {} }, signal));

    const backends = await run("/pbot worker backends");
    assert.equal(backends.target, "backends");
    assert.ok(Array.isArray(backends.backends) && backends.backends.length > 0);
    assert.deepEqual(await run("/pbot worker status"), { target: "workers", workers: [] });
    const overview = await run("/pbot worker");
    assert.equal(overview.target, "overview");
    assert.deepEqual(overview.workers, []);
    assert.ok(overview.backends.length > 0);
    assert.deepEqual(await run('/pbot worker discover {"target":"workers"}'), { target: "workers", workers: [] });

    const messageResult = await management.messages({ ...request, input: { action: "search", host: "dsh" } }, signal);
    assert.equal(messageResult.total, 0);

    const transcript = [
      { type: "USER_INPUT", content: "early", created_at: "2026-12-01T10:00Z" },
      { type: "USER_INPUT", content: "intervention", created_at: "2026-12-01T19:00+08:00" },
      { type: "PLANNER_RESPONSE", content: "undated" },
    ].map(item => JSON.stringify(item)).join("\n");
    const session = projectAntigravityTranscript("sample", transcript);
    await recordMessageCapture(root, "antigravity", { kind: "session", session });
    const find = query => management.messages({ ...request, input: {
      action: "search", from: "2026-12-01T10:55Z", to: "2026-12-01T11:05Z", query,
    } }, signal);
    for (const query of ["", "intervention"]) {
      const { matches, total } = await find(query);
      assert.equal(total, 1);
      assert.equal(matches[0].snippet, "Q: intervention");
      assert.equal(matches[0].from, matches[0].to);
      assert.equal(matches[0].completed, false);
    }
    assert.equal((await find("early")).total, 0);
    assert.equal((await find("undated")).total, 0);

    const noMessages = join(root, "no-messages");
    await mkdir(join(noMessages, ".pbot"), { recursive: true });
    await writeFile(join(noMessages, ".pbot/config.json"), JSON.stringify({ enabled: true, features: { messages: false, workers: false } }));
    const disabled = await host.ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: noMessages } });
    const disabledRequest = { parentSessionId: disabled.agent.id };
    const snapshot = await management.snapshot(disabledRequest, signal);
    assert.equal(snapshot.recording, false);
    assert.equal(snapshot.messages.count, 0);
    assert.equal((await management.messages({ ...disabledRequest, input: { action: "search" } }, signal)).total, 0);
    await disabled.dispose();

    // Child Agents never own coordinator management.
    const unlabeled = await host.ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: root, parentSession: parent.id } });
    await assert.rejects(management.snapshot({ parentSessionId: unlabeled.agent.id }, signal));
    await unlabeled.dispose();

    assert.ok(host.ctx.typert.local.get("pbot/snapshot"));
    assert.ok(host.ctx.typert.local.get("pbot/messages"));
    assert.equal(host.ctx.typert.local.get("pbot/expert"), undefined);
    assert.equal(host.ctx.typert.local.get("pbot/team"), undefined);
    await extension.dispose();
    assert.equal(host.ctx.typert.local.get("pbot/snapshot"), undefined);
    await assert.rejects(management.snapshot(request, signal));
    await parentHandle.dispose();
  } finally {
    await host.close();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});
