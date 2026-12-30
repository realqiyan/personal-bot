import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentDescriptor, AgentMessage, AgentOutput } from "../../model/agent.js";
import type { AcpAnswer, AcpElicitationAction, AcpElicitationContent, AcpInteraction } from "../../model/acp.js";
import { AgentFiles } from "../../storage/agent-files.js";
import { acpAnswer, acpInteraction, acpInteractionReply } from "../../storage/acp-files.js";
import { AgentRun } from "./agent-run.js";

const idleReleaseMs = 2_000;

export interface AcpProgress { kind: "text" | "thought" | "tool" | "activity"; text?: string; messageId?: string; activity?: string }
export class AcpAnswerBuffer {
  #text = "";
  #messageId: string | undefined;
  get text() { return this.#text; }
  reset() { this.#text = ""; this.#messageId = undefined; }
  update(value: AcpProgress) {
    if (value.kind === "tool") this.reset();
    if (value.kind !== "text") return;
    if (value.messageId && value.messageId !== this.#messageId) this.#text = "";
    this.#messageId = value.messageId; this.#text += value.text ?? "";
  }
}
export interface AcpWork {
  readonly signal: AbortSignal;
  prompt(request: AgentMessage): Promise<{ stopReason: string } & Pick<AgentOutput, "context" | "selection">>;
  cancel(): Promise<void>;
}

/** ACP prompt completion is the receipt boundary; output publishes before state returns to idle. */
export class AcpAgentRun {
  readonly execution: AgentRun;
  readonly #answer = new AcpAnswerBuffer();
  #lastActivity = 0;
  #stopping = false;
  #work: Promise<void> | undefined;
  #stop: Promise<void> | undefined;
  #failure: unknown;

  constructor(readonly files: AgentFiles, readonly descriptor: AgentDescriptor, readonly generation: string,
    readonly work: AcpWork, readonly exactAnswer: boolean, execution?: AgentRun) {
    this.execution = execution ?? new AgentRun(files, descriptor.agentId, generation);
  }

  private get id() { return this.descriptor.agentId; }
  private current() { return this.files.worker(this.id).generation === this.generation; }

  update(value: AcpProgress) {
    if (!this.execution.current || !this.current()) return;
    this.#answer.update(value);
    if (Date.now() - this.#lastActivity >= 500) {
      this.#lastActivity = Date.now();
      this.execution.save({ state: this.#stopping ? "stopping" : "busy", activity: value.activity ?? (value.kind === "text" ? "回答" : "思考") });
    }
  }

  get acceptsInteraction() {
    if (!this.execution.current || this.#stopping) return false;
    const worker = this.files.worker(this.id);
    return worker.generation === this.generation && !worker.stop;
  }

  private async interact(request: AcpInteraction, signal: AbortSignal) {
    const cycleId = this.execution.current?.cycleId;
    if (!cycleId || signal.aborted || !this.acceptsInteraction) return;
    const { requestId } = request;
    this.files.ensureSubdirectory(this.id, "interactions");
    this.files.write(this.id, "interactions/" + requestId + ".json", { ...request, cycleId }, acpInteraction, true);
    this.execution.save({ state: "busy", activity: request.kind === "permission" ? "等待确认" : "等待回复" });
    try {
      while (!signal.aborted && this.execution.current?.cycleId === cycleId && this.acceptsInteraction) {
        const reply = this.files.optional(this.id, "interactions/" + requestId + "-reply.json", acpInteractionReply);
        if (reply?.generation === this.generation && reply.kind === request.kind && reply.requestId === requestId) {
          this.execution.save({ state: "busy", activity: "已答复" });
          return reply;
        }
        await delay(100);
      }
      return;
    } finally {
      this.files.removeInteraction(this.id, requestId);
    }
  }

  async permission(
    description: string,
    options: Extract<AcpInteraction, { kind: "permission" }>["options"],
    signal: AbortSignal,
  ): Promise<string | null> {
    const reply = await this.interact({
      generation: this.generation, requestId: randomUUID(), kind: "permission", description, options,
    }, signal);
    return reply?.kind === "permission" ? reply.optionId : null;
  }

  async elicitation(
    input: { mode: "form"; message: string; schema: Record<string, unknown> } | { mode: "url"; message: string; url: string },
    signal: AbortSignal,
  ): Promise<{ action: AcpElicitationAction; content?: AcpElicitationContent }> {
    const base = { generation: this.generation, requestId: randomUUID(), message: input.message };
    const reply = await this.interact(input.mode === "form"
      ? { ...base, kind: "form", schema: input.schema }
      : { ...base, kind: "url", url: input.url }, signal);
    if (!reply || reply.kind === "permission") return { action: "cancel" };
    return { action: reply.action, ...(reply.kind === "form" && reply.content ? { content: reply.content } : {}) };
  }

  async run() {
    let idleSince: number | undefined;
    this.execution.recover();
    this.execution.save({ state: "idle", activity: "空闲" });
    while (!this.#stopping && this.current() && !this.work.signal.aborted) {
      this.files.check(); if (this.#failure) throw this.#failure;
      if (this.files.worker(this.id).stop) { await this.stop(); break; }
      if (!this.#work) {
        const [request] = this.execution.unclaimed();
        if (!request) {
          idleSince ??= Date.now();
          if (Date.now() - idleSince >= idleReleaseMs && this.execution.retireIfIdle()) break;
        } else {
          idleSince = undefined;
          const pending = this.perform(request).finally(() => { if (this.#work === pending) this.#work = undefined; });
          this.#work = pending;
          void pending.catch(error => { this.#failure = error; });
        }
      }
      await delay(100);
    }
    if (!this.current() && !this.#stopping) await this.stop();
    if (!this.#stopping) await this.#work;
    if (this.work.signal.aborted && !this.#stopping) throw this.work.signal.reason;
  }

  private async perform(request: AgentMessage) {
    this.#answer.reset();
    const admitted = this.files.control(() => {
      const worker = this.files.worker(this.id);
      if (worker.generation !== this.generation || worker.stop) return false;
      this.execution.claim(request.requestId);
      this.execution.enter(request.requestId);
      this.execution.begin();
      this.execution.setActiveRequest(request.requestId);
      return true;
    });
    if (!admitted) return;
    let result: AcpAnswer;
    let applied: Pick<AgentOutput, "context" | "selection"> = {};
    try {
      const end = await this.work.prompt(request);
      applied = end;
      let snapshot: AcpAnswer | undefined;
      if (this.exactAnswer) {
        snapshot = this.files.optional(this.id, "acp-answer.json", acpAnswer);
        this.files.remove(this.id, "acp-answer.json");
        if (snapshot?.generation !== this.generation || snapshot.requestId !== request.requestId) snapshot = undefined;
      }
      const answer = this.exactAnswer ? snapshot?.answer ?? "" : this.#answer.text;
      const state = end.stopReason === "cancelled" ? "cancelled" : end.stopReason === "end_turn" &&
        (!this.exactAnswer || snapshot?.state === "completed") && answer.trim() ? "completed" : "failed";
      result = {
        generation: this.generation,
        requestId: request.requestId,
        state,
        answer,
        ...(state === "failed" ? { error: snapshot?.error ?? "ACP 工作未产生有效最终回答：" + end.stopReason } : {}),
      };
    } catch (error) {
      if (this.exactAnswer) this.files.remove(this.id, "acp-answer.json");
      result = {
        generation: this.generation,
        requestId: request.requestId,
        answer: this.#answer.text,
        state: "failed",
        error: String(error),
      };
    }
    // Serialize terminal publication with cancellation, including an interaction that ended before stop().
    this.files.control(() => {
      const worker = this.files.worker(this.id);
      if (worker.generation !== this.generation) return;
      const state = this.#stopping || worker.stop ? "cancelled" : this.work.signal.aborted ? "interrupted" : result.state;
      if (state === "completed") this.execution.consume(request.requestId);
      this.execution.finish({ ...applied, state, answer: result.answer, ...(result.error ? { error: result.error } : {}) });
    });
  }

  settled() { return this.#work; }

  stop(): Promise<void> {
    return this.#stop ??= (async () => {
      this.#stopping = true;
      if (this.current()) this.execution.save({ state: "stopping", activity: "停止" });
      const pending = this.#work;
      if (!pending) return;
      const grace = new AbortController();
      try {
        const cancelAndSettle = this.work.cancel().catch(() => {}).then(() => pending);
        await Promise.race([cancelAndSettle, delay(4000, undefined, { signal: grace.signal })]);
      } finally { grace.abort(); }
    })();
  }
}
