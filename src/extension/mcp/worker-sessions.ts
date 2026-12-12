import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../../common/json.js";
import { resourceRoot } from "../../common/paths.js";
import { isAcpBackend, isOneOf, requireThat } from "../../common/validation.js";
import { AcpWorkerHost } from "../../integrations/acp/agents.js";
import { canonicalAcpBackend, discoverAcpBackends, inspectAcpBackends, knownAcpBackends } from "../../integrations/acp/launch.js";
import {
  acpElicitationActions, isAcpElicitationValue, type AcpCommands, type AcpElicitationContent,
  type AcpModelSelection, type McpWorkerToolName,
} from "../../model/acp.js";
import { workerReportPageSize as reportPageSize } from "../../model/agent.js";
import type { AgentCycle, AgentOutput, AgentOwner, AgentView } from "../../model/agent.js";
import { AgentService, reportPage, workerControlRoots } from "../../services/agents/agent-service.js";
import { readWorkspaceConfig, requireWorkspaceWorkers } from "../../services/workspace/workspace-config.js";
import { discoverWorkerTemplates } from "../../services/workspace/worker-templates.js";
import { buildPbotWorkerTools, defaultWaitMs, discoverTargets, integerArgument, maxOffset, maxWaitMs, stringArgument } from "./tool-contract.js";

const readyTimeoutMs = 45_000;
export const inputClosed = new Error("MCP 输入已关闭。");
// Leave room for long-running worker calls on native MCP mounts that require a finite timeout.
export const workerToolTimeoutSeconds = 24 * 60 * 60;

export function defaultWorkerDirectory(workspaceRoot: string): string {
  if (process.env.PBOT_MCP_AGENT_DIR) return process.env.PBOT_MCP_AGENT_DIR;
  return join(workspaceRoot, ".pbot", "worker", "runtime");
}

function asContent(args: Record<string, unknown>, key: string): AcpElicitationContent | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  requireThat(object(value), `参数 ${key} 必须是 JSON 对象。`);
  for (const [field, entry] of Object.entries(value)) {
    requireThat(isAcpElicitationValue(entry), `参数 ${key}.${field} 必须是字符串、数字、布尔值或字符串数组。`);
  }
  return value as AcpElicitationContent;
}

function presentCycle(cycle: AgentCycle) {
  return {
    state: cycle.state,
    ...(cycle.error ? { error: cycle.error } : {}),
  };
}

function presentSelection(selection?: AcpModelSelection) {
  if (!selection) return undefined;
  const entries = Object.entries(selection).filter(([, value]) => value !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function presentWorker(value: AgentView & {
  report?: string;
  totalLength?: number;
  nextOffset?: number | null;
}, messageId?: string) {
  const relevant = messageId === undefined || value.cycle?.requestIds.includes(messageId);
  const selection = presentSelection(value.selection);
  const truncated = value.nextOffset !== undefined && value.nextOffset !== null;
  return {
    workerId: value.agentId,
    backend: value.backend,
    state: value.state,
    activity: value.activity,
    alive: value.alive,
    ...(selection ? { selection } : {}),
    ...(relevant && value.pendingRequests?.length ? { pendingRequests: value.pendingRequests } : {}),
    ...(relevant && value.cycle ? { cycle: presentCycle(value.cycle) } : {}),
    ...(value.report !== undefined ? { report: value.report } : {}),
    ...(truncated ? { cycleId: value.cycle?.cycleId, totalLength: value.totalLength, nextOffset: value.nextOffset } : {}),
    ...(value.error ? { error: value.error } : {}),
  };
}

/** Own the ACP sessions, control roots and pending output of one MCP coordinator. */
export class WorkerSessions {
  readonly #services = new Map<string, { service: AgentService; host: AcpWorkerHost; owner: AgentOwner }>();
  readonly #workerWorkspaces = new Map<string, string>();
  #inputEnded = false;

  constructor(
    private readonly directory: string | undefined,
    private readonly sessionId: string,
    private readonly defaultBackend: string | undefined,
    private readonly lifetime: AbortSignal,
    private readonly borrowed = false,
  ) {}

  /** Mount the stdio sibling with the same worker ownership as the native host command. */
  nativeServer(root: string) {
    const entry = join(resourceRoot, "../lib/extension/mcp.js");
    if (!existsSync(entry)) return undefined;
    requireThat(this.defaultBackend, "原生 MCP 挂载需要宿主名称。");
    return {
      command: process.execPath,
      args: [entry],
      env: {
        PBOT_HOST: this.defaultBackend,
        PBOT_WORKSPACE_ROOT: root,
        PBOT_MCP_AGENT_DIR: this.directory ?? defaultWorkerDirectory(root),
        PBOT_MCP_SESSION_ID: this.sessionId,
        PBOT_NATIVE_WORKSPACE_MCP: "1",
        PBOT_NATIVE_HISTORY: "1",
      },
    };
  }

  toolDefinitions(commands: AcpCommands | undefined, workspaceBound: boolean, enabled: boolean, root?: string) {
    if (!enabled) return [];
    const backend = this.defaultBackend ? canonicalAcpBackend(this.defaultBackend, commands) : undefined;
    return buildPbotWorkerTools(commands, backend, workspaceBound, root);
  }

  private resolveBackend(rawArgs: Record<string, unknown>, commands: AcpCommands | undefined, allowDefault: boolean): string {
    const raw = stringArgument(rawArgs, "backend") ?? (allowDefault ? this.defaultBackend : undefined);
    requireThat(raw, `缺少必填参数：backend（请指定目标程序：${knownAcpBackends(commands).join(", ")}）。`);
    const backend = canonicalAcpBackend(raw, commands);
    requireThat(isAcpBackend(backend), "无效的 backend 名称：" + raw);
    return backend;
  }

  workspaceFor(workerId: string, bound?: string): string | undefined {
    const known = this.#workerWorkspaces.get(workerId);
    if (known) return known;
    for (const [root, entry] of this.#services) {
      if (entry.service.has(workerId, entry.owner)) {
        this.#workerWorkspaces.set(workerId, root);
        return root;
      }
    }
    if (this.directory && bound) return workerControlRoots(this.directory, this.sessionId, workerId)[0];
    return undefined;
  }

  private workerService(root: string, commands: AcpCommands = {}) {
    let entry = this.#services.get(root);
    if (!entry) {
      const directory = this.directory ?? defaultWorkerDirectory(root);
      const host = new AcpWorkerHost(directory, commands);
      entry = {
        host,
        service: new AgentService(root, directory, host),
        owner: { sessionId: this.sessionId, leaf: null, branch: [] },
      };
      this.#services.set(root, entry);
    } else {
      entry.host.commands = commands;
    }
    return entry;
  }

  private async workerForInput(service: AgentService, owner: AgentOwner, workerId: string, signal?: AbortSignal) {
    const current = service.status(workerId, owner);
    if (current.workspace !== service.root) {
      // A plain execution directory can opt in or disable delegation after the worker starts.
      const config = await readWorkspaceConfig(current.workspace);
      if (config.present) requireWorkspaceWorkers(config, current.workspace);
    }
    signal?.throwIfAborted();
    this.lifetime.throwIfAborted();
    return current;
  }

  /** Stop an owned worker after the runtime validates its control workspace. */
  stop(root: string, workerId: string) {
    const { service, owner } = this.#services.get(root) ?? this.workerService(root);
    return presentWorker(service.stop(workerId, owner));
  }

  /** Wait until ACP handshake and model/thinking configuration finish so invalid options fail synchronously on create/resume. */
  private async waitReady(
    service: AgentService,
    owner: AgentOwner,
    workerId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      this.lifetime.throwIfAborted();
      const current = service.status(workerId, owner);
      if (current.state === "error" || current.state === "stopped") {
        throw new Error(current.error || "worker 启动失败。");
      }
      if (current.state === "idle" || current.state === "busy") return current;
      if (Date.now() >= deadline) return current;
      await delay(50);
    }
  }

  private async waitFor(
    service: AgentService,
    owner: AgentOwner,
    workerId: string,
    requestId: string | undefined,
    timeoutMs: number,
    offset = 0,
    signal?: AbortSignal,
    observed?: () => AgentOutput | undefined,
  ) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      this.lifetime.throwIfAborted();
      const { current, cycle, terminal, report = "" } = service.outputStatus(workerId, owner, requestId, observed);
      if (cycle && cycle.state !== "running") {
        return { settled: true, ...presentWorker({ ...current, cycle, ...reportPage(report, offset, reportPageSize) }) };
      }
      if (terminal) {
        if (offset > 0) await service.read(workerId, owner, undefined, offset, reportPageSize);
        return { settled: true, ...presentWorker(current) };
      }
      if (current.pendingRequests?.length) {
        return {
          settled: false,
          needsResponse: true,
          ...presentWorker(current),
        };
      }
      if (Date.now() >= deadline) {
        return { settled: false, timedOut: true, ...presentWorker(current) };
      }
      if (this.#inputEnded && !Number.isFinite(deadline)) throw inputClosed;
      await delay(100);
    }
  }

  private async discover(args: Record<string, unknown>, root: string, commands?: AcpCommands, signal?: AbortSignal) {
    if (args.target === "templates") {
      const extra = Object.keys(args).find(key => key !== "target" && key !== "workspace");
      requireThat(extra === undefined, `查询模板只接受 target 和 workspace，收到参数 ${extra}。`);
      return discoverWorkerTemplates(root);
    }

    const { host, service, owner } = this.workerService(root, commands);
    const target = stringArgument(args, "target") ?? "overview";
    requireThat(isOneOf(target, discoverTargets),
      `参数 target 无效：${target}（可用：${discoverTargets.join(", ")}）。`);
    const workerId = stringArgument(args, "workerId");
    const backend = stringArgument(args, "backend");
    const model = stringArgument(args, "model");
    if (target !== "workers") {
      requireThat(workerId === undefined, '参数 workerId 仅在 target="workers" 时可用。');
    }
    if (target !== "models") {
      requireThat(backend === undefined && model === undefined, '参数 backend / model 仅在 target="models" 时可用。');
    }
    if (target === "backends" || target === "models") {
      const cancel = signal ? AbortSignal.any([signal, this.lifetime]) : this.lifetime;
      if (target === "backends") return { target, backends: await discoverAcpBackends(commands, root, cancel) };
      const selected = this.resolveBackend(args, commands, true);
      return { target, ...(await host.inspectModels(selected, root, model ? { model } : {}, cancel)) };
    }
    const workers: AgentView[] = [];
    const roots = this.directory && args.workspace === undefined
      ? workerControlRoots(this.directory, this.sessionId, workerId) : [root];
    if (workerId && !roots.length) roots.push(root); // Preserve the normal missing or foreign ID error.
    for (const control of roots) {
      if (control !== root) {
        const config = await readWorkspaceConfig(control);
        if (workerId) requireWorkspaceWorkers(config, control);
        else if (!config.enabled || config.features?.workers === false) continue;
      }
      const selected = control === root ? service : this.workerService(control).service;
      const views = workerId ? [selected.status(workerId, owner)] : selected.list(owner);
      for (const view of views) this.#workerWorkspaces.set(view.agentId, control);
      workers.push(...views);
    }
    return {
      target,
      ...(target === "overview" ? { backends: inspectAcpBackends(commands, root) } : {}),
      workers: workers.map(worker => presentWorker(worker)),
    };
  }

  async call(
    name: Exclude<McpWorkerToolName, "worker_close">,
    rawArgs: Record<string, unknown>,
    context: { controlRoot: string; executionRoot: string; commands: AcpCommands | undefined },
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { controlRoot, executionRoot, commands } = context;
    if (name === "worker_discover") return this.discover(rawArgs, controlRoot, commands, signal);
    const { service, owner } = this.workerService(controlRoot, commands);
    switch (name) {
      case "worker_create": {
        const backend = this.resolveBackend(rawArgs, commands, false);
        const model = stringArgument(rawArgs, "model");
        const thinking = stringArgument(rawArgs, "thinking");
        const created = await service.start({
          backend,
          ...(model ? { model } : {}),
          ...(thinking ? { thinking } : {}),
        }, owner, executionRoot);
        this.#workerWorkspaces.set(created.agentId, controlRoot);
        const ready = await this.waitReady(service, owner, created.agentId, readyTimeoutMs, signal);
        return {
          ...presentWorker(ready),
          capabilities: { resume: ready.capabilities.resume },
        };
      }
      case "worker_send": {
        const workerId = stringArgument(rawArgs, "workerId", true);
        const message = stringArgument(rawArgs, "message", true);
        const waitMs = integerArgument(rawArgs, "waitMs", 0, maxWaitMs) ?? defaultWaitMs;
        const current = await this.workerForInput(service, owner, workerId, signal);
        requireThat(current.state !== "stopping", "worker 正在停止，请稍后重试。");
        const requestId = randomUUID();
        using observation = waitMs > 0 ? service.observeOutput(workerId, owner, requestId) : undefined;
        if (current.alive) {
          const sent = service.send(workerId, message, "followUp", owner, [], requestId);
          if (waitMs > 0) return await this.waitFor(service, owner, workerId, sent.requestId, waitMs, 0, signal, observation?.read);
          return presentWorker(sent, requestId);
        }
        const startedAt = Date.now();
        const resumed = await service.resume(workerId, message, owner, requestId);
        const ready = await this.waitReady(service, owner, workerId, waitMs > 0 ? Math.min(waitMs, readyTimeoutMs) : readyTimeoutMs, signal);
        if (waitMs > 0 && resumed.requestId) {
          const remaining = Math.max(0, waitMs - (Date.now() - startedAt));
          return await this.waitFor(service, owner, workerId, resumed.requestId, remaining, 0, signal, observation?.read);
        }
        const response = presentWorker(ready, requestId);
        return { ...response, ...(response.pendingRequests?.length ? { settled: false, needsResponse: true } : {}) };
      }
      case "worker_reply": {
        const workerId = stringArgument(rawArgs, "workerId", true);
        const action = stringArgument(rawArgs, "action", true);
        requireThat(isOneOf(action, acpElicitationActions),
          `参数 action 无效：${action}（可用：${acpElicitationActions.join(", ")}）。`);
        const requestId = stringArgument(rawArgs, "requestId");
        const optionId = stringArgument(rawArgs, "optionId");
        const content = asContent(rawArgs, "content");
        const waitMs = integerArgument(rawArgs, "waitMs", 0, maxWaitMs) ?? defaultWaitMs;
        const current = await this.workerForInput(service, owner, workerId, signal);
        requireThat(current.pendingRequests?.length, "当前没有待回复的请求。");
        const interactionId = requestId ?? (current.pendingRequests.length === 1 ? current.pendingRequests[0]!.requestId : undefined);
        const messageId = current.cycle?.requestIds[0];
        using observation = waitMs > 0 && messageId ? service.observeOutput(workerId, owner, messageId) : undefined;
        const updated = service.respond(workerId, {
          action,
          ...(interactionId ? { requestId: interactionId } : {}),
          ...(optionId ? { optionId } : {}),
          ...(content !== undefined ? { content } : {}),
        }, owner);
        if (waitMs > 0) return await this.waitFor(service, owner, workerId, messageId, waitMs, 0, signal, observation?.read);
        return presentWorker(updated, messageId);
      }
      case "worker_result": {
        const workerId = stringArgument(rawArgs, "workerId", true);
        const offset = integerArgument(rawArgs, "offset", 0, maxOffset) ?? 0;
        const waitMs = integerArgument(rawArgs, "waitMs", 0, maxWaitMs) ?? defaultWaitMs;
        const cycleId = stringArgument(rawArgs, "cycleId");
        if (cycleId) {
          const page = await service.read(workerId, owner, cycleId, offset, reportPageSize);
          requireThat(page.cycle && page.cycle.state !== "running", "需要已完成的报告。");
          delete page.pendingRequests;
          return { settled: true, ...presentWorker(page) };
        }
        return this.waitFor(service, owner, workerId, undefined, waitMs, offset, signal);
      }
    }
    throw new Error(`未知工具：${name satisfies never}`);
  }

  /** Drain one-shot stdio requests with a ready result or an explicit time limit. */
  endInput() {
    this.#inputEnded = true;
  }

  async close(preserve: boolean) {
    // A mounted stdio connection borrows its host's session, including across Pi reload.
    // The native owner can quit before issuing any worker calls in the restored runtime.
    if (this.directory && !preserve && !this.borrowed) {
      for (const root of workerControlRoots(this.directory, this.sessionId)) this.workerService(root);
    }
    const entries = [...this.#services.values()];
    this.#services.clear();
    this.#workerWorkspaces.clear();
    await Promise.allSettled(entries.map(({ service, owner }) => service.close(owner, preserve || this.borrowed)));
  }
}
