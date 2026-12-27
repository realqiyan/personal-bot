import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import type { WorkspaceMcpToolName } from "../../model/workspace-mcp.js";
import type { WorkspaceMcpBridge } from "./bridge.js";
import { discoveryLimits } from "./catalog.js";
import { integerArgument, stringArgument, workspaceProperty } from "./tool-arguments.js";

export const sharedToolsSummary = "Tools 用 shared_tool_discover 查共享 MCP 工具，shared_tool_call 调用。";

export function buildWorkspaceMcpTools(workspaceBound = false, worker = false) {
  const scope = worker ? {} : { workspace: workspaceProperty(workspaceBound) };
  return [
    {
      name: "shared_tool_discover" as const,
      description: "需要外部数据或专业工具时，查工作区共享 MCP。省略 server 列服务，指定 server 按名称和简介找工具，再加 tool 读取单个工具的完整参数定义。",
      annotations: {
        title: "Discover Shared Tools",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: [],
        properties: {
          server: {
            type: "string",
            description: "共享 MCP 服务名。",
          },
          query: { type: "string", minLength: 1, description: "在名称或简介中查关键词，忽略大小写。" },
          tool: { type: "string", minLength: 1, description: "精确工具名，须同时给 server，不能与筛选或分页参数混用。" },
          offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "续页传 nextOffset，保留原查询条件。" },
          limit: {
            type: "integer", minimum: 1, maximum: discoveryLimits.max,
            description: `每页条数，默认 ${discoveryLimits.page}。`,
          },
          ...scope,
        },
      },
    },
    {
      name: "shared_tool_call" as const,
      description: "调用工作区共享 MCP 工具。已知服务、工具和参数可直接调用，参数不明时用 shared_tool_discover 指定 server 和 tool 查看定义。操作可能修改外部数据。",
      annotations: {
        title: "Call Shared Tool",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["server", "tool"],
        properties: {
          server: {
            type: "string",
            description: "共享服务名。",
          },
          tool: {
            type: "string",
            description: "服务内的工具名。",
          },
          arguments: {
            type: "object",
            additionalProperties: true,
            description: "工具参数对象，默认 {}。",
          },
          ...scope,
        },
      },
    },
  ];
}

export function callSharedTool(
  bridge: WorkspaceMcpBridge, root: string, name: WorkspaceMcpToolName, args: Record<string, unknown>, signal?: AbortSignal,
) {
  if (name === "shared_tool_call") {
    const server = stringArgument(args, "server", true);
    const tool = stringArgument(args, "tool", true);
    const input = args.arguments === undefined ? {} : args.arguments;
    requireThat(object(input), "参数 arguments 必须是 JSON 对象。");
    return bridge.call(root, server, tool, input, signal);
  }
  const server = stringArgument(args, "server");
  const tool = stringArgument(args, "tool");
  const query = stringArgument(args, "query")?.trim();
  const offset = integerArgument(args, "offset", 0, Number.MAX_SAFE_INTEGER);
  const limit = integerArgument(args, "limit", 1, discoveryLimits.max);
  requireThat(query !== "", "query 需要非空关键词。");
  requireThat(!tool || server, "查询单个工具需要指定 server。");
  requireThat(!tool || (query === undefined && offset === undefined && limit === undefined), "tool 不能与 query、offset 或 limit 混用。");
  return bridge.discover(root, { server, tool, query, offset, limit }, signal);
}
