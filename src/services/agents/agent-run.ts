import { randomUUID } from "node:crypto";
import { AgentFiles, status, workerRecord } from "../../storage/agent-files.js";
import { requireThat } from "../../common/validation.js";
import type { AcpConfigValues, AcpModelSelection } from "../../model/acp.js";
import type { AgentCycle, AgentOutput, AgentStatus } from "../../model/agent.js";

/** Durable request receipts and latest work cycle in state.json + output.json. */
export class AgentRun {
  readonly #accepted = new Set<string>();
  readonly #inflight = new Set<string>();
  readonly #assigned = new Set<string>();
  readonly #consumed = new Set<string>();
  readonly #queued: string[] = [];
  readonly #saved: AgentStatus | undefined;
  #current: AgentCycle | undefined;
  #snapshot: AgentStatus;

  constructor(readonly files: AgentFiles, readonly id: string, readonly generation: string) {
    const existing = files.optional(id, "state.json", status);
    this.#saved = existing?.generation === generation ? existing : undefined;
    const requests = new Set(files.messages(id).filter(m => m.generation === generation).map(m => m.requestId));
    for (const requestId of this.#saved?.accepted ?? []) {
      if (requests.has(requestId)) {
        this.#accepted.add(requestId);
        this.#inflight.add(requestId);
      }
    }
    this.#snapshot = {
      generation,
      state: "starting",
      activity: "启动",
      updatedAt: Date.now(),
      ...(existing?.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      ...(existing?.capabilities ? { capabilities: existing.capabilities } : {}),
      ...(this.#saved?.selection ? { selection: this.#saved.selection } : {}),
      ...(this.#saved?.activeRequestId ? { activeRequestId: this.#saved.activeRequestId } : {}),
    };
  }

  get current(): Readonly<AgentCycle> | undefined { return this.#current; }
  get state() { return this.#snapshot.state; }
  get pending() { return this.#queued.length; }
  accepted(requestId: string) { return this.#accepted.has(requestId); }

  unclaimed() {
    return this.files.messages(this.id).filter(message =>
      message.generation === this.generation && !this.accepted(message.requestId));
  }

  setSession(sessionId: string | null, capabilities?: { resume: boolean; load: boolean; close: boolean }) {
    this.#snapshot = {
      ...this.#snapshot,
      sessionId,
      ...(capabilities ? { capabilities } : {}),
      updatedAt: Date.now(),
    };
    this.persist();
  }

  saveDefaults(defaults: AcpConfigValues) {
    if (!Object.keys(defaults).length) return;
    this.files.control(() => {
      const worker = this.files.worker(this.id);
      requireThat(worker.generation === this.generation && !worker.stop, "ACP 启动已取消。");
      this.files.write(this.id, "worker.json", { ...worker, defaults }, workerRecord);
    });
  }

  setSelection(selection: AcpModelSelection) {
    const clean = Object.fromEntries(Object.entries(selection).filter(([, value]) => value !== undefined)) as AcpModelSelection;
    this.#snapshot = {
      ...this.#snapshot,
      ...(Object.keys(clean).length ? { selection: clean } : {}),
      updatedAt: Date.now(),
    };
    this.persist();
  }

  setActiveRequest(requestId: string | undefined) {
    const next: AgentStatus = { ...this.#snapshot, updatedAt: Date.now() };
    if (requestId) next.activeRequestId = requestId;
    else delete next.activeRequestId;
    this.#snapshot = next;
    this.persist();
  }

  save(patch: Pick<AgentStatus, "state" | "activity"> & { error?: string }) {
    const next: AgentStatus = {
      ...this.#snapshot,
      state: patch.state,
      activity: patch.activity,
      updatedAt: Date.now(),
    };
    if (patch.error !== undefined) next.error = patch.error;
    else delete next.error;
    this.#snapshot = next;
    this.persist();
  }

  private persist() {
    const record: AgentStatus = {
      ...this.#snapshot,
      ...(this.#inflight.size ? { accepted: [...this.#inflight] } : {}),
      ...(this.#current ? { cycle: structuredClone(this.#current) } : {}),
    };
    if (!this.#inflight.size) delete record.accepted;
    if (!this.#current) delete record.cycle;
    this.files.write(this.id, "state.json", record, status);
  }

  /** A receipt is durable before input is passed to the native execution boundary. */
  claim(requestId: string) {
    requireThat(this.files.messages(this.id).some(m => m.requestId === requestId && m.generation === this.generation), "请求不属于当前启动代次。");
    this.#accepted.add(requestId);
    this.#inflight.add(requestId);
    this.save({ state: "busy", activity: "消息已领取" });
  }

  /** Native ownership associates work even when preparation fails before model admission. */
  enter(requestId: string) {
    requireThat(this.#accepted.has(requestId), "请求尚未领取。");
    if (this.#assigned.has(requestId)) return;
    this.#assigned.add(requestId);
    if (this.#current) {
      if (!this.#current.requestIds.includes(requestId)) this.#current.requestIds.push(requestId);
    } else if (!this.#queued.includes(requestId)) {
      this.#queued.push(requestId);
    }
    this.save({ state: "busy", activity: "消息已接收" });
  }

  /** Model admission is a separate fact from a native inbox claim. */
  consume(requestId: string) {
    requireThat(this.#accepted.has(requestId), "请求尚未领取。");
    this.#consumed.add(requestId);
    this.enter(requestId);
  }

  begin() {
    if (!this.#current) {
      const requestIds = this.#queued.splice(0);
      this.#current = {
        cycleId: randomUUID(),
        generation: this.generation,
        startedAt: Date.now(),
        state: "running",
        requestIds,
      };
    }
    this.save({ state: "busy", activity: "思考" });
  }

  finish(end: Pick<AgentOutput, "state" | "error" | "context" | "selection"> & { answer: string }) {
    if (!this.#current) return;
    const valid = end.answer.trim().length > 0 &&
      this.#current.requestIds.length > 0 &&
      this.#current.requestIds.every(id => this.#consumed.has(id));
    const finalState = end.state === "completed" && !valid ? "failed" : end.state;
    const error = end.error ?? (end.state === "completed" && !valid ? "没有已消费的请求或有效最终回答。" : undefined);
    const finished: AgentOutput = {
      cycleId: this.#current.cycleId,
      generation: this.generation,
      startedAt: this.#current.startedAt,
      finishedAt: Date.now(),
      state: finalState,
      requestIds: [...this.#current.requestIds],
      text: end.answer,
      ...(end.context ? { context: end.context } : {}),
      ...(end.selection && Object.keys(end.selection).length ? { selection: end.selection } : {}),
      ...(error ? { error } : {}),
    };
    const completedRequests = [...this.#current.requestIds];
    for (const requestId of completedRequests) {
      this.#inflight.delete(requestId);
      this.files.removeMessage(this.id, requestId);
    }
    this.files.publishOutput(this.id, finished);
    this.#current = undefined;
    delete this.#snapshot.activeRequestId;
    this.save({ state: "idle", activity: finished.state });
  }

  /** Commit to exit while submitters are excluded. A later send will start a new generation. */
  retireIfIdle(): boolean {
    return this.files.control(() => {
      const worker = this.files.worker(this.id);
      if (worker.generation !== this.generation || worker.stop) return true;
      if (this.state !== "idle" || this.#current || this.#inflight.size || this.#queued.length ||
          this.unclaimed().length || this.files.pendingInteractions(this.id, this.generation).length) return false;
      this.files.write(this.id, "worker.json", { ...worker, stop: true }, workerRecord);
      return true;
    });
  }

  /** Startup failures and a requested stop have known outcomes. Preserve unexpected in-flight failures for reconciliation. */
  close(error?: string) {
    const worker = this.files.worker(this.id);
    if (worker.generation !== this.generation) return;
    const failed = error !== undefined && !worker.stop;
    if (failed && this.state !== "starting") {
      this.save({ state: "error", activity: "ACP 执行失败", error });
      return;
    }
    const requestIds = this.unclaimed().map(message => message.requestId);
    if (requestIds.length) {
      const now = Date.now();
      this.files.publishOutput(this.id, {
        cycleId: randomUUID(), generation: this.generation, startedAt: now, finishedAt: now,
        state: failed ? "failed" : "cancelled", requestIds, text: "",
        error: failed ? error : "worker 在领取消息前已停止。",
      });
    }
    this.save(failed ? { state: "error", activity: "启动失败", error } : { state: "stopped", activity: "已停止" });
    this.files.clearTransient(this.id);
  }

  /** Reload seals uncertainty. It never turns a receipt into permission to replay. */
  recover(receipts: Iterable<{ generation: string; requestId: string }> = []) {
    const requests = new Set(this.files.messages(this.id).filter(m => m.generation === this.generation).map(m => m.requestId));
    for (const receipt of receipts) {
      if (receipt.generation === this.generation && requests.has(receipt.requestId)) {
        this.#accepted.add(receipt.requestId);
        this.#inflight.add(receipt.requestId);
      }
    }
    let latest = this.files.output(this.id);
    if (latest?.generation === this.generation) {
      for (const id of latest.requestIds) this.#assigned.add(id);
    }
    if (this.#saved?.cycle?.state === "running" && latest?.cycleId !== this.#saved.cycle.cycleId) {
      const interrupted: AgentOutput = {
        cycleId: this.#saved.cycle.cycleId,
        generation: this.#saved.cycle.generation,
        startedAt: this.#saved.cycle.startedAt,
        finishedAt: Date.now(),
        state: "interrupted",
        requestIds: [...this.#saved.cycle.requestIds],
        text: "",
        ...(this.#saved.cycle.error ? { error: this.#saved.cycle.error } : {}),
      };
      this.files.publishOutput(this.id, interrupted);
      latest = interrupted;
      for (const id of interrupted.requestIds) this.#assigned.add(id);
    }
    for (const requestId of this.#accepted) {
      this.#assigned.add(requestId);
      if (latest?.generation === this.generation && latest.requestIds.includes(requestId)) continue;
      const interrupted: AgentOutput = {
        cycleId: requestId,
        generation: this.generation,
        startedAt: this.files.worker(this.id).startedAt,
        finishedAt: Date.now(),
        state: "interrupted",
        requestIds: [requestId],
        text: "",
        error: "领取后执行结果不明；未重跑。",
      };
      this.files.publishOutput(this.id, interrupted);
      latest = interrupted;
    }
  }
}
