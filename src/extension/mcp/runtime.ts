import { randomUUID } from "node:crypto";
import { isOneOf, requireThat } from "../../common/validation.js";
import { pluginMcpWorkspaceRoot } from "../../integrations/hosts/plugin-registry.js";
import type { WorkspaceConfiguration } from "../../model/workspace-config.js";
import { readWorkspaceConfig, requireWorkspaceWorkers, workspaceFeatures, workspaceUnavailableMessage } from "../../services/workspace/workspace-config.js";
import { WorkspaceMcpBridge } from "./bridge.js";
import { buildSearchMcpTools, callWorkspaceSearchTool, callWorkspaceThreadTool } from "./search.js";
import { buildWorkspaceMcpTools, callSharedTool } from "./shared-tools.js";
import { resolveWorkspace, stringArgument } from "./tool-arguments.js";
import { parseWorkerCall } from "./worker-input.js";
import { buildPbotWorkerTools, mcpWorkerToolNames } from "./worker-tools.js";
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
    host = process.env.PBOT_HOST ?? (process.env.CLAUDE_PROJECT_DIR ? "claude" : undefined),
  ) {
    requireThat(!this.#worker || this.#workspaceRoot, "ACP 助手需要绑定执行工作区。");
    const mountedDirectory = process.env.PBOT_MCP_SESSION_ID ? process.env.PBOT_MCP_AGENT_DIR : undefined;
    this.#workers = new WorkerSessions(directory ?? mountedDirectory, sessionId,
      this.#lifetime.signal, directory === undefined && Boolean(mountedDirectory), host);
  }

  identifyClient(name: string) {
    this.#workers.identifyClient(name);
  }

  get needsClientRoots(): boolean {
    return this.#workspaceRoot === null;
  }

  private async resolveToolContext(bound = this.#workspaceRoot) {
    let configuration: WorkspaceConfiguration | undefined;
    if (bound !== null) {
      try { configuration = await readWorkspaceConfig(await resolveWorkspace(bound)); }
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
      ...(workers ? buildPbotWorkerTools(commands, workspaceBound, defaultWorkspace ?? this.#workspaceRoot ?? undefined) : []),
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
    const coordinator = bound === undefined ? undefined : await resolveWorkspace(bound);
    const worker = isOneOf(name, mcpWorkerToolNames) ? parseWorkerCall(name, rawArgs, coordinator) : undefined;
    // A bound sender always looks up its own templates. Only an unbound connection selects its root by argument.
    const supplied = worker && "workspace" in worker ? worker.workspace : stringArgument(rawArgs, "workspace");
    const control = worker && "taskId" in worker && worker.taskId
      ? this.#workers.workspaceFor(worker.taskId, coordinator) : undefined;
    const root = control ?? (worker && coordinator ? coordinator : await resolveWorkspace(supplied ?? coordinator));
    const configuration = await readWorkspaceConfig(root);
    if (coordinator && coordinator !== root) {
      this.requireToolAccess(feature, await readWorkspaceConfig(coordinator), coordinator);
    }
    signal?.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    this.requireToolAccess(feature, configuration, root);

    if (worker) return this.#workers.call(worker, root, configuration, signal);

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

    throw new Error(`未知工具：${name}`);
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
