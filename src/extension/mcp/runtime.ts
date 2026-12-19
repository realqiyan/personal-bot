import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { pluginMcpWorkspaceRoot } from "../../integrations/hosts/plugin-registry.js";
import type { WorkspaceConfiguration } from "../../model/workspace-config.js";
import { readWorkspaceConfig, requireWorkspaceWorkers, workspaceFeatures, workspaceUnavailableMessage } from "../../services/workspace/workspace-config.js";
import { WorkspaceMcpBridge } from "./bridge.js";
import { callWorkspaceSearchTool, callWorkspaceThreadTool } from "./search.js";
import { buildSearchMcpTools, buildWorkspaceMcpTools, mcpToolFeature, parseMcpToolCall, stringArgument, type McpToolFeature } from "./tool-contract.js";
import { WorkerSessions } from "./worker-sessions.js";

export { defaultWorkerDirectory, inputClosed, workerToolTimeoutSeconds } from "./worker-sessions.js";

const workerCapabilityInstruction =
  "跨宿主任务可交给指定程序。用户或工作区点名成员时，按成员模板委派。常规任务优先自行处理或用宿主原生子代理。";

const workspaceMcpCapabilityInstruction = "使用工作区共享的 MCP 工具。";

const searchDocsOnlyCapabilityInstruction = "查找工作区资料时，使用 workspace_search。";
const searchCapabilityInstruction = "查找工作区资料或往期跨宿主对话时，使用 workspace_search；需要沿真实分支核验对话后续演进时，使用 workspace_thread。";

export function buildMcpInstructions(options: { workers?: boolean; workspaceMcp: boolean; search: boolean; messages?: boolean }): string {
  const parts = options.workers === false ? [] : [workerCapabilityInstruction];
  if (options.workspaceMcp) parts.push(workspaceMcpCapabilityInstruction);
  if (options.search) parts.push(options.messages === false ? searchDocsOnlyCapabilityInstruction : searchCapabilityInstruction);
  return parts.join("\n");
}

export const mcpWorkerOnlyInstructions = buildMcpInstructions({ workspaceMcp: false, search: false });

export const mcpInstructions = buildMcpInstructions({ workspaceMcp: true, search: true });

export class McpWorkerRuntime {
  readonly #workers: WorkerSessions;
  readonly #bridge = new WorkspaceMcpBridge();
  readonly #lifetime = new AbortController();
  readonly #workspaceRoot = pluginMcpWorkspaceRoot();
  readonly #nativeWorkspaceMcp: boolean;
  readonly #nativeSearch: boolean;
  #closing: Promise<void> | undefined;

  constructor(
    directory?: string,
    sessionId = process.env.PBOT_MCP_SESSION_ID || ("mcp-" + randomUUID()),
    defaultBackend = process.env.PBOT_HOST || undefined,
    nativeWorkspaceMcp = /^(1|true)$/i.test(process.env.PBOT_NATIVE_WORKSPACE_MCP ?? ""),
    nativeSearch = /^(1|true)$/i.test(process.env.PBOT_NATIVE_SEARCH ?? process.env.PBOT_NATIVE_HISTORY ?? ""),
  ) {
    const mountedDirectory = nativeWorkspaceMcp || nativeSearch ? process.env.PBOT_MCP_AGENT_DIR : undefined;
    this.#workers = new WorkerSessions(directory ?? mountedDirectory, sessionId, defaultBackend?.trim() || undefined,
      this.#lifetime.signal, directory === undefined && Boolean(mountedDirectory && process.env.PBOT_MCP_SESSION_ID));
    this.#nativeWorkspaceMcp = nativeWorkspaceMcp;
    this.#nativeSearch = nativeSearch;
  }

  nativeServer(root: string) {
    return this.#workers.nativeServer(root);
  }

  get nativeWorkspaceMcp(): boolean {
    return this.#nativeWorkspaceMcp;
  }

  get nativeSearch(): boolean {
    return this.#nativeSearch;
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
      search: features.search && !this.#nativeSearch,
      messages: features.messages,
    };
  }

  async serverInstructions(): Promise<string> {
    return buildMcpInstructions(await this.resolveToolContext());
  }

  async toolDefinitions(defaultWorkspace?: string) {
    const { commands, workers, workspaceMcp, search, messages, workspaceBound } = await this.resolveToolContext(defaultWorkspace);
    return [
      ...this.#workers.toolDefinitions(commands, workspaceBound, workers, defaultWorkspace ?? this.#workspaceRoot ?? undefined),
      ...(workspaceMcp ? buildWorkspaceMcpTools(workspaceBound) : []),
      ...(search ? buildSearchMcpTools(workspaceBound, messages) : []),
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
      case "search":
        requireThat(features.search, `工作区 ${root} 已停用工作区搜索。`);
        return;
    }
  }

  async callTool(toolName: string, input: unknown, signal?: AbortSignal, defaultWorkspace?: string): Promise<unknown> {
    const { name, args: rawArgs } = parseMcpToolCall(toolName, input);
    const feature = mcpToolFeature(name);
    this.#lifetime.signal.throwIfAborted();
    const bound = defaultWorkspace ?? this.#workspaceRoot;
    requireThat(bound !== null, "宿主尚未提供可绑定的工作区。");
    const isWorkerScoped = name === "worker_close" || name === "worker_send" || name === "worker_reply" || name === "worker_result";
    const isTemplateQuery = name === "worker_discover" && rawArgs.target === "templates";
    const workspace = isWorkerScoped
      ? (this.#workers.workspaceFor(stringArgument(rawArgs, "workerId", true), bound) ?? await this.resolveWorkspace(bound))
      : await this.resolveWorkspace(stringArgument(rawArgs, "workspace", isTemplateQuery && rawArgs.workspace !== undefined) ?? bound);
    let root = workspace;
    let configuration = await readWorkspaceConfig(workspace);
    if (name === "worker_create" && !configuration.present && rawArgs.workspace !== undefined) {
      root = await this.resolveWorkspace(bound);
      configuration = await readWorkspaceConfig(root);
    }
    let includeMessages = workspaceFeatures(configuration).messages;
    if (bound && bound !== root) {
      const coordinator = await this.resolveWorkspace(bound);
      if (coordinator !== root) {
        const coordinatorConfig = await readWorkspaceConfig(coordinator);
        this.requireToolAccess(feature, coordinatorConfig, coordinator);
        includeMessages &&= workspaceFeatures(coordinatorConfig).messages;
      }
    }
    signal?.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    this.requireToolAccess(feature, configuration, root);

    if (name === "worker_close") {
      return this.#workers.stop(root, stringArgument(rawArgs, "workerId", true));
    }

    switch (name) {
      case "shared_tool_discover":
      case "shared_tool_call": {
        requireThat(!this.#nativeWorkspaceMcp, `请在工作区 ${root} 直接使用宿主提供的共享 MCP 工具。`);
        if (name === "shared_tool_discover") return this.#bridge.discover(root, stringArgument(rawArgs, "server"), signal);
        const server = stringArgument(rawArgs, "server", true);
        const tool = stringArgument(rawArgs, "tool", true);
        const toolArgs = rawArgs.arguments === undefined ? {} : rawArgs.arguments;
        requireThat(object(toolArgs), "参数 arguments 必须是 JSON 对象。");
        return this.#bridge.call(root, server, tool, toolArgs, signal);
      }
      case "workspace_search": {
        requireThat(!this.#nativeSearch, `请在工作区 ${root} 使用宿主提供的 workspace_search 搜索。`);
        const searchSignal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
        return callWorkspaceSearchTool(root, rawArgs, includeMessages, searchSignal);
      }
      case "workspace_thread": {
        requireThat(!this.#nativeSearch, `请在工作区 ${root} 使用宿主提供的 workspace_thread 回读对话。`);
        const searchSignal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
        return callWorkspaceThreadTool(root, rawArgs, includeMessages, searchSignal);
      }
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
