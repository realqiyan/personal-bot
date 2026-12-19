import { fromDescription, fromTurnDescription, searchDescription, sessionOffsetDescription, threadDescription, toDescription } from "../../tools/search/descriptions.js";
import { object } from "../../common/json.js";
import { messageIdentifierPattern, requireThat } from "../../common/validation.js";
import { inspectAcpBackends } from "../../integrations/acp/launch.js";
import { searchGroupLimits, searchScopes, threadLimits, threadViews } from "../../model/search.js";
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

export function buildPbotWorkerTools(commands: AcpCommands = {}, defaultBackend?: string, workspaceBound = false, root?: string) {
  const available = inspectAcpBackends(commands, root).filter(item => item.available).map(item => item.backend);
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
      description: "启动独立助手会话，用返回的 workerId 调用 worker_send 派发任务。",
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
      name: "worker_send" as const,
      description: "派发任务或追问。助手可按任务修改文件。",
      annotations: {
        title: "Send Message to Worker",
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
      name: "worker_reply" as const,
      description: "收到 needsResponse 时，向用户展示权限选项、表单或链接，再提交用户的决定。",
      annotations: {
        title: "Reply to Worker Request",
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
      name: "worker_result" as const,
      description: "读取最近一轮结果或待答请求。后台派发或等待超时后，用原 workerId 续等。",
      annotations: {
        title: "Get Worker Result",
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
            description: "templates 列所选工作区的成员模板，把匹配项的 create 原样传给 worker_create。overview（默认）列程序和会话，workers 查会话状态，backends 查程序可用性和 CLI 来源、路径、版本，models 临时启动程序查模型与思考深度。",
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
      name: "shared_tool_discover" as const,
      description: "查找共享 MCP 服务和工具的用法。",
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
            description: "省略时列出服务。填服务名查看使用说明、工具和参数。",
          },
          workspace,
        },
      },
    },
    {
      name: "shared_tool_call" as const,
      description: "调用 shared_tool_discover 查到的工具，读写效果由所选工具决定。",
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

export function buildSearchMcpTools(workspaceBound = false, includeMessages = true) {
  const workspace = workspaceProperty(workspaceBound);
  const searchTool = {
    name: "workspace_search" as const,
    description: searchDescription(includeMessages),
    annotations: {
      title: "Search Workspace Docs & Conversations",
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
        query: {
          type: "string",
          description: "关键词或自然语言问题。省略时列出近期文档或最近会话概览。",
        },
        scope: {
          type: "string",
          enum: [...searchScopes],
          description: "all（文档与对话）、docs（仅文档）、messages（仅对话）。默认 all，传单类筛选条件时自动收窄。",
        },
        from: {
          type: "string",
          description: fromDescription,
        },
        to: {
          type: "string",
          description: toDescription,
        },
        pathPrefix: {
          type: "string",
          description: "按工作区相对路径前缀筛选文档，如 projects/ 或 areas/。",
        },
        host: {
          type: "string",
          pattern: messageIdentifierPattern.source,
          description: "按对话来源宿主筛选，如 pi、antigravity、dsh、claude，省略查全部。",
        },
        exact: {
          type: "boolean",
          description: "默认 false（智能混合与分词检索）；true 时执行严格字面子串匹配（不区分大小写）。",
        },
        sessionOffset: { type: "integer", minimum: 0, description: sessionOffsetDescription },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: searchGroupLimits.max,
          description: `每组最大条数（默认 docs ${searchGroupLimits.docsDefault}、conversations ${searchGroupLimits.conversationsDefault}，上限 ${searchGroupLimits.max}）。`,
        },
        workspace,
      },
    },
  };
  const threadTool = {
    name: "workspace_thread" as const,
    description: threadDescription,
    annotations: {
      title: "Read Conversation Branch Thread",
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
          minLength: 1,
          description: "会话 ID（archiveId）或命中轮次 ID（exchangeId），从 workspace_search 结果获取。",
        },
        from: { type: "string", description: fromDescription },
        to: { type: "string", description: toDescription },
        view: {
          type: "string",
          enum: [...threadViews],
          description: "turns（默认，返回完整问答）或 user_only（仅返回用户发言轨迹，适合快速扫读长会话反转）。",
        },
        branch: {
          type: "integer",
          minimum: 1,
          description: "多分支对话的 1-based 分支序号，省略时默认选最新活动分支。",
        },
        before: {
          type: "integer",
          minimum: 0,
          maximum: threadLimits.maxBefore,
          description: `以 exchangeId 为锚点时向前包含的轮数，默认 ${threadLimits.defaultBefore}。`,
        },
        after: {
          type: "integer",
          minimum: 0,
          maximum: threadLimits.maxAfter,
          description: `以 exchangeId 为锚点时向后包含的轮数，默认 ${threadLimits.defaultAfter}。`,
        },
        fromTurn: {
          type: "integer",
          minimum: 1,
          description: fromTurnDescription,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: threadLimits.maxTurns,
          description: `分页读取的返回轮数（turns 默认 ${threadLimits.defaultTurns}，user_only 默认 ${threadLimits.defaultUserOnlyTurns}）。`,
        },
        workspace,
      },
    },
  };
  return includeMessages ? [searchTool, threadTool] : [searchTool];
}

export const pbotWorkerTools = buildPbotWorkerTools();

const toolGroups = [
  { feature: "workers", tools: pbotWorkerTools },
  { feature: "mcp", tools: buildWorkspaceMcpTools() },
  { feature: "search", tools: buildSearchMcpTools() },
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

export function booleanArgument(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  requireThat(typeof value === "boolean", `参数 ${key} 必须是布尔值。`);
  return value;
}
