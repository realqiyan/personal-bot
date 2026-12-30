import { setTimeout as delay } from "node:timers/promises";
import { isAcpBackend, requireThat } from "../../common/validation.js";
import { getAcpHarness } from "../../integrations/acp/registry.js";
import { AcpWorkerHost } from "../../integrations/acp/agents.js";
import { canonicalAcpBackend, discoverAcpBackends, inspectAcpBackends } from "../../integrations/acp/launch.js";
import type { AcpCommands, WorkerOptionSources, WorkerOptions } from "../../model/acp.js";
import { defaultWorkerBackend, type WorkspaceConfiguration } from "../../model/workspace-config.js";
import type { AgentOwner, AgentView } from "../../model/agent.js";
import { AgentService, workerControlRoots } from "../../services/agents/agent-service.js";
import { readWorkspaceConfig, requireWorkspaceWorkers } from "../../services/workspace/workspace-config.js";
import { discoverWorkerTemplates } from "../../services/workspace/worker-templates.js";
import { defaultWorkerDirectory } from "./mount.js";
import { resolveWorkspace } from "./tool-arguments.js";
import type { WorkerCall } from "./worker-input.js";

export const inputClosed = new Error("MCP 输入已关闭。");

function backendName(raw: string, commands: AcpCommands, host: string | undefined) {
  const name = raw === defaultWorkerBackend ? host : raw;
  requireThat(name, "无法识别 @host。请用 worker_list 查询可用后端并显式指定 backend。");
  const backend = canonicalAcpBackend(name, commands);
  requireThat(isAcpBackend(backend), "无效的 backend 名称：" + raw);
  return backend;
}

type List = Extract<WorkerCall, { name: "worker_list" }>;
type Send = Extract<WorkerCall, { name: "worker_send" }>;

function receipt(taskId: string, turn: number | undefined) {
  requireThat(turn, "任务没有入队回执。");
  return { taskId, turn };
}

async function templateFor(root: string, id: string | undefined) {
  if (!id) return;
  const catalog = await discoverWorkerTemplates(root);
  if (catalog.templateError) throw new Error(catalog.templateError);
  const template = catalog.templates.find(item => item.templateId === id);
  requireThat(template, catalog.errors?.find(item => item.templateId === id)?.message ??
    `找不到助手模板 ${id}。用 worker_list 查询 templates。`);
  return template;
}

/** A plain directory borrows the caller's launch settings. An explicit workspace controls its own access. */
async function executionContext(root: string, config: WorkspaceConfiguration, path?: string) {
  const workspace = path ? await resolveWorkspace(path) : root;
  if (workspace !== root) {
    const local = await readWorkspaceConfig(workspace);
    if (local.present) {
      requireWorkspaceWorkers(local, workspace);
      return { workspace, control: workspace, config: local };
    }
  }
  return { workspace, control: root, config };
}

function taskOptions(template: WorkerOptions | undefined, config: WorkspaceConfiguration) {
  const defaults = config.workers;
  const options: WorkerOptions = {};
  const sources: WorkerOptionSources = {};
  function pick<K extends keyof WorkerOptions>(key: K, fallback: WorkerOptions[K]) {
    const value = template?.[key] ?? fallback;
    if (value === undefined) return;
    options[key] = value;
    sources[key] = template?.[key] !== undefined ? "template" : "workspace";
  }
  pick("model", defaults?.defaultModel);
  pick("thinking", defaults?.defaultThinking);
  pick("contextWindow", defaults?.defaultContextWindow);
  return { ...options, ...(Object.keys(sources).length ? { optionSources: sources } : {}) };
}

/** One coordinator owns all its workers, including those executing in other workspaces. */
export class WorkerSessions {
  readonly #services = new Map<string, { service: AgentService; host: AcpWorkerHost }>();
  readonly #taskWorkspaces = new Map<string, string>();
  readonly #owner: AgentOwner;
  #inputEnded = false;

  constructor(
    private readonly directory: string | undefined,
    sessionId: string,
    private readonly lifetime: AbortSignal,
    private readonly borrowed = false,
    private callerHost?: string,
  ) {
    this.#owner = { sessionId, leaf: null, branch: [] };
  }

  /** Trust the mount first. A standalone MCP client can identify a registered harness by name. */
  identifyClient(name: string) {
    if (this.callerHost) return;
    const backend = canonicalAcpBackend(name);
    if (getAcpHarness(backend)) this.callerHost = backend;
  }

  workspaceFor(taskId: string, bound?: string): string | undefined {
    const known = this.#taskWorkspaces.get(taskId);
    if (known) return known;
    for (const [root, { service }] of this.#services) {
      if (service.has(taskId, this.#owner)) {
        this.#taskWorkspaces.set(taskId, root);
        return root;
      }
    }
    if (this.directory && bound) return workerControlRoots(this.directory, this.#owner.sessionId, taskId)[0];
    return undefined;
  }

  private workerService(root: string, commands?: AcpCommands) {
    let entry = this.#services.get(root);
    if (!entry) {
      const directory = this.directory ?? defaultWorkerDirectory(root);
      const host = new AcpWorkerHost(directory, commands);
      entry = { host, service: new AgentService(root, directory, host) };
      this.#services.set(root, entry);
    } else if (commands) {
      entry.host.commands = commands;
    }
    return entry;
  }

  private describe(service: AgentService, view: AgentView & { activeTurn?: number; queuedTurns?: number[] }) {
    const taskId = view.agentId;
    const turn = view.sequence;
    return {
      taskId, ...(turn ? { turn } : {}), ...service.turnSummary(taskId, this.#owner, turn),
      ...(view.templateId ? { templateId: view.templateId } : {}),
      backend: view.backend, workspace: view.workspace,
      ...(view.activeTurn ? { activeTurn: view.activeTurn } : {}),
      ...(view.queuedTurns?.length ? { queuedTurns: view.queuedTurns } : {}),
    };
  }

  private async list(call: List, root: string, config: WorkspaceConfiguration, signal: AbortSignal) {
    const { kind } = call;
    const target = await executionContext(root, config, call.workspace);
    const commands = target.config.acp ?? {};
    signal.throwIfAborted();
    if (kind === "models") {
      const { host } = this.workerService(target.control, commands);
      const options = call.model ? { model: call.model } : {};
      return { kind, ...await host.inspectModels(backendName(call.backend, commands, this.callerHost), target.workspace, target.control, options, signal) };
    }
    if (kind === "templates" || kind === "backends") {
      if (kind === "backends") return { kind, backends: await discoverAcpBackends(commands, target.control, signal) };
      const catalog = await discoverWorkerTemplates(root);
      if (catalog.templateError) throw new Error(catalog.templateError);
      return { kind, ...catalog };
    }
    if (call.taskId !== undefined) {
      const { service } = this.workerService(root);
      const view = service.inspect(call.taskId, this.#owner);
      requireThat(!call.workspace || view.workspace === target.workspace, "该任务不在指定的 workspace。");
      return { kind, tasks: [this.describe(service, view)] };
    }
    const { workspace, activeOnly, limit, offset } = call;
    const roots = this.directory ? workerControlRoots(this.directory, this.#owner.sessionId)
      : new Set([root, target.control, ...this.#services.keys()]);
    const tasks: { service: AgentService; view: AgentView }[] = [];
    for (const control of roots) {
      if (control !== root) {
        const local = await readWorkspaceConfig(control);
        if (!local.enabled || local.features?.workers === false) continue;
      }
      signal.throwIfAborted();
      const { service } = this.workerService(control);
      for (const view of service.list(this.#owner)) {
        if (workspace && view.workspace !== target.workspace) continue;
        if (activeOnly && !view.alive) continue;
        this.#taskWorkspaces.set(view.agentId, control);
        tasks.push({ service, view });
      }
    }
    tasks.sort((a, b) => b.view.startedAt - a.view.startedAt || a.view.agentId.localeCompare(b.view.agentId));
    const page = [];
    let count = 0;
    for (const { service, view } of activeOnly ? tasks : tasks.slice(offset, offset + limit + 1)) {
      const item = this.describe(service, view);
      if (activeOnly) {
        if (!["queued", "running", "needs_reply", "blocked"].includes(item.status)) continue;
        if (count++ < offset) continue;
      }
      page.push(item);
      if (page.length > limit) break;
    }
    return {
      kind,
      ...(kind === "overview" ? {
        ...await discoverWorkerTemplates(root),
        backends: inspectAcpBackends(commands, target.control).filter(item => item.available)
          .map(({ backend, permission, cli }) => ({ backend, permission, ...(cli ? { cli } : {}) })),
      } : {}),
      tasks: page.slice(0, limit),
      ...(page.length > limit ? { next: {
        kind: "tasks", ...(workspace ? { workspace: target.workspace } : {}), ...(activeOnly ? { activeOnly } : {}), limit, offset: offset + limit,
      } } : {}),
    };
  }

  private async start(call: Send, root: string, config: WorkspaceConfiguration, signal: AbortSignal) {
    const template = await templateFor(root, call.templateId);
    const target = await executionContext(root, config, call.workspace ?? template?.workspace);
    const commands = target.config.acp ?? {};
    const raw = call.backend ?? template?.backend ?? target.config.workers?.defaultBackend ?? defaultWorkerBackend;
    const backend = backendName(raw, commands, this.callerHost);
    signal.throwIfAborted();
    const { service } = this.workerService(target.control, commands);
    const created = await service.start({
      backend, message: call.message,
      ...(template ? { templateId: template.templateId } : {}),
      ...taskOptions(template, target.config),
    }, this.#owner, target.workspace);
    this.#taskWorkspaces.set(created.agentId, target.control);
    return receipt(created.agentId, created.turn);
  }

  private async result(call: Extract<WorkerCall, { name: "worker_result" }>, service: AgentService, signal: AbortSignal) {
    const { taskId, offset, waitMs } = call;
    const { turn, requestId } = service.turn(taskId, this.#owner, call.turn);
    const ref = { taskId, turn };
    const deadline = Date.now() + waitMs;
    for (;;) {
      signal.throwIfAborted();
      const task = service.task(taskId, this.#owner, requestId, offset);
      if ("report" in task) {
        const { nextOffset, totalLength, ...result } = task;
        return {
          ...ref, ...result,
          ...(nextOffset !== null ? { totalLength, next: { ...ref, offset: nextOffset } } : {}),
        };
      }
      if ("pendingRequests" in task) {
        return {
          ...ref, status: task.status, ...(task.selection ? { selection: task.selection } : {}),
          pendingRequests: task.pendingRequests.map(request => ({ taskId, turn: task.waiting, ...request })),
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...ref, ...task };
      if (this.#inputEnded && !Number.isFinite(deadline)) throw inputClosed;
      await delay(Math.min(100, remaining));
    }
  }

  async call(call: WorkerCall, root: string, config: WorkspaceConfiguration, signal?: AbortSignal) {
    const cancel = signal ? AbortSignal.any([signal, this.lifetime]) : this.lifetime;
    if (call.name === "worker_list") return this.list(call, root, config, cancel);
    const { taskId } = call;
    if (call.name === "worker_send" && !taskId) return this.start(call, root, config, cancel);
    requireThat(taskId, "缺少 taskId。");
    const { service } = this.workerService(root, config.acp ?? {});
    if (call.name === "worker_cancel") return { taskId, cancelRequested: service.cancel(taskId, this.#owner) };
    if (call.name === "worker_result") return this.result(call, service, cancel);

    const current = service.status(taskId, this.#owner);
    if (current.workspace !== root) {
      const local = await readWorkspaceConfig(current.workspace);
      if (local.present) requireWorkspaceWorkers(local, current.workspace);
    }
    cancel.throwIfAborted();
    if (call.name === "worker_reply") {
      service.respond(taskId, this.#owner, call.turn, call.reply);
      return receipt(taskId, call.turn);
    }
    const sent = await service.activate(taskId, this.#owner, { message: call.message }, cancel);
    return receipt(taskId, sent.turn);
  }

  endInput() {
    this.#inputEnded = true;
  }

  async close(preserve: boolean) {
    if (this.directory && !preserve && !this.borrowed) {
      for (const root of workerControlRoots(this.directory, this.#owner.sessionId)) this.workerService(root);
    }
    const entries = [...this.#services.values()];
    this.#services.clear();
    this.#taskWorkspaces.clear();
    await Promise.allSettled(entries.map(({ service }) => service.close(this.#owner, preserve || this.borrowed)));
  }
}
