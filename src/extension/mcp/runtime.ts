import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { pluginMcpWorkspaceRoot } from "../../integrations/hosts/plugin-registry.js";
import type { WorkspaceConfiguration } from "../../model/workspace-config.js";
import { readWorkspaceConfig, requireWorkspaceWorkers, workspaceFeatures, workspaceUnavailableMessage } from "../../services/workspace/workspace-config.js";
import { WorkspaceMcpBridge } from "./bridge.js";
import { callHistoryTool } from "./history.js";
import { buildHistoryMcpTools, buildWorkspaceMcpTools, mcpToolFeature, parseMcpToolCall, stringArgument, type McpToolFeature } from "./tool-contract.js";
import { WorkerSessions } from "./worker-sessions.js";

export { defaultWorkerDirectory, inputClosed, workerToolTimeoutSeconds } from "./worker-sessions.js";

const workerCapabilityInstruction =
  "跨宿主任务可交给指定程序。用户或工作区点名成员时，按成员模板委派。常规任务优先自行处理或用宿主原生子代理。";

const workspaceMcpCapabilityInstruction = "使用工作区共享的 MCP 工具。";

const historyCapabilityInstruction = "查询本工作区各宿主归档的问答和摘要。";

export function buildMcpInstructions(options: { workers?: boolean; workspaceMcp: boolean; history: boolean }): string {
  const parts = options.workers === false ? [] : [workerCapabilityInstruction];
  if (options.workspaceMcp) parts.push(workspaceMcpCapabilityInstruction);
  if (options.history) parts.push(historyCapabilityInstruction);
  return parts.join("\n");
}

export const mcpWorkerOnlyInstructions = buildMcpInstructions({ workspaceMcp: false, history: false });

export const mcpInstructions = buildMcpInstructions({ workspaceMcp: true, history: true });

export class McpWorkerRuntime {
  readonly #workers: WorkerSessions;
  readonly #bridge = new WorkspaceMcpBridge();
  readonly #lifetime = new AbortController();
  readonly #workspaceRoot = pluginMcpWorkspaceRoot();
  readonly #nativeWorkspaceMcp: boolean;
  readonly #nativeHistory: boolean;
  #closing: Promise<void> | undefined;

  constructor(
    directory?: string,
    sessionId = process.env.PBOT_MCP_SESSION_ID || ("mcp-" + randomUUID()),
    defaultBackend = process.env.PBOT_HOST || undefined,
    nativeWorkspaceMcp = /^(1|true)$/i.test(process.env.PBOT_NATIVE_WORKSPACE_MCP ?? ""),
    nativeHistory = /^(1|true)$/i.test(process.env.PBOT_NATIVE_HISTORY ?? ""),
  ) {
    this.#workers = new WorkerSessions(directory, sessionId, defaultBackend?.trim() || undefined, this.#lifetime.signal);
    this.#nativeWorkspaceMcp = nativeWorkspaceMcp;
    this.#nativeHistory = nativeHistory;
  }

  nativeServer(root: string) {
    return this.#workers.nativeServer(root);
  }

  get nativeWorkspaceMcp(): boolean {
    return this.#nativeWorkspaceMcp;
  }

  get nativeHistory(): boolean {
    return this.#nativeHistory;
  }

  get needsClientRoots(): boolean {
    return this.#workspaceRoot === null;
  }

  private async resolveWorkspace(supplied?: string): Promise<string> {
    const target = supplied || process.cwd();
    requireThat(isAbsolute(target), "工作区需要绝对路径。");
    const root = await realpath(target);
    requireThat((await stat(root)).isDirectory(), "工作区路径不是目录。");
    return root;
  }

  private async resolveToolContext(bound = this.#workspaceRoot) {
    let configuration: WorkspaceConfiguration | undefined;
    if (bound !== null) {
      try { configuration = await readWorkspaceConfig(await this.resolveWorkspace(bound)); }
      catch { /* The default workspace may be unavailable during discovery. */ }
    }
    const workspaceBound = bound !== undefined;
    const features = workspaceFeatures(workspaceBound ? configuration ?? { enabled: false } : undefined);
    return {
      workspaceBound,
      commands: configuration?.enabled ? configuration.acp : undefined,
      workers: features.workers,
      workspaceMcp: features.mcp && !this.#nativeWorkspaceMcp,
      history: features.history && !this.#nativeHistory,
    };
  }

  async serverInstructions(): Promise<string> {
    return buildMcpInstructions(await this.resolveToolContext());
  }

  async toolDefinitions(defaultWorkspace?: string) {
    const { commands, workers, workspaceMcp, history, workspaceBound } = await this.resolveToolContext(defaultWorkspace);
    return [
      ...this.#workers.toolDefinitions(commands, workspaceBound, workers),
      ...(workspaceMcp ? buildWorkspaceMcpTools(workspaceBound) : []),
      ...(history ? buildHistoryMcpTools(workspaceBound) : []),
    ];
  }

  private requireToolAccess(feature: McpToolFeature, config: WorkspaceConfiguration, root: string) {
    if (feature === "workers") return requireWorkspaceWorkers(config, root);
    requireThat(config.enabled, workspaceUnavailableMessage(root, config));
    const features = workspaceFeatures(config);
    switch (feature) {
      case "mcp":
        requireThat(features.mcp, `工作区 ${root} 已停用共享 MCP 工具。`);
        return;
      case "history":
        requireThat(features.history, `工作区 ${root} 已停用历史查询。`);
        return;
    }
  }

  async callTool(toolName: string, input: unknown, signal?: AbortSignal, defaultWorkspace?: string): Promise<unknown> {
    const { name, args: rawArgs } = parseMcpToolCall(toolName, input);
    const feature = mcpToolFeature(name);
    this.#lifetime.signal.throwIfAborted();
    const bound = defaultWorkspace ?? this.#workspaceRoot;
    if (name === "worker_close") {
      const workerId = stringArgument(rawArgs, "workerId", true);
      const known = this.#workers.workspaceFor(workerId);
      requireThat(known || bound !== null, "宿主尚未提供可绑定的工作区。");
      const root = known ?? await this.resolveWorkspace(bound ?? undefined);
      signal?.throwIfAborted();
      this.#lifetime.signal.throwIfAborted();
      return this.#workers.stop(root, workerId);
    }
    requireThat(bound !== null, "宿主尚未提供可绑定的工作区。");
    const isWorkerScoped = name === "worker_request" || name === "worker_response" || name === "worker_output";
    const isTemplateQuery = name === "worker_discover" && rawArgs.target === "templates";
    const workspace = isWorkerScoped
      ? (this.#workers.workspaceFor(stringArgument(rawArgs, "workerId", true)) ?? await this.resolveWorkspace(bound))
      : await this.resolveWorkspace(stringArgument(rawArgs, "workspace", isTemplateQuery && rawArgs.workspace !== undefined) ?? bound);
    let root = workspace;
    let configuration = await readWorkspaceConfig(workspace);
    if (name === "worker_create" && !configuration.present && rawArgs.workspace !== undefined) {
      root = await this.resolveWorkspace(bound);
      configuration = await readWorkspaceConfig(root);
    }
    if (bound && bound !== root) {
      const coordinator = await this.resolveWorkspace(bound);
      if (coordinator !== root) {
        this.requireToolAccess(feature, await readWorkspaceConfig(coordinator), coordinator);
      }
    }
    signal?.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    this.requireToolAccess(feature, configuration, root);

    switch (name) {
      case "workspace_mcp_discover":
      case "workspace_mcp_call": {
        requireThat(!this.#nativeWorkspaceMcp, `请在工作区 ${root} 直接使用宿主提供的共享 MCP 工具。`);
        if (name === "workspace_mcp_discover") return this.#bridge.discover(root, stringArgument(rawArgs, "server"), signal);
        const server = stringArgument(rawArgs, "server", true);
        const tool = stringArgument(rawArgs, "tool", true);
        const toolArgs = rawArgs.arguments === undefined ? {} : rawArgs.arguments;
        requireThat(object(toolArgs), "参数 arguments 必须是 JSON 对象。");
        return this.#bridge.call(root, server, tool, toolArgs, signal);
      }
      case "history_search":
      case "history_read":
        requireThat(!this.#nativeHistory, `请在工作区 ${root} 使用宿主提供的 pbot_history 查询历史。`);
        return callHistoryTool(name, root, rawArgs);
    }

    return this.#workers.call(name, rawArgs, { controlRoot: root, executionRoot: workspace, commands: configuration.acp }, signal);
  }

  endInput() {
    this.#workers.endInput();
  }

  close(preserve = false): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#lifetime.abort(new Error("Personal Bot MCP 服务已关闭。"));
    this.#closing = Promise.allSettled([this.#bridge.close(), this.#workers.close(preserve)]).then(() => {});
    return this.#closing;
  }
}
