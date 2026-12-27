import { object } from "../../common/json.js";
import { isOneOf, requireThat } from "../../common/validation.js";
import { workersDisabledMessage } from "../../services/workspace/workspace-config.js";
import type { McpWorkerRuntime } from "./runtime.js";
import { mcpWorkerToolNames, type McpWorkerToolName } from "../../model/acp.js";

// The published workers module also exposes the runtime, transport and tool definitions.
export { defaultWorkerDirectory, nativePbotServer, workerToolTimeoutSeconds } from "./mount.js";
export { McpWorkerRuntime } from "./runtime.js";
export { buildMcpInstructions, mcpInstructions, mcpWorkerOnlyInstructions } from "./tool-contract.js";
export { handleMcpRequest, serveMcpStdio } from "./stdio.js";
export { buildPbotWorkerTools, pbotWorkerTools } from "./worker-tools.js";
export { buildSearchMcpTools } from "./search.js";
export { buildWorkspaceMcpTools } from "./shared-tools.js";

function workerCommandTool(name: string): McpWorkerToolName | undefined {
  const full = name.startsWith("worker_") ? name : `worker_${name}`;
  return isOneOf(full, mcpWorkerToolNames) ? full : undefined;
}

/** Parse Pi/dsh `/pbot worker ...` CLI arguments into a canonical MCP tool call. */
export function parseWorkerCommand(raw: string): { tool: McpWorkerToolName; args: Record<string, unknown> } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "overview") return { tool: "worker_discover", args: { target: "overview" } };
  if (trimmed === "status" || trimmed === "list" || trimmed === "workers") {
    return { tool: "worker_discover", args: { target: "workers" } };
  }
  if (trimmed.startsWith("status ") || trimmed.startsWith("workers ")) {
    const workerId = trimmed.slice(trimmed.indexOf(" ") + 1).trim();
    requireThat(workerId.length > 0, "请提供 workerId。");
    return { tool: "worker_discover", args: { target: "workers", workerId } };
  }
  if (trimmed === "backends") return { tool: "worker_discover", args: { target: "backends" } };
  if (trimmed === "models") return { tool: "worker_discover", args: { target: "models" } };
  if (trimmed.startsWith("models ")) {
    const backend = trimmed.slice(7).trim();
    requireThat(backend.length > 0, "请提供 backend 名称。");
    return { tool: "worker_discover", args: { target: "models", backend } };
  }
  if (trimmed.startsWith("close ")) {
    const rest = trimmed.slice(6).trim();
    if (!rest.startsWith("{")) {
      requireThat(rest.length > 0, "请提供要关闭的 workerId。");
      return { tool: "worker_close", args: { workerId: rest } };
    }
  }
  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    requireThat(object(parsed), 'worker 参数必须是 JSON 对象，例如：/pbot worker create {"backend":"codex"}');
    const resolved = typeof parsed.tool === "string" ? workerCommandTool(parsed.tool) : undefined;
    requireThat(resolved, `JSON 形式需包含有效 tool 字段（${mcpWorkerToolNames.join(", ")}），或使用 /pbot worker <工具名> <JSON>。`);
    const rest = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "tool"));
    return { tool: resolved, args: rest };
  }
  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const verb = match?.[1] ?? "";
  const rest = (match?.[2] ?? "").trim();
  const tool = workerCommandTool(verb);
  requireThat(tool, `未知 worker 命令：${verb}（支持：overview | status | backends | models | ${mcpWorkerToolNames.map(name => name.slice("worker_".length)).join(" | ")}）。`);
  if (!rest) return { tool, args: {} };
  const parsed: unknown = JSON.parse(rest);
  requireThat(object(parsed), `${tool} 的参数必须是 JSON 对象。`);
  return { tool, args: parsed };
}

export function runWorkerCommand(
  workspace: { readonly root: string; readonly workers: McpWorkerRuntime | undefined },
  argument: string,
  signal: AbortSignal,
) {
  requireThat(workspace.workers, workersDisabledMessage(workspace.root));
  const { tool, args } = parseWorkerCommand(argument);
  return workspace.workers.callTool(tool, args, signal, workspace.root);
}
