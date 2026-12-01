import { object } from "../../common/json.js";
import { historyIdentifierPattern, requireThat } from "../../common/validation.js";
import { inspectAcpBackends } from "../../integrations/acp/launch.js";
import { historyPageLimits } from "../../model/history.js";
import { acpElicitationActions, type AcpCommands } from "../../model/acp.js";

export const defaultWaitMs = Infinity;
export const maxWaitMs = 600_000;
export const maxOffset = 10_000_000;
export const discoverTargets = ["overview", "workers", "backends", "models", "templates"] as const;

function workspaceProperty(workspaceBound: boolean, directory = "已启用的工作区根目录") {
  return {
    type: "string",
    description: `${directory}的绝对路径，默认用${workspaceBound ? "绑定的工作区" : "服务启动目录"}。`,
  };
}

export function buildPbotWorkerTools(commands: AcpCommands = {}, defaultBackend?: string, workspaceBound = false) {
  const available = inspectAcpBackends(commands).filter(item => item.available).map(item => item.backend);
  const backendDescription = available.length
    ? `程序名或别名。当前工作区可用 ${available.join("、")}。`
    : "程序名或别名。当前未找到可用程序，用 worker_discover 查 backends。";
  const workerId = { type: "string", description: "助手会话 ID。" };
  const waitMs = {
    type: "integer",
    minimum: 0,
    maximum: maxWaitMs,
    description: "结果等待上限（毫秒）。省略则等到任务结束或需要答复，0 表示不等结果。",
  };

  return [
    {
      name: "worker_create" as const,
      description: "启动独立助手会话，用返回的 workerId 调用 worker_request 派发任务。",
      annotations: {
        title: "Create Worker",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["backend"],
        properties: {
          backend: {
            type: "string",
            description: backendDescription,
          },
          model: {
            type: "string",
            description: "模型 ID、显示名或 provider/model，省略用助手默认模型。",
          },
          thinking: {
            type: "string",
            description: "思考深度，如 high，省略用助手默认值。",
          },
          workspace: workspaceProperty(workspaceBound, "已有执行目录"),
        },
      },
    },
    {
      name: "worker_close" as const,
      description: "关闭助手会话，会中断正在执行的任务。创建时标明可恢复的会话可用原 workerId 追问。",
      annotations: {
        title: "Close Worker",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["workerId"],
        properties: {
          workerId,
        },
      },
    },
    {
      name: "worker_request" as const,
      description: "派发任务或追问。助手可按任务修改文件。",
      annotations: {
        title: "Send Request to Worker",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["workerId", "message"],
        properties: {
          workerId,
          message: {
            type: "string",
            description: "首条消息写明目标、必要背景、资料位置、约束和交付物。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_response" as const,
      description: "收到 needsResponse 时，向用户展示权限选项、表单或链接，再提交用户的决定。",
      annotations: {
        title: "Respond to Worker Request",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["workerId", "action"],
        properties: {
          workerId,
          action: {
            type: "string",
            enum: [...acpElicitationActions],
            description: "accept 同意或提交答案，decline 拒绝，cancel 取消请求。",
          },
          requestId: {
            type: "string",
            description: "待答请求的 ID。仅有一条时可省略。",
          },
          optionId: {
            type: "string",
            description: "填用户所选权限的 ID。省略时优先选单次，缺少单次选项时可能选中长期权限。没有符合授权范围的选项时，请用户决定。",
          },
          content: {
            type: "object",
            additionalProperties: {
              anyOf: [
                { type: "string" }, { type: "number" }, { type: "boolean" },
                { type: "array", items: { type: "string" } },
              ],
            },
            description: "接受表单时，按字段填写用户的答案。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_output" as const,
      description: "读取最近一轮结果或待答请求。后台派发或等待超时后，用原 workerId 续等。",
      annotations: {
        title: "Get Worker Output",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["workerId"],
        properties: {
          workerId,
          cycleId: { type: "string", description: "长报告续读时，传上页的 cycleId 和 nextOffset。省略 cycleId 时读取最近一轮。" },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: maxOffset,
            description: "续读传上页的 nextOffset，默认 0。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_discover" as const,
      description: "查找成员模板、助手程序或已有会话。指定成员不可用时，向用户说明原因。",
      annotations: {
        title: "Discover Workers, Templates, Backends & Models",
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
          target: {
            type: "string",
            enum: [...discoverTargets],
            description: "templates 列所选工作区的成员模板，把匹配项的 create 原样传给 worker_create。overview（默认）列程序和会话，workers 查会话状态，backends 查程序可用性，models 临时启动程序查模型与思考深度。",
          },
          workerId: {
            type: "string",
            description: "workers 可指定助手会话 ID，省略则列出本会话的助手。",
          },
          backend: {
            type: "string",
            description: defaultBackend ? `models 使用的程序，默认 ${defaultBackend}。` : "查 models 时必填程序名。",
          },
          model: {
            type: "string",
            description: "查 models 时可指定模型，查看其思考深度选项。",
          },
          workspace: workspaceProperty(workspaceBound),
        },
      },
    },
  ];
}

export function buildWorkspaceMcpTools(workspaceBound = false) {
  const workspace = workspaceProperty(workspaceBound);
  return [
    {
      name: "workspace_mcp_discover" as const,
      description: "查找共享 MCP 服务和工具的用法。",
      annotations: {
        title: "Discover Workspace MCP Servers & Tools",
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
            description: "省略时列出服务。填服务名查看使用说明、工具和参数。",
          },
          workspace,
        },
      },
    },
    {
      name: "workspace_mcp_call" as const,
      description: "调用 workspace_mcp_discover 查到的工具，读写效果由所选工具决定。",
      annotations: {
        title: "Call Workspace MCP Tool",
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
            description: "该服务提供的工具名。",
          },
          arguments: {
            type: "object",
            additionalProperties: true,
            description: "所选工具的参数，默认 {}。",
          },
          workspace,
        },
      },
    },
  ];
}

export function buildHistoryMcpTools(workspaceBound = false) {
  const workspace = workspaceProperty(workspaceBound);
  return [
    {
      name: "history_search" as const,
      description: "搜索已有问答和摘要，用结果的 id 调用 history_read 读取正文。",
      annotations: {
        title: "Search Workspace History",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: [],
        properties: {
          host: {
            type: "string",
            pattern: historyIdentifierPattern.source,
            description: "来源宿主，如 claude，默认查全部来源。",
          },
          dimension: {
            type: "string",
            pattern: historyIdentifierPattern.source,
            description: "raw 为问答原文，session、monthly 等为摘要。关键词默认查全部。",
          },
          query: {
            type: "string",
            description: "匹配连续文本，忽略大小写。省略时列会话，指定摘要维度则列摘要。",
          },
          sessionId: {
            type: "string",
            description: "按原始会话 ID 筛选。",
          },
          from: {
            type: "string",
            description: "区间起点（含），用 ISO 日期或时间。",
          },
          to: {
            type: "string",
            description: "区间终点（含），用 ISO 日期或时间。只写日期表示当天 UTC 零点。",
          },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: maxOffset,
            description: "翻页传上页的 nextOffset，默认 0。",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: historyPageLimits.search.max,
            description: `每页条数，默认 ${historyPageLimits.search.default}。`,
          },
          workspace,
        },
      },
    },
    {
      name: "history_read" as const,
      description: "读取会话、摘要或单轮问答，沿子节点可从月度摘要追溯到原文。",
      annotations: {
        title: "Read Workspace History Node",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: {
            type: "string",
            description: "搜索结果、父节点或子节点的 id。",
          },
          host: {
            type: "string",
            pattern: historyIdentifierPattern.source,
            description: "限定节点的来源宿主。",
          },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: maxOffset,
            description: "续读正文传上页的 nextOffset，默认 0。",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: historyPageLimits.read.max,
            description: `每页正文字符数，默认 ${historyPageLimits.read.default}。`,
          },
          childrenOffset: {
            type: "integer",
            minimum: 0,
            maximum: maxOffset,
            description: "续读子节点传上页的 nextChildrenOffset，默认 0。",
          },
          workspace,
        },
      },
    },
  ];
}

export const pbotWorkerTools = buildPbotWorkerTools();

const toolGroups = [
  { feature: "workers", tools: pbotWorkerTools },
  { feature: "mcp", tools: buildWorkspaceMcpTools() },
  { feature: "history", tools: buildHistoryMcpTools() },
] as const;
export type McpToolFeature = typeof toolGroups[number]["feature"];
type ToolName = typeof toolGroups[number]["tools"][number]["name"];
const toolsByName = new Map<string, { name: ToolName; feature: McpToolFeature; fields: Set<string> }>();
for (const { feature, tools } of toolGroups) {
  for (const { name, inputSchema } of tools) {
    toolsByName.set(name, { name, feature, fields: new Set(Object.keys(inputSchema.properties)) });
  }
}

export function mcpToolFeature(name: ToolName): McpToolFeature {
  return toolsByName.get(name)!.feature;
}

export function parseMcpToolCall(name: string, args: unknown) {
  const tool = toolsByName.get(name);
  requireThat(tool, `未知工具 ${name}。请从当前工具列表选择。`);
  requireThat(object(args), "工具参数必须是对象。");
  const unknown = Object.entries(args)
    .filter(([key, value]) => value !== undefined && !tool.fields.has(key))
    .map(([key]) => key);
  requireThat(unknown.length === 0, `未知参数：${unknown.join(", ")}（${name} 可用参数：${[...tool.fields].join(", ")}）。`);
  return { name: tool.name, args };
}

export function stringArgument(args: Record<string, unknown>, key: string, required: true): string;
export function stringArgument(args: Record<string, unknown>, key: string, required?: boolean): string | undefined;
export function stringArgument(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    requireThat(!required, `缺少必填参数：${key}`);
    return undefined;
  }
  requireThat(typeof value === "string" && value.length > 0, `参数 ${key} 必须是非空字符串。`);
  return value;
}

export function integerArgument(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  requireThat(typeof value === "number" && Number.isInteger(value) && value >= min && value <= max,
    `参数 ${key} 必须是 ${min}–${max} 的整数。`);
  return value;
}
