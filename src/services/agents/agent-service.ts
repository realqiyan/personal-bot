import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { object } from "../../common/json.js";
import { packageVersion, releaseLine } from "../../common/version.js";
import { requireThat } from "../../common/validation.js";
import { AgentFiles, outputRecord, status, toDescriptor, workerRecord } from "../../storage/agent-files.js";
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

export type { AgentHost } from "../../model/agent.js";

export function reportPage(report: string, offset: number, limit: number) {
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
  #preserve = false;
  readonly #starting = new Map<string, { generation: string; controller: AbortController; stage: "validate" | "launch" }>();
  readonly #launches = new Set<Promise<unknown>>();
  #closing: Promise<void> | undefined;
  readonly #releasing = new Map<string, Promise<void>>();

  constructor(readonly root: string, directory: string, readonly host: AgentHost) {
    this.files = new AgentFiles(directory);
  }

  private alive(id: string) { return this.#starting.has(id) || this.#releasing.has(id) || this.host.alive(id); }
  private check() { requireThat(!this.#closed, "worker 服务已关闭。"); }
  private owned(w: AgentWorkerRecord, owner: AgentOwner) {
    return (w.ownerWorkspace ?? w.workspace) === this.root && w.parentSessionId === owner.sessionId;
  }
  private get(id: string, owner: AgentOwner): AgentWorkerRecord {
    this.check();
    const w = this.files.optional(id, "worker.json", workerRecord);
    if (!w) {
      throw Object.assign(new Error(`找不到助手会话 ${id}。用 worker_discover 查询 target="workers" 取得当前会话的 workerId。`), { code: "ENOENT" });
    }
    requireThat(this.owned(w, owner), "请使用当前会话拥有的 workerId。");
    requireThat(releaseLine(w.release) === releaseLine(packageVersion), "助手会话与当前版本不兼容。可用 worker_create 新建会话。");
    return w;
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

  list(owner: AgentOwner): AgentView[] { return this.records(owner).map(w => this.summary(w, owner)); }

  private summary(w: AgentWorkerRecord, owner: AgentOwner): AgentView {
    // Listing also checks capacity. Don't read inboxes or reports to infer task results here.
    const view = this.view(w, owner);
    if (view.state === "idle") view.activity = "空闲";
    if (isStopped(view) && view.cycle?.state === "running") delete view.cycle;
    return view;
  }

  private view(w: AgentWorkerRecord, owner: AgentOwner): AgentView {
    // A worker can persist its final error and exit during the liveness check.
    const alive = this.alive(w.agentId), pending = this.#starting.get(w.agentId);
    const saved = this.files.optional(w.agentId, "state.json", status);
    const current = saved?.generation === w.generation ? saved : undefined;
    const starting = pending && !pending.controller.signal.aborted;
    const selection = current?.selection && Object.keys(current.selection).length ? current.selection : undefined;
    const state = alive
      ? starting ? "starting" : w.stop || pending?.controller.signal.aborted ? "stopping" : current?.state ?? "starting"
      : current?.state === "error" ? "error" : "stopped";
    // A stopping worker no longer reads replies, even while its interaction files still exist.
    const pendingRequests: AgentPendingRequest[] = state === "busy"
      ? this.files.pendingInteractions(w.agentId, w.generation)
        .filter(item => !item.cycleId || item.cycleId === current?.cycle?.cycleId).map(item => (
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
      activity: starting ? "启动" : alive ? current?.activity ?? "启动" : current?.error ?? "已停止",
      ...(current?.cycle ? { cycle: current.cycle } : {}),
      ...(current?.error ? { error: current.error } : {}),
      ...(pendingRequests.length ? { pendingRequests } : {}),
    };
  }

  /** Answer a pending permission or elicitation request forwarded by the worker. */
  respond(id: string, input: AgentResponseInput, owner: AgentOwner) {
    const w = this.get(id, owner);
    const pending = this.view(w, owner).pendingRequests ?? [];
    if (!input.requestId && pending.length > 1) {
      throw new Error("存在多条待回复请求，请指定 requestId：" + pending.map(item => item.requestId).join(", "));
    }
    const target = input.requestId ? pending.find(item => item.requestId === input.requestId) : pending[0];
    requireThat(target, input.requestId
      ? `没有待回复的请求 ${input.requestId}。用 worker_discover 查询 target="workers"、workerId="${id}" 的当前请求。`
      : "当前没有待回复的请求。");
    this.files.ensureSubdirectory(id, "interactions");
    if (target.kind === "permission") {
      requireThat(input.content === undefined, "请移除 content。权限请求用 action 回复，选择具体权限范围时加上 optionId。");
      let resolved: string | null = null;
      if (input.action === "cancel") {
        requireThat(input.optionId === undefined, "action 为 cancel 时不能同时指定 optionId。");
      } else if (input.optionId !== undefined) {
        const exact = target.options.find(option => option.optionId === input.optionId);
        const byKind = target.options.filter(option => option.kind === input.optionId);
        const matched = exact ?? (byKind.length === 1 ? byKind[0] : undefined);
        requireThat(matched, "权限 optionId 无效：" + input.optionId + "；可选：" +
          target.options.map(option => `${option.optionId}（${option.name}/${option.kind}）`).join(", "));
        if (input.action === "accept") {
          requireThat(!matched.kind.startsWith("reject_"), `optionId ${matched.optionId} 是拒绝选项，与 action: "accept" 冲突。`);
        } else {
          requireThat(!matched.kind.startsWith("allow_"), `optionId ${matched.optionId} 是允许选项，与 action: "decline" 冲突。`);
        }
        resolved = matched.optionId;
      } else {
        const pick = (...kinds: string[]) => kinds.map(kind => target.options.find(option => option.kind === kind)).find(Boolean)?.optionId;
        if (input.action === "accept") {
          const chosen = pick("allow_once", "allow_always");
          requireThat(chosen, "该权限请求没有可允许的选项；可选：" + target.options.map(option => option.optionId).join(", "));
          resolved = chosen;
        } else {
          resolved = pick("reject_once", "reject_always") ?? null;
        }
      }
      this.files.write(id, "interactions/" + target.requestId + "-reply.json",
        { generation: w.generation, requestId: target.requestId, kind: "permission", optionId: resolved }, acpInteractionReply, true);
      return this.view(w, owner);
    }
    if (target.kind === "form") {
      requireThat(input.optionId === undefined, "问答/表单请求不使用 optionId；请将答案填入 content。");
      if (input.action !== "accept") {
        requireThat(input.content === undefined, `action 为 ${input.action} 时不能传入 content。`);
      } else {
        requireThat(input.content === undefined || object(input.content), "问答/表单答复的 content 必须是对象。");
      }
      this.files.write(id, "interactions/" + target.requestId + "-reply.json", {
        generation: w.generation,
        requestId: target.requestId,
        kind: "form",
        action: input.action,
        ...(input.action === "accept" ? { content: input.content ?? {} } : {}),
      }, acpInteractionReply, true);
      return this.view(w, owner);
    }
    requireThat(input.optionId === undefined, "URL 确认请求不使用 optionId。");
    requireThat(input.content === undefined, "URL 确认请求不使用 content。");
    this.files.write(id, "interactions/" + target.requestId + "-reply.json", {
      generation: w.generation,
      requestId: target.requestId,
      kind: "url",
      action: input.action,
    }, acpInteractionReply, true);
    return this.view(w, owner);
  }

  async start(input: AgentStartOptions, owner: AgentOwner, workspace = this.root) {
    this.check();
    const { backend, message: initialMessage, files: initialFiles, ...supplied } = input;
    this.host.available(backend);
    const clean = Object.fromEntries(Object.entries(supplied).filter(([, v]) => v !== undefined)) as AgentOptions;
    const options = this.host.filterOptions ? this.host.filterOptions(backend, clean) : clean;
    const reference = this.host.prepare(backend, options, this.root);
    const prepared = this.files.control(() => {
      requireThat(this.list(owner).filter(v => v.alive).length < 50, "最多 50 个存活或启动中 worker；请先停止一个空闲会话。");
      const agentId = randomUUID();
      const files = (initialFiles ?? []).map(p => realpathSync(resolve(workspace, p)));
      const d: AgentDescriptor = {
        agentId,
        release: packageVersion,
        workspace,
        parentSessionId: owner.sessionId,
        options,
      };
      const run = { generation: randomUUID(), sequence: 0, stop: false, startedAt: Date.now() };
      this.files.create(d, run, reference, this.root);
      const initial = initialMessage ?? "";
      const request = initial || files.length ? this.files.enqueue(agentId, initial, "steer", files) : undefined;
      this.#starting.set(agentId, { generation: run.generation, controller: new AbortController(), stage: "launch" });
      return { d, run, request };
    });
    await this.launch(prepared.d, prepared.run.generation);
    return {
      ...this.view(this.files.worker(prepared.d.agentId), owner),
      ...(prepared.request ? { requestId: prepared.request.requestId, messageStatus: "queued" as const } : {}),
    };
  }

  private async launch(d: AgentDescriptor, generation: string, resume = false) {
    const pending = this.#starting.get(d.agentId);
    requireThat(pending?.generation === generation, "启动预约已失效。");
    const operation = (async () => {
      try {
        await this.host.launch(d, this.files.directory(d.agentId), generation, this.files.reference(d.agentId), resume, pending.controller.signal);
        requireThat(!this.#closed || this.#preserve, "worker 服务已关闭。");
        pending.controller.signal.throwIfAborted();
        const w = this.files.worker(d.agentId);
        requireThat(w.generation === generation && !w.stop, "worker 启动已取消或代次变化。");
      } catch (error) {
        const w = this.files.worker(d.agentId);
        if (w.generation === generation) {
          if (this.host.alive(d.agentId)) await this.release(d.agentId);
          const existing = this.files.optional(d.agentId, "state.json", status);
          this.files.write(d.agentId, "state.json", {
            generation,
            state: w.stop ? "stopped" : "error",
            activity: w.stop ? "已停止" : "启动失败",
            updatedAt: Date.now(),
            ...(existing?.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
            ...(existing?.capabilities ? { capabilities: existing.capabilities } : {}),
            ...(w.stop ? {} : { error: String(error) }),
          }, status);
        }
        throw error;
      } finally { if (this.#starting.get(d.agentId) === pending) this.#starting.delete(d.agentId); }
    })();
    this.#launches.add(operation);
    try { await operation; } finally { this.#launches.delete(operation); }
  }

  send(id: string, text: string, delivery: AgentMessage["delivery"], owner: AgentOwner, attachments: readonly string[] = [], requestId?: string) {
    const w = this.get(id, owner);
    return this.files.control(() => {
      const latest = this.files.worker(id);
      requireThat(this.alive(id) && this.#starting.get(id)?.stage !== "validate" && !latest.stop, "worker 已停止或仍在恢复校验，请等待显式恢复完成。");
      const view = this.view(latest, owner);
      requireThat(!(delivery === "steer" && view.state !== "idle"), "该 ACP worker 运行中不支持 steer；请用 delivery: followUp 排队。");
      const files = attachments.map(path => realpathSync(resolve(w.workspace, path)));
      const request = this.files.enqueue(id, text, delivery, files, requestId);
      return { ...this.view(this.files.worker(w.agentId), owner), requestId: request.requestId, messageStatus: "queued" as const };
    });
  }

  stop(id: string, owner: AgentOwner) {
    this.get(id, owner);
    this.requestStop(id);
    return this.summary(this.files.worker(id), owner);
  }

  private requestStop(id: string) {
    this.files.control(() => {
      const w = this.files.worker(id);
      w.stop = true;
      this.files.write(id, "worker.json", w, workerRecord);
    });
    this.#starting.get(id)?.controller.abort();
  }

  resume(id: string, text: string | undefined, owner: AgentOwner, requestId?: string) {
    return this.restart(id, owner, text, requestId);
  }

  private async restart(id: string, owner: AgentOwner, text?: string, requestId?: string) {
    const w = this.get(id, owner), d = toDescriptor(w), reference = this.files.reference(id);
    this.host.available(reference.backend);
    const reserved = this.files.control(() => {
      requireThat(!this.alive(id), "worker 仍在运行。");
      requireThat(this.list(owner).filter(v => v.alive).length < 50, "最多 50 个存活或启动中 worker。");
      const previous = this.files.worker(id), interrupted = this.cycles(id, owner);
      const pending = { generation: previous.generation, controller: new AbortController(), stage: "validate" as "validate" | "launch" };
      this.#starting.set(id, pending);
      return { previous, interrupted, pending };
    });
    const operation = (async () => {
      await this.host.validateSession(d, this.files.reference(id));
      requireThat(!this.#closed || this.#preserve, "worker 服务已关闭。");
      reserved.pending.controller.signal.throwIfAborted();
      const prepared = this.files.control(() => {
        requireThat(!this.host.alive(id) && this.files.worker(id).generation === reserved.previous.generation, "worker 已由其他操作恢复。");
        const existingOutput = this.files.output(id);
        const lastInterrupted = reserved.interrupted.findLast(
          ended => ended.generation === reserved.previous.generation && existingOutput?.cycleId !== ended.cycleId,
        );
        if (lastInterrupted && lastInterrupted.state !== "running") {
          this.files.write(id, "output.json", {
            cycleId: lastInterrupted.cycleId,
            generation: lastInterrupted.generation,
            startedAt: lastInterrupted.startedAt,
            finishedAt: lastInterrupted.finishedAt ?? Date.now(),
            state: lastInterrupted.state,
            requestIds: lastInterrupted.requestIds,
            text: "",
            ...(lastInterrupted.error ? { error: lastInterrupted.error } : {}),
          }, outputRecord);
        }
        this.files.clearTransient(id);
        const next: AgentWorkerRecord = {
          ...reserved.previous,
          generation: randomUUID(),
          sequence: 0,
          stop: false,
          startedAt: Date.now(),
        };
        delete next.pid;
        this.files.write(id, "worker.json", next, workerRecord);
        const request = text === undefined ? undefined : this.files.enqueue(id, text, "steer", [], requestId);
        reserved.pending.generation = next.generation;
        reserved.pending.stage = "launch";
        return { run: next, request };
      });
      await this.launch(d, prepared.run.generation, true);
      return {
        ...this.view(this.files.worker(id), owner),
        ...(prepared.request ? { requestId: prepared.request.requestId, messageStatus: "queued" as const } : {}),
      };
    })();
    this.#launches.add(operation);
    try { return await operation; } finally {
      this.#launches.delete(operation);
      if (this.#starting.get(id) === reserved.pending) this.#starting.delete(id);
    }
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
      if (w.sequence > 0 && !values.some(c => c.generation === view.generation)) {
        values.push({
          cycleId: w.generation,
          generation: w.generation,
          startedAt: w.startedAt,
          finishedAt: w.startedAt,
          state: "interrupted",
          requestIds: [],
          error: view.error ?? "子进程在交付前退出。",
        });
      }
    }
    return values;
  }

  private snapshot(worker: AgentWorkerRecord, owner: AgentOwner, observed?: () => AgentOutput | undefined) {
    const view = this.view(worker, owner);
    const latestOutput = this.files.output(worker.agentId);
    const output = observed?.() ?? latestOutput;
    const cycles = this.cyclesFor(view, output);
    const latest = cycles.at(-1);
    return { current: latest ? { ...view, cycle: latest } : view, cycles, output };
  }

  status(id: string, owner: AgentOwner) {
    return this.snapshot(this.get(id, owner), owner).current;
  }

  observeOutput(id: string, owner: AgentOwner, requestId: string) {
    this.get(id, owner);
    return this.files.observeOutput(id, requestId);
  }

  outputStatus(id: string, owner: AgentOwner, requestId?: string, observed?: () => AgentOutput | undefined) {
    const worker = this.get(id, owner);
    // Check the inbox before the result: a finishing worker can remove its receipt between reads.
    const queued = this.files.messages(id, requestId).findLast(item => item.generation === worker.generation);
    const request = requestId ?? queued?.requestId;
    const { current, cycles, output } = this.snapshot(worker, owner, observed);
    const cycle = request
      ? cycles.find(item => item.requestIds.includes(request))
      : current.cycle;
    const stopped = isStopped(current);
    requireThat(!requestId || queued || cycle || stopped || current.state === "stopping",
      "该请求的结果已不可用。用 worker_result 读取最近一轮结果。");
    const terminal = request ? stopped && !cycle : stopped || (current.state === "idle" && !cycle);
    if (cycle) current.cycle = cycle;
    else {
      delete current.cycle;
      if (queued && current.state === "idle") current.activity = "等待领取";
    }
    // A caller waiting on its own queued message can be the only one able to answer an earlier turn.
    const blockedByPriorRequest = Boolean(requestId && queued && !cycle && current.pendingRequests?.length);
    if (requestId && cycle?.state !== "running") delete current.pendingRequests;
    return { current, cycle, terminal, blockedByPriorRequest, report: output?.cycleId === cycle?.cycleId ? output?.text : undefined };
  }

  async read(id: string, owner: AgentOwner, cycleId?: string, offset = 0, limit = 16000) {
    const w = this.get(id, owner);
    const view = this.view(w, owner);
    const latest = this.files.output(id);
    const output = cycleId && latest?.cycleId !== cycleId ? this.files.pagedReport(id, cycleId) : latest;
    const cycles = this.cyclesFor(view, output);
    const c = cycleId ? cycles.find(v => v.cycleId === cycleId) : cycles.at(-1);
    requireThat(!cycleId || c, "周期不存在。");
    const report = c && output?.cycleId === c.cycleId ? output.text : "";
    this.check();
    return {
      ...view,
      ...(c ? { cycle: c } : {}),
      cycles: cycles.map(v => ({ cycleId: v.cycleId, state: v.state })),
      ...reportPage(report, offset, limit),
    };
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
    this.#preserve = preserve;
    const errors: unknown[] = [];
    for (const id of aliveIds) { try { this.requestStop(id); } catch (error) { errors.push(error); } }
    if (!preserve) for (const pending of this.#starting.values()) pending.controller.abort();
    const deadline = Date.now() + 5000;
    while (aliveIds.some(id => this.alive(id)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    const released = await Promise.allSettled(aliveIds.filter(id => this.host.alive(id)).map(id => this.release(id)));
    for (const value of released) if (value.status === "rejected") errors.push(value.reason);
    await Promise.allSettled([...this.#launches]);
    if (!preserve && owner) {
      for (const w of ownedRecords) {
        if (!this.host.alive(w.agentId)) {
          try { this.files.removeWorker(w.agentId); } catch (error) { errors.push(error); }
        }
      }
    }
    if (errors.length) throw new AggregateError(errors, "停止或释放 worker 失败；请核对仍存活的执行资源。");
  }
}
