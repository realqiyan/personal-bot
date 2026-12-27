import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { requireThat } from "../../common/validation.js";
import { pluginMcpWorkspaceRoot } from "../../integrations/hosts/plugin-registry.js";
import type { WorkspaceConfiguration } from "../../model/workspace-config.js";
import { readWorkspaceConfig, requireWorkspaceWorkers, workspaceFeatures, workspaceUnavailableMessage } from "../../services/workspace/workspace-config.js";
import { WorkspaceMcpBridge } from "./bridge.js";
import { buildSearchMcpTools, callWorkspaceSearchTool, callWorkspaceThreadTool } from "./search.js";
import { buildWorkspaceMcpTools, callSharedTool } from "./shared-tools.js";
import { stringArgument } from "./tool-arguments.js";
import { buildMcpInstructions, parseMcpToolCall, type McpToolFeature } from "./tool-contract.js";
import { WorkerSessions } from "./worker-sessions.js";

export { inputClosed } from "./worker-sessions.js";

export class McpWorkerRuntime {
  readonly #workers: WorkerSessions;
  readonly #worker = Boolean(process.env.PBOT_SUBAGENT_RUN_ID);
  readonly #bridge = new WorkspaceMcpBridge(this.#worker);
  readonly #lifetime = new AbortController();
  readonly #workspaceRoot = this.#worker ? process.env.PBOT_WORKSPACE_ROOT : pluginMcpWorkspaceRoot();
  #closing: Promise<void> | undefined;

  constructor(
    directory?: string,
    sessionId = process.env.PBOT_MCP_SESSION_ID || ("mcp-" + randomUUID()),
    defaultBackend = process.env.PBOT_HOST || undefined,
  ) {
    requireThat(!this.#worker || this.#workspaceRoot, "ACP 助手需要绑定执行工作区。");
    const mountedDirectory = process.env.PBOT_MCP_SESSION_ID ? process.env.PBOT_MCP_AGENT_DIR : undefined;
    this.#workers = new WorkerSessions(directory ?? mountedDirectory, sessionId, defaultBackend?.trim() || undefined,
      this.#lifetime.signal, directory === undefined && Boolean(mountedDirectory));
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
      workers: features.workers && !this.#worker,
      mcp: features.mcp,
      search: features.search && !this.#worker,
    };
  }

  async serverInstructions(): Promise<string> {
    return buildMcpInstructions(await this.resolveToolContext());
  }

  async toolDefinitions(defaultWorkspace?: string) {
    const { commands, workers, mcp, search, workspaceBound } = await this.resolveToolContext(defaultWorkspace);
    return [
      ...this.#workers.toolDefinitions(commands, workspaceBound, workers, defaultWorkspace ?? this.#workspaceRoot ?? undefined),
      ...(mcp ? buildWorkspaceMcpTools(workspaceBound, this.#worker) : []),
      ...(search ? buildSearchMcpTools(workspaceBound) : []),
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
    const { name, feature, args: rawArgs } = parseMcpToolCall(toolName, input);
    if (this.#worker) {
      requireThat(feature === "mcp", "ACP 助手仅可调用共享 MCP 工具。");
      requireThat(rawArgs.workspace === undefined, "ACP 助手仅可使用执行工作区。");
    }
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
    if (bound && bound !== root) {
      const coordinator = await this.resolveWorkspace(bound);
      if (coordinator !== root) {
        const coordinatorConfig = await readWorkspaceConfig(coordinator);
        this.requireToolAccess(feature, coordinatorConfig, coordinator);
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
      case "shared_tool_call":
        return callSharedTool(this.#bridge, root, name, rawArgs, signal);
      case "workspace_search": {
        const searchSignal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
        return callWorkspaceSearchTool(root, rawArgs, searchSignal);
      }
      case "workspace_thread": {
        const searchSignal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
        return callWorkspaceThreadTool(root, rawArgs, searchSignal);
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
