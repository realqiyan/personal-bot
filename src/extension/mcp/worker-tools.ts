import { inspectAcpBackends } from "../../integrations/acp/launch.js";
import { acpElicitationActions, type AcpCommands } from "../../model/acp.js";
import { workspaceProperty } from "./tool-arguments.js";

export const workerSummary = "跨宿主委派或点名工作区成员时，可用 worker_discover、worker_create、worker_send、worker_result、worker_reply、worker_close。";

export const defaultWaitMs = Infinity;
export const maxWaitMs = 600_000;
export const maxOffset = Number.MAX_SAFE_INTEGER;
export const discoverTargets = ["overview", "workers", "backends", "models", "templates"] as const;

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
    description: "最多等待的毫秒数，默认等到结束或需答复，0 不等结果。",
  };

  return [
    {
      name: "worker_create" as const,
      description: "跨宿主协作或指定成员时创建助手会话，用返回的 workerId 调 worker_send。常规任务优先自行处理或用宿主原生子代理。",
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
      description: "派发任务或追问。助手可按任务修改文件。waitMs=0 不等任务结果，恢复时仍需等待启动。后台派发、超时或收到 blockedByPriorRequest 后用 worker_result 查原实例，勿重复派发。要分别收取报告，用不同实例或收完再追问。",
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
            description: "首条消息写明目标、背景、资料位置与版本、操作范围、约束、交付物和验收依据。",
          },
          waitMs,
        },
      },
    },
    {
      name: "worker_reply" as const,
      description: "收到 needsResponse 时，先向用户展示权限选项、表单或链接，再按用户决定答复。",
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
            description: "用户选定的权限选项 ID。省略可能授予长期权限。",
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
      description: "默认查询最新提交的任务。遇到 needsResponse，用 worker_reply 处理 pendingRequests 中阻塞队列的请求，再收取结果。长报告有 nextOffset 时用 cycleId 和 offset 续读。",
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
      description: "查可用程序、模型和已有会话。列表用于定位实例，指定 workerId 查状态和待答请求，收取报告用 worker_result。点名成员时用 target=templates，将匹配项的 create 原样传给 worker_create。成员不可用时向用户说明原因。",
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
            description: "overview（默认）列程序和会话，workers 查会话状态，backends 查程序和版本，models 查模型和思考深度，templates 列成员模板。",
          },
          workerId: {
            type: "string",
            description: "仅用于 workers，省略列全部会话。",
          },
          backend: {
            type: "string",
            description: defaultBackend ? `仅用于 models，默认 ${defaultBackend}。` : "查 models 时必填程序名。",
          },
          model: {
            type: "string",
            description: "仅用于 models，查该模型的思考深度。",
          },
          workspace: workspaceProperty(workspaceBound),
        },
      },
    },
  ];
}

export const pbotWorkerTools = buildPbotWorkerTools();
