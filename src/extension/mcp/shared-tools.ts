import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import type { WorkspaceMcpToolName } from "../../model/workspace-mcp.js";
import type { WorkspaceMcpBridge } from "./bridge.js";
import { discoveryLimits } from "./catalog.js";
import { integerArgument, stringArgument, workspaceProperty } from "./tool-arguments.js";

export const sharedToolsSummary = "需要外部数据或专业工具时，用 shared_tool_discover 查找工作区共享工具，用 shared_tool_call 调用。";

export function buildWorkspaceMcpTools(workspaceBound = false, worker = false) {
  const scope = worker ? {} : { workspace: workspaceProperty(workspaceBound) };
  return [
    {
      name: "shared_tool_discover" as const,
      description: "查找工作区共享的 MCP 服务、工具和参数。选好工具后用 shared_tool_call 调用。",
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
            description: "省略时列服务及启用状态，填服务名列该服务的工具。",
          },
          query: { type: "string", minLength: 1, description: "按名称或完整说明筛选当前列表，忽略大小写。" },
          tool: { type: "string", minLength: 1, description: "工具原名。与 server 合用查参数定义，省略筛选和分页参数。" },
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
      description: "已知用法时可直接调用工作区共享工具。操作可能修改外部数据。",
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
            description: "服务中的工具原名。",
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
