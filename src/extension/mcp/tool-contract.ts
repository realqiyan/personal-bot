import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { buildSearchMcpTools, searchSummary } from "./search.js";
import { buildWorkspaceMcpTools, sharedToolsSummary } from "./shared-tools.js";
import { pbotWorkerTools, workerSummary } from "./worker-tools.js";

const toolGroups = [
  { feature: "search", summary: searchSummary, tools: buildSearchMcpTools() },
  { feature: "mcp", summary: sharedToolsSummary, tools: buildWorkspaceMcpTools() },
  { feature: "workers", summary: workerSummary, tools: pbotWorkerTools },
] as const;
export type McpToolFeature = typeof toolGroups[number]["feature"];

// Codex displays only the first line of a deferred namespace (up to 250 characters).
export function buildMcpInstructions(features: Record<McpToolFeature, boolean>): string {
  return toolGroups.filter(group => features[group.feature]).map(group => group.summary).join("");
}

export const mcpWorkerOnlyInstructions = buildMcpInstructions({ workers: true, mcp: false, search: false });
export const mcpInstructions = buildMcpInstructions({ workers: true, mcp: true, search: true });

type ToolName = typeof toolGroups[number]["tools"][number]["name"];
const toolsByName = new Map<string, { name: ToolName; feature: McpToolFeature; fields: Set<string> }>();
for (const { feature, tools } of toolGroups) {
  for (const { name, inputSchema } of tools) {
    toolsByName.set(name, { name, feature, fields: new Set(Object.keys(inputSchema.properties)) });
  }
}

export function parseMcpToolCall(name: string, args: unknown) {
  const tool = toolsByName.get(name);
  requireThat(tool, `未知工具 ${name}。请从当前工具列表选择。`);
  requireThat(object(args), "工具参数必须是对象。");
  const unknown = Object.entries(args)
    .filter(([key, value]) => value !== undefined && !tool.fields.has(key))
    .map(([key]) => key);
  requireThat(unknown.length === 0, `未知参数：${unknown.join(", ")}（${name} 可用参数：${[...tool.fields].join(", ")}）。`);
  return { name: tool.name, feature: tool.feature, args };
}
