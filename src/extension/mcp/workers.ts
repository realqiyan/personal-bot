import { object } from "../../common/json.js";
import { isOneOf, requireThat } from "../../common/validation.js";
import { workersDisabledMessage } from "../../services/workspace/workspace-config.js";
import type { McpWorkerRuntime } from "./runtime.js";
import { mcpWorkerToolNames, type McpWorkerToolName } from "./worker-tools.js";

// The published workers module also exposes the runtime, transport and tool definitions.
export { defaultWorkerDirectory, nativePbotServer, workerToolTimeoutSeconds } from "./mount.js";
export { McpWorkerRuntime } from "./runtime.js";
export { buildMcpInstructions, mcpInstructions, mcpWorkerOnlyInstructions } from "./tool-contract.js";
export { handleMcpRequest, serveMcpStdio } from "./stdio.js";
export { buildPbotWorkerTools, pbotWorkerTools, mcpWorkerToolNames } from "./worker-tools.js";
export { buildSearchMcpTools } from "./search.js";
export { buildWorkspaceMcpTools } from "./shared-tools.js";

function workerCommandTool(name: string): McpWorkerToolName | undefined {
  const full = name.startsWith("worker_") ? name : `worker_${name}`;
  return isOneOf(full, mcpWorkerToolNames) ? full : undefined;
}

export const workerUsage = "worker [templates|backends|models <backend>|status [taskId]|result <taskId> [turn]|cancel <taskId>|<" +
  mcpWorkerToolNames.map(name => name.slice("worker_".length)).join("|") + "> <JSON>]";

/** Parse Pi/dsh `/pbot worker ...` CLI arguments into a canonical MCP tool call. */
export function parseWorkerCommand(raw: string): { tool: McpWorkerToolName; args: Record<string, unknown> } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "overview" || trimmed === "templates" || trimmed === "backends") {
    return { tool: "worker_list", args: { kind: trimmed || "overview" } };
  }
  if (trimmed === "status") return { tool: "worker_list", args: { kind: "tasks" } };
  if (trimmed.startsWith("status ")) return { tool: "worker_list", args: { taskId: trimmed.slice(7).trim() } };
  if (trimmed.startsWith("models ")) return { tool: "worker_list", args: { kind: "models", backend: trimmed.slice(7).trim() } };
  const short = /^(result|cancel)\s+([^\s{]+)(?:\s+(\d+))?$/.exec(trimmed);
  if (short) {
    const [, verb, taskId, turn] = short;
    requireThat(verb === "result" || !turn, "cancel 作用于任务的全部未结束轮次。");
    return { tool: verb === "result" ? "worker_result" : "worker_cancel", args: { taskId, ...(turn ? { turn: Number(turn) } : {}) } };
  }
  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    requireThat(object(parsed), 'worker 参数必须是 JSON 对象，例如：/pbot worker send {"backend":"codex","message":"复核改动"}');
    const resolved = typeof parsed.tool === "string" ? workerCommandTool(parsed.tool) : undefined;
    requireThat(resolved, `JSON 形式需包含有效 tool 字段（${mcpWorkerToolNames.join(", ")}），或使用 /pbot worker <工具名> <JSON>。`);
    const rest = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "tool"));
    return { tool: resolved, args: rest };
  }
  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const verb = match?.[1] ?? "";
  const rest = (match?.[2] ?? "").trim();
  const tool = workerCommandTool(verb);
  requireThat(tool, `未知 worker 命令：${verb}。用法：/pbot ${workerUsage}`);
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
