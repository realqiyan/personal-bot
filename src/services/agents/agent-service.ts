import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { packageVersion, releaseLine } from "../../common/version.js";
import { requireThat } from "../../common/validation.js";
import { AgentFiles, status, toDescriptor, workerRecord } from "../../storage/agent-files.js";
import { workerReportPageSize } from "../../model/agent.js";
import type {
  AgentCycle,
  AgentDescriptor,
  AgentHost,
  AgentMessage,
  AgentOptions,
  AgentOwner,
  AgentOutput,
  AgentPendingRequest,
  AgentResponseInput,
  AgentStartOptions,
  AgentView,
  AgentWorkerRecord,
} from "../../model/agent.js";
import { acpInteractionReply } from "../../storage/acp-files.js";
import { AgentRun } from "./agent-run.js";

export type { AgentHost } from "../../model/agent.js";

function reportPage(report: string, offset: number, limit: number) {
  requireThat(offset <= report.length, "分页位置超出报告。");
  const end = offset + limit;
  return { report: report.slice(offset, end), totalLength: report.length, nextOffset: end < report.length ? end : null };
}

function isStopped(view: AgentView) {
  return view.state === "stopped" || view.state === "error";
}

/** Recover control roots for one native session from its shared control directory. */
export function workerControlRoots(directory: string, sessionId: string, id?: string): string[] {
  const files = new AgentFiles(directory);
  const record = id ? files.optional(id, "worker.json", workerRecord) : undefined;
  const records = id ? (record ? [record] : []) : files.list();
  return [...new Set(records.filter(w => w.parentSessionId === sessionId &&
    releaseLine(w.release) === releaseLine(packageVersion)).map(w => w.ownerWorkspace ?? w.workspace))];
}

/** Host-neutral lifecycle manager for cross-harness ACP workers. */
export class AgentService {
  private readonly files: AgentFiles;
  #closed = false;
  #closing: Promise<void> | undefined;
  readonly #releasing = new Map<string, Promise<void>>();

  constructor(readonly root: string, directory: string, readonly host: AgentHost) {
    this.files = new AgentFiles(directory);
  }

  private alive(id: string) { return this.#releasing.has(id) || this.host.alive(id); }
  private check() { requireThat(!this.#closed, "worker 服务已关闭。"); }
  private owned(w: AgentWorkerRecord, owner: AgentOwner) {
    return (w.ownerWorkspace ?? w.workspace) === this.root && w.parentSessionId === owner.sessionId;
  }
  private get(id: string, owner: AgentOwner): AgentWorkerRecord {
    this.check();
    const w = this.files.optional(id, "worker.json", workerRecord);
    if (!w) {
      throw Object.assign(new Error(`找不到任务 ${id}。请用 worker_list 查询当前会话的 taskId。`), { code: "ENOENT" });
    }
    requireThat(this.owned(w, owner), "请使用当前会话拥有的 taskId。");
    requireThat(releaseLine(w.release) === releaseLine(packageVersion), "任务与当前版本不兼容。请用 worker_send 派发新任务。");
    return w;
  }
  /** A second mount can see the new generation before the launcher has published its PID. */
  private stableRecord(id: string, owner: AgentOwner) {
    const record = this.get(id, owner);
    return record.pid ? record : this.files.control(() => this.get(id, owner));
  }
  private records(owner: AgentOwner) {
    this.check();
    return this.files.list().filter(w => this.owned(w, owner) &&
      releaseLine(w.release) === releaseLine(packageVersion));
  }

  has(id: string, owner: AgentOwner): boolean {
    if (this.#closed) return false;
    const w = this.files.optional(id, "worker.json", workerRecord);
    return Boolean(w && this.owned(w, owner) && releaseLine(w.release) === releaseLine(packageVersion));
  }

  list(owner: AgentOwner): AgentView[] {
    return this.records(owner).map(record => this.summary(record.pid ? record : this.stableRecord(record.agentId, owner), owner));
  }

  private summary(w: AgentWorkerRecord, owner: AgentOwner): AgentView {
    // Resolve a turn's result separately, only for tasks considered for the requested page.
    const view = this.view(w, owner);
    if (view.state === "idle") view.activity = "空闲";
    if (isStopped(view) && view.cycle?.state === "running") delete view.cycle;
    return view;
  }

  private view(w: AgentWorkerRecord, owner: AgentOwner): AgentView {
    // A worker can persist its final error and exit during the liveness check.
    const alive = this.alive(w.agentId);
    const saved = this.files.optional(w.agentId, "state.json", status);
    const current = saved?.generation === w.generation ? saved : undefined;
    const selection = current?.selection && Object.keys(current.selection).length ? current.selection : undefined;
    const stopping = w.stop || current?.state === "stopped";
    const state = alive
      ? stopping ? "stopping" : current?.state ?? "starting"
      : current?.state === "error" ? "error" : "stopped";
    // A stopping worker no longer reads replies, even while its interaction files still exist.
    const pendingRequests: AgentPendingRequest[] = state === "busy" && current?.cycle
      ? this.files.pendingInteractions(w.agentId, w.generation)
        .filter(item => item.cycleId === current.cycle?.cycleId).map(item => (
        item.kind === "permission"
          ? { requestId: item.requestId, kind: "permission" as const, description: item.description, options: item.options }
          : item.kind === "form"
            ? { requestId: item.requestId, kind: "form" as const, message: item.message, schema: item.schema }
            : { requestId: item.requestId, kind: "url" as const, message: item.message, url: item.url }
      ))
      : [];
    const capabilities = saved?.capabilities;
    return {
      ...toDescriptor(w),
      startedAt: w.startedAt,
      sequence: w.sequence,
      generation: w.generation,
      owned: this.owned(w, owner),
      alive,
      backend: w.acp.backend,
      transport: "acp",
      capabilities: {
        steer: false,
        resume: Boolean(capabilities?.resume || capabilities?.load),
        transcript: false,
      },
      ...(selection ? { selection } : {}),
      state,
      activity: alive ? current?.activity ?? "启动" : current?.error ?? "已停止",
      ...(current?.cycle ? { cycle: current.cycle } : {}),
      ...(current?.error ? { error: current.error } : {}),
      ...(pendingRequests.length ? { pendingRequests } : {}),
    };
  }

  /** A reply must still belong to the active task when we commit it. */
  respond(id: string, owner: AgentOwner, turn: number, input: AgentResponseInput) {
    const { requestId: messageId } = this.turn(id, owner, turn);
    this.files.control(() => {
      const w = this.get(id, owner);
      const view = this.view(w, owner);
      const target = view.pendingRequests?.find(item => item.requestId === input.requestId);
      requireThat(target && view.cycle?.requestIds.includes(messageId), "该任务没有此待答请求。请用 worker_result 查看当前交互。");
      const path = "interactions/" + target.requestId + "-reply.json";
      const base = { generation: w.generation, requestId: target.requestId };
      if (target.kind === "permission") {
        requireThat(input.action === "select" || input.action === "cancel", "权限请求用 select 和用户选择的 optionId，或用 cancel 取消。");
        const optionId = input.action === "cancel" ? null : input.optionId;
        requireThat(optionId === null || (optionId !== undefined && target.options.some(item => item.optionId === optionId)), "请选择待答请求中列出的 optionId。");
        this.files.write(id, path, { ...base, kind: target.kind, optionId }, acpInteractionReply, true);
        return;
      }
      requireThat(input.action !== "select", "只有权限请求可用 select。");
      if (target.kind === "form" && input.action === "accept") {
        requireThat(input.content, "提交表单需要 content。");
        if (Array.isArray(target.schema.required)) {
          for (const field of target.schema.required) {
            requireThat(typeof field === "string" && Object.hasOwn(input.content, field), `缺少必填表单字段 ${field}。`);
          }
        }
      } else {
        requireThat(input.content === undefined, "只有接受表单时可传入 content。");
      }
      this.files.write(id, path, {
        ...base, kind: target.kind, action: input.action,
        ...(input.content ? { content: input.content } : {}),
      }, acpInteractionReply, true);
    });
  }

  private checkCapacity(owner: AgentOwner) {
    const count = this.records(owner).filter(record => this.host.hasProcessGroup(record.agentId)).length;
    requireThat(count < 50, "当前会话已有 50 个执行进程，请等待空闲进程释放后再派发。");
  }

  /** The caller holds the control lock through allocation, enqueue and PID publication. */
  private launch(d: AgentDescriptor, generation: string) {
    try {
      this.host.launch(d, this.files.directory(d.agentId), generation);
    } catch (error) {
      new AgentRun(this.files, d.agentId, generation).close(String(error));
      throw error;
    }
  }

  async start(input: AgentStartOptions, owner: AgentOwner, workspace = this.root) {
    this.check();
    const { backend, message: initial, files: attachments, templateId, optionSources, ...supplied } = input;
    this.host.available(backend);
    const clean = Object.fromEntries(Object.entries(supplied).filter(([, v]) => v !== undefined)) as AgentOptions;
    const options = this.host.filterOptions ? this.host.filterOptions(backend, clean) : clean;
    const reference = this.host.prepare(backend, options, this.root);
    const files = (attachments ?? []).map(p => realpathSync(resolve(workspace, p)));
    return this.files.control(() => {
      this.checkCapacity(owner);
      const agentId = randomUUID(), generation = randomUUID();
      const descriptor: AgentDescriptor = {
        agentId, release: packageVersion, workspace, parentSessionId: owner.sessionId, options,
        ...(templateId ? { templateId } : {}),
        ...(optionSources ? { optionSources } : {}),
      };
      this.files.create(descriptor, { generation, sequence: 0, stop: false, startedAt: Date.now() }, reference, this.root);
      const request = initial || files.length ? this.files.enqueue(agentId, initial ?? "", "steer", files) : undefined;
      this.launch(descriptor, generation);
      return { agentId, ...(request ? { requestId: request.requestId, turn: request.sequence } : {}) };
    });
  }

  /** Reconcile the old generation before accepting a new input. Never deliver an old message again. */
  private restart(worker: AgentWorkerRecord, owner: AgentOwner) {
    const id = worker.agentId;
    this.host.available(worker.acp.backend);
    this.checkCapacity(owner);
    const previous = this.files.reference(id);
    const existing = this.files.output(id);
    this.files.retainInputs(worker);
    const missing = worker.sequence > 0 && !this.files.turn(id, worker.sequence);
    const latest = missing ? this.requestForTurn(worker, worker.sequence) : undefined;
    if (existing) this.files.retainOutput(id, existing,
      latest && existing.requestIds.at(-1) === latest ? worker.sequence : undefined);
    for (const cycle of this.cyclesFor(this.view(worker, owner), existing)) {
      if (cycle.generation !== worker.generation || cycle.state !== "interrupted" || cycle.cycleId === existing?.cycleId) continue;
      const interrupted = { ...cycle, state: cycle.state, finishedAt: cycle.finishedAt ?? Date.now(), text: "" };
      this.files.publishOutput(id, interrupted);
      if (latest && cycle.requestIds.at(-1) === latest) this.files.retainOutput(id, interrupted, worker.sequence);
    }
    this.files.clearTransient(id);
    const next: AgentWorkerRecord = { ...worker, generation: randomUUID(), stop: false, startedAt: Date.now() };
    delete next.pid;
    this.files.write(id, "worker.json", next, workerRecord);
    const restore = previous.sessionId !== null && (previous.capabilities?.resume || previous.capabilities?.load);
    this.files.write(id, "state.json", {
      generation: next.generation, state: "starting", activity: "启动", updatedAt: Date.now(),
      sessionId: restore ? previous.sessionId : null,
      ...(restore && previous.capabilities ? { capabilities: previous.capabilities } : {}),
    }, status);
    return next;
  }

  /** Reuse a live process or start one. Multiple mounts serialize this decision with idle retirement. */
  async activate(id: string, owner: AgentOwner, input?: { message: string; delivery?: AgentMessage["delivery"]; files?: string[] }, signal?: AbortSignal) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      this.check();
      signal?.throwIfAborted();
      const result = this.files.control(() => {
        const worker = this.get(id, owner);
        const view = this.view(worker, owner);
        if (view.alive && (view.state === "stopping" || view.state === "error")) return;
        // The old peer can outlive its worker. Never enqueue into a generation without its leader.
        if (!view.alive && this.host.hasProcessGroup(id)) return;
        const delivery = input?.delivery ?? "followUp";
        requireThat(!(view.alive && delivery === "steer" && view.state !== "idle"), "该 ACP worker 运行中不支持 steer；请用 delivery: followUp 排队。");
        const files = input?.files?.map(path => realpathSync(resolve(worker.workspace, path))) ?? [];
        const restart = view.alive ? undefined : this.restart(worker, owner);
        const request = input ? this.files.enqueue(id, input.message, delivery, files) : undefined;
        if (restart) this.launch(toDescriptor(restart), restart.generation);
        return { agentId: id, ...(request ? { requestId: request.requestId, turn: request.sequence } : {}) };
      });
      if (result) return result;
      requireThat(Date.now() < deadline, "上一个执行进程仍在退出，本轮未入队。");
      await delay(50, undefined, { signal });
    }
  }

  /** Cancel all unfinished turns at this point, leaving the task and its settled history available. */
  cancel(id: string, owner: AgentOwner) {
    this.get(id, owner);
    return this.files.control(() => {
      const worker = this.get(id, owner);
      if (!this.alive(id)) return [];
      const pending = this.files.messages(id).filter(item => item.generation === worker.generation);
      if (pending.length) this.markStopping(worker);
      return pending.map(item => item.sequence);
    });
  }

  private markStopping(worker: AgentWorkerRecord) {
    this.files.write(worker.agentId, "worker.json", { ...worker, stop: true }, workerRecord);
  }

  stop(id: string, owner: AgentOwner) {
    this.get(id, owner);
    this.files.control(() => this.markStopping(this.get(id, owner)));
  }

  cycles(id: string, owner: AgentOwner): AgentCycle[] {
    return this.cyclesFor(this.view(this.get(id, owner), owner), this.files.output(id));
  }

  private cyclesFor(view: AgentView, output: AgentOutput | undefined): AgentCycle[] {
    const id = view.agentId;
    const values: AgentCycle[] = [];
    if (output) {
      values.push({
        cycleId: output.cycleId,
        generation: output.generation,
        startedAt: output.startedAt,
        finishedAt: output.finishedAt,
        state: output.state,
        requestIds: output.requestIds,
        ...(output.error ? { error: output.error } : {}),
      });
    }
    if (view.cycle && !values.some(c => c.cycleId === view.cycle!.cycleId)) {
      values.push(isStopped(view)
        ? { ...view.cycle, state: "interrupted", finishedAt: view.cycle.finishedAt ?? Date.now() }
        : view.cycle);
    }
    if (isStopped(view)) {
      const w = this.files.worker(id), saved = this.files.optional(id, "state.json", status);
      for (const requestId of saved?.generation === w.generation ? saved.accepted ?? [] : []) {
        if (values.some(c => c.generation === w.generation && c.requestIds.includes(requestId))) continue;
        values.push({
          cycleId: requestId,
          generation: w.generation,
          startedAt: w.startedAt,
          finishedAt: Date.now(),
          state: "interrupted",
          requestIds: [requestId],
          error: "领取后执行结果不明；未重跑。",
        });
      }
      // A crash can leave both a claimed turn and later, unclaimed messages in the inbox.
      const unclaimed = this.files.messages(id)
        .filter(item => item.generation === w.generation && !values.some(c => c.requestIds.includes(item.requestId)))
        .map(item => item.requestId);
      if (unclaimed.length) {
        values.push({
          cycleId: w.generation,
          generation: w.generation,
          startedAt: w.startedAt,
          finishedAt: Date.now(),
          state: "interrupted",
          requestIds: unclaimed,
          error: view.error ?? "子进程在交付前退出。",
        });
      }
    }
    return values;
  }

  status(id: string, owner: AgentOwner) {
    const worker = this.stableRecord(id, owner);
    const view = this.view(worker, owner);
    const cycle = this.cyclesFor(view, this.files.output(id)).at(-1);
    return cycle ? { ...view, cycle } : view;
  }

  /** Old counters can advance before their input appears. Never attribute a previous output by recency alone. */
  private requestForTurn(worker: AgentWorkerRecord, turn: number) {
    const id = worker.agentId;
    const input = this.files.turn(id, turn);
    if (input) return input.requestId;
    const archived = this.files.previousTurn(id, turn);
    if (archived) return archived;
    const pending = this.files.messages(id).find(item => item.generation === worker.generation && item.sequence === turn);
    if (pending) return pending.requestId;
    if (turn !== worker.sequence) return;
    if (worker.latestRequestId) return worker.latestRequestId;
    if (turn !== 1) return;
    const saved = this.files.optional(id, "state.json", status);
    const output = this.files.output(id);
    const known = new Set<string>();
    if (saved?.generation === worker.generation) {
      if (saved.activeRequestId) known.add(saved.activeRequestId);
      for (const value of saved.accepted ?? []) known.add(value);
      for (const value of saved.cycle?.requestIds ?? []) known.add(value);
    }
    if (output?.generation === worker.generation) for (const value of output.requestIds) known.add(value);
    return known.size === 1 ? [...known][0] : undefined;
  }

  /** Resolve the default once so newly queued follow-ups cannot change a running wait. */
  turn(id: string, owner: AgentOwner, requested?: number) {
    const worker = this.stableRecord(id, owner);
    const turn = requested ?? worker.sequence;
    requireThat(Number.isSafeInteger(turn) && turn >= 1 && turn <= worker.sequence, "该任务没有指定的轮次。");
    const requestId = this.requestForTurn(worker, turn);
    requireThat(requestId, "无法确定这条历史记录的轮次归属。");
    return { turn, requestId };
  }

  turnSummary(id: string, owner: AgentOwner, turn: number) {
    const requestId = turn && this.requestForTurn(this.stableRecord(id, owner), turn);
    if (!requestId) return { status: "unavailable" as const };
    const task = this.task(id, owner, requestId);
    return { status: task.status, ...("selection" in task && task.selection ? { selection: task.selection } : {}) };
  }

  inspect(id: string, owner: AgentOwner) {
    const view = this.status(id, owner);
    const inbox = isStopped(view) ? [] : this.files.messages(id).filter(item => item.generation === view.generation);
    const active = inbox.find(item => view.cycle?.requestIds.includes(item.requestId));
    const queuedTurns = inbox.filter(item => item !== active).map(item => item.sequence);
    return { ...view, ...(active ? { activeTurn: active.sequence } : {}), queuedTurns };
  }

  /** A task is always selected by its receipt, never by the process's current or last turn. */
  task(id: string, owner: AgentOwner, requestId: string, offset = 0, limit = workerReportPageSize) {
    const worker = this.stableRecord(id, owner);
    // Read the inbox before the output. The worker removes the input just before publishing its result.
    const queued = this.files.messages(id, requestId).some(item => item.generation === worker.generation);
    const view = this.view(worker, owner);
    const output = this.files.output(id, requestId);
    const cycle = this.cyclesFor(view, output).find(item => item.requestIds.includes(requestId));
    requireThat(queued || cycle, "找不到该轮结果。请用 worker_list 核对任务和轮次。");
    if (cycle && cycle.state !== "running") {
      return {
        status: cycle.state,
        ...(output?.context ? { context: output.context } : {}),
        ...(output?.selection ? { selection: output.selection } : {}),
        ...(cycle.error ? { error: cycle.error } : {}),
        ...reportPage(output?.text ?? "", offset, limit),
      };
    }
    requireThat(offset === 0, "任务尚未结束，不能翻页。");
    const selection = cycle && view.selection ? { selection: view.selection } : {};
    if (view.pendingRequests?.length && view.cycle?.requestIds[0]) {
      const waiting = this.files.messages(id, view.cycle.requestIds[0])[0];
      if (waiting && waiting.generation === worker.generation) {
        return {
          status: cycle ? "needs_reply" as const : "blocked" as const,
          waiting: waiting.sequence, pendingRequests: view.pendingRequests, ...selection,
        };
      }
    }
    return cycle ? { status: "running" as const, activity: view.activity, ...selection } : { status: "queued" as const };
  }

  private release(id: string) {
    let pending = this.#releasing.get(id);
    if (!pending) {
      const generation = this.files.worker(id).generation;
      pending = Promise.resolve().then(async () => {
        if (this.files.worker(id).generation === generation) {
          await this.host.release(id, generation);
          this.files.clearTransient(id);
        }
      }).finally(() => this.#releasing.delete(id));
      this.#releasing.set(id, pending);
    }
    return pending;
  }

  close(owner?: AgentOwner, preserve = false) {
    return this.#closing ??= this.dispose(owner, preserve);
  }

  private async dispose(owner?: AgentOwner, preserve = false) {
    if (this.#closed) return;
    const ownedRecords = !preserve && owner ? this.records(owner) : [];
    const aliveIds = ownedRecords.filter(w => this.alive(w.agentId)).map(w => w.agentId);
    this.#closed = true;
    const errors: unknown[] = [];
    for (const id of aliveIds) { try { this.files.control(() => this.markStopping(this.files.worker(id))); } catch (error) { errors.push(error); } }
    const deadline = Date.now() + 5000;
    while (aliveIds.some(id => this.alive(id)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    const groups = ownedRecords.filter(w => this.host.hasProcessGroup(w.agentId));
    const released = await Promise.allSettled(groups.map(w => this.release(w.agentId)));
    for (const value of released) if (value.status === "rejected") errors.push(value.reason);
    if (!preserve && owner) {
      for (const w of ownedRecords) {
        if (!this.host.hasProcessGroup(w.agentId)) {
          try { this.files.removeWorker(w.agentId); } catch (error) { errors.push(error); }
        }
      }
    }
    if (errors.length) throw new AggregateError(errors, "停止或释放 worker 失败；请核对仍存活的执行资源。");
  }
}
