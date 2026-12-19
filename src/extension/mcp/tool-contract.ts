import { searchDescription, searchFields, threadDescription, threadFields } from "../../tools/search/descriptions.js";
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
    description: `${directory}的绝对路径，默认${workspaceBound ? "当前工作区" : "启动目录"}。`,
  };
}

export function buildPbotWorkerTools(commands: AcpCommands = {}, defaultBackend?: string, workspaceBound = false, root?: string) {
  const available = inspectAcpBackends(commands, root).filter(item => item.available).map(item => item.backend);
  const backendDescription = available.length
    ? `目标程序名，当前可用：${available.join("、")}。`
    : "目标程序名。当前无可用程序，用 worker_discover 查 backends。";
  const workerId = { type: "string", description: "助手会话 ID。" };
  const waitMs = {
    type: "integer",
    minimum: 0,
    maximum: maxWaitMs,
    description: "等待上限（毫秒），省略等到结束或需答复，0 立即返回。",
  };

  return [
    {
      name: "worker_create" as const,
      description: "启动助手会话，用返回的 workerId 调 worker_send 派发任务。",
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
            description: "模型 ID、名称或 provider/model，省略用默认模型。",
          },
          thinking: {
            type: "string",
            description: "思考深度（如 high），省略用默认值。",
          },
          workspace: workspaceProperty(workspaceBound, "执行目录"),
        },
      },
    },
    {
      name: "worker_close" as const,
      description: "关闭助手会话，会中断执行中的任务。支持恢复的会话可再用 worker_send 续接。",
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
            description: "首条消息写明目标、背景、资料位置、约束和交付物。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_reply" as const,
      description: "收到 needsResponse 时，向用户展示权限选项、表单或链接，按用户决定回复。",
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
            description: "accept 同意或提交，decline 拒绝，cancel 取消。",
          },
          requestId: {
            type: "string",
            description: "待答请求 ID，仅有一条时可省略。",
          },
          optionId: {
            type: "string",
            description: "权限请求的选项 ID，按用户选择填写。省略时可能回退到长期权限。",
          },
          content: {
            type: "object",
            additionalProperties: {
              anyOf: [
                { type: "string" }, { type: "number" }, { type: "boolean" },
                { type: "array", items: { type: "string" } },
              ],
            },
            description: "表单请求的答复对象，仅 accept 时填写。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_result" as const,
      description: "读取最近一轮结果或待答请求，用于后台派发或等待超时后续等。",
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
          cycleId: { type: "string", description: "续读长报告时传上页的 cycleId，省略读最近一轮。" },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: maxOffset,
            description: "续读传上页 nextOffset，默认 0。",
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
            description: "overview（默认）列助手程序和会话；workers 查会话状态；backends 查程序与 CLI 状态；models 查模型和思考深度；templates 列工作区成员模板，把匹配项的 create 传给 worker_create。",
          },
          workerId: {
            type: "string",
            description: "仅 target=workers 时用，省略列当前全部助手。",
          },
          backend: {
            type: "string",
            description: defaultBackend ? `仅 target=models 时用，默认 ${defaultBackend}。` : "仅 target=models 时用，必填程序名。",
          },
          model: {
            type: "string",
            description: "仅 target=models 时用，查指定模型的思考深度。",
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
            description: "省略列全部服务，填服务名查说明、工具和参数。",
          },
          workspace,
        },
      },
    },
    {
      name: "shared_tool_call" as const,
      description: "调用 shared_tool_discover 查到的工具。",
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
          workspace,
        },
      },
    },
  ];
}

export function buildSearchMcpTools(workspaceBound = false) {
  const workspace = workspaceProperty(workspaceBound);
  const searchTool = {
    name: "workspace_search" as const,
    description: searchDescription,
    annotations: {
      title: "Search Workspace Docs & Conversations",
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
        query: {
          type: "string",
          description: searchFields.query,
        },
        scope: {
          type: "string",
          enum: [...searchScopes],
          description: searchFields.scope,
        },
        from: {
          type: "string",
          description: searchFields.from,
        },
        to: {
          type: "string",
          description: searchFields.to,
        },
        pathPrefix: {
          type: "string",
          description: searchFields.pathPrefix,
        },
        host: {
          type: "string",
          pattern: messageIdentifierPattern.source,
          description: searchFields.host,
        },
        full: { type: "boolean", description: searchFields.full },
        exact: {
          type: "boolean",
          description: searchFields.exact,
        },
        sessionOffset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: searchFields.sessionOffset },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: searchGroupLimits.max,
          description: searchFields.limit,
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
          description: threadFields.id,
        },
        from: { type: "string", description: threadFields.from },
        to: { type: "string", description: threadFields.to },
        view: {
          type: "string",
          enum: [...threadViews],
          description: threadFields.view,
        },
        branch: {
          type: "integer",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          description: threadFields.branch,
        },
        before: {
          type: "integer",
          minimum: 0,
          maximum: threadLimits.maxBefore,
          description: threadFields.before,
        },
        after: {
          type: "integer",
          minimum: 0,
          maximum: threadLimits.maxAfter,
          description: threadFields.after,
        },
        expectedTurnId: { type: "string", minLength: 1, description: threadFields.expectedTurnId },
        fromTurn: {
          type: "integer",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          description: threadFields.fromTurn,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: threadLimits.maxTurns,
          description: threadFields.limit,
        },
        workspace,
      },
    },
  };
  return [searchTool, threadTool];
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
