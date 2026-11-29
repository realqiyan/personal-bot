import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { inspectAcpBackends } from "../../integrations/acp/launch.js";
import { historyPageLimits } from "../../model/history.js";
import { acpElicitationActions, type AcpCommands } from "../../model/acp.js";

export const defaultWaitMs = 50_000;
export const maxWaitMs = 600_000;
export const discoverTargets = ["overview", "workers", "backends", "models", "templates"] as const;

function formatBackendItem(entry: ReturnType<typeof inspectAcpBackends>[number], defaultBackend?: string): string {
  const tags: string[] = [];
  if (entry.label) tags.push(entry.label);
  if (entry.backend === defaultBackend) tags.push("当前宿主");
  return tags.length ? `${entry.backend}（${tags.join("，")}）` : entry.backend;
}

function workspaceProperty(workspaceBound: boolean) {
  return {
    type: "string",
    description: workspaceBound
      ? "工作区根目录的绝对路径，默认当前绑定的工作区。"
      : "传目标工作区的绝对路径（workspaceRoot）。省略时使用服务的当前目录。",
  };
}

export function buildPbotWorkerTools(commands: AcpCommands = {}, defaultBackend?: string, workspaceBound = false) {
  const available = inspectAcpBackends(commands).filter(item => item.available);
  const overview = available.length
    ? "可用助手：" + available.map(item => formatBackendItem(item, defaultBackend)).join("、") + "。"
    : "当前没有可用助手。用 worker_discover 的 backends 查看接入状态。";
  const workspace = workspaceProperty(workspaceBound);
  const workerId = { type: "string", description: "助手会话 ID。" };
  const waitMs = {
    type: "integer",
    minimum: 0,
    maximum: maxWaitMs,
    description: `等待本轮结果的毫秒数，默认 ${defaultWaitMs}。0 表示不等待结果。`,
  };

  return [
    {
      name: "worker_create" as const,
      description:
        "新建独立助手会话，返回 workerId。用 worker_request 发送首个任务。\n" +
        overview,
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
            description: "助手标识或别名，如 claude-code、agy。",
          },
          model: {
            type: "string",
            description: "模型 ID、显示名或 provider/model。未指定模型时省略，使用助手默认模型。",
          },
          thinking: {
            type: "string",
            description: "思考深度，如 high。未指定时省略，使用助手默认设置。",
          },
          workspace: { ...workspace, description: "worker 的执行目录，可指定已有的普通目录。" + workspace.description },
        },
      },
    },
    {
      name: "worker_close" as const,
      description:
        "任务结束后关闭助手。提前关闭会中断执行。创建结果中 resume 为 true 时，可用原 workerId 续接。",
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
      description:
        "向助手派发任务或在同一会话追问。后台结果用 worker_output 收取。",
      annotations: {
        title: "Send Request to Worker",
        readOnlyHint: false,
        destructiveHint: false,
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
            description: "任务或追问。助手看不到主会话历史，首次派发时写明背景、目标、文件路径、约束和交付要求。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_response" as const,
      description:
        "收到 needsResponse 时，将权限选项、表单问题或链接交给用户确认，再提交用户的决定。",
      annotations: {
        title: "Respond to Worker Request",
        readOnlyHint: false,
        destructiveHint: false,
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
            description: "待回复的请求 ID。仅有一条待处理请求时可省略。",
          },
          optionId: {
            type: "string",
            description: "允许或拒绝操作时填用户所选权限的 ID。省略时优先单次，缺少单次选项时可能采用长期选项。",
          },
          content: {
            type: "object",
            additionalProperties: true,
            description: "接受表单时，按表单字段填写答案。值可为字符串、数字、布尔值或字符串数组。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_output" as const,
      description:
        "读取助手最近一轮的结果。后台执行或返回 timedOut 时，用原 workerId 继续等待。",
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
          offset: {
            type: "integer",
            minimum: 0,
            description: "续读传上页的 nextOffset，默认从 0 开始。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_discover" as const,
      description: "查找可用助手、模板或已有会话。查询模型会临时启动所选助手。",
      annotations: {
        title: "Discover Workers, Templates, Backends & Models",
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
          target: {
            type: "string",
            enum: [...discoverTargets],
            description: "overview（默认）列助手和本会话的 worker，workers 查会话状态，backends 查可用助手，models 查模型与思考深度。templates 列出工作区的助手模板，选中模板的 create 可直接传给 worker_create。",
          },
          workerId: {
            type: "string",
            description: "查 workers 时可指定单个会话，省略列出全部所属会话。",
          },
          backend: {
            type: "string",
            description: defaultBackend ? `查 models 时选择助手，默认 ${defaultBackend}。` : "查 models 时必填助手标识。",
          },
          model: {
            type: "string",
            description: "查 models 时可指定模型以查看它支持的思考深度。",
          },
          workspace,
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
      description:
        "查找工作区共享的 MCP 服务，以及服务提供的工具和参数。",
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
            description: "填服务名列出其工具，省略则列出已配置的服务。",
          },
          workspace,
        },
      },
    },
    {
      name: "workspace_mcp_call" as const,
      description:
        "执行工作区共享 MCP 服务的工具，读写效果取决于所选工具。工具名和参数可用 workspace_mcp_discover 查询。",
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
            description: "工作区中登记的服务名。",
          },
          tool: {
            type: "string",
            description: "该服务提供的工具名。",
          },
          arguments: {
            type: "object",
            additionalProperties: true,
            description: "按所选工具的参数定义填写，默认 {}。",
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
      description:
        "查找工作区各宿主归档的问答或摘要。用命中项的 id 调用 history_read 可读全文。",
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
            description: "按来源宿主筛选，如 pi 或 claude。默认查全部来源。",
          },
          dimension: {
            type: "string",
            description: "raw 为原始问答，session、monthly 等为摘要维度。关键词搜索默认查全部。",
          },
          query: {
            type: "string",
            description: "匹配连续文本，忽略大小写。省略时列会话，指定摘要维度则列该维度的摘要。",
          },
          sessionId: {
            type: "string",
            description: "按原始会话 ID 筛选。",
          },
          from: {
            type: "string",
            description: "时间区间起点（含），用 ISO 日期或时间。",
          },
          to: {
            type: "string",
            description: "时间区间终点（含），仅填 ISO 日期表示该日 UTC 零点。",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "结果起点，默认 0。翻页传上页的 nextOffset。",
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
      description:
        "读取历史节点的正文和上下级。沿子节点可从月度汇总找到会话摘要和原始问答。",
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
            description: "节点 id 重名时填来源宿主。",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "正文字符偏移，默认 0。续读传上页的 nextOffset。",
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
            description: "子节点起点，默认 0。翻页传上页的 nextChildrenOffset。",
          },
          workspace,
        },
      },
    },
  ];
}

export const pbotWorkerTools = buildPbotWorkerTools();

const definitions = [...pbotWorkerTools, ...buildWorkspaceMcpTools(), ...buildHistoryMcpTools()];
type ToolFields = { name: typeof definitions[number]["name"]; fields: Set<string> };
const toolsByName = new Map<string, ToolFields>(definitions.map(({ name, inputSchema }) =>
  [name, { name, fields: new Set(Object.keys(inputSchema.properties)) }]));

export function parseMcpToolCall(name: string, args: unknown) {
  const tool = toolsByName.get(name);
  requireThat(tool, `未知工具：${name}（可用：${[...toolsByName.keys()].join(", ")}）。`);
  requireThat(object(args), "工具参数必须是对象。");
  const unknown = Object.entries(args)
    .filter(([key, value]) => value !== undefined && !tool.fields.has(key))
    .map(([key]) => key);
  requireThat(unknown.length === 0, `未知参数：${unknown.join(", ")}（${name} 可用参数：${[...tool.fields].join(", ")}）。`);
  return { name: tool.name, args };
}
