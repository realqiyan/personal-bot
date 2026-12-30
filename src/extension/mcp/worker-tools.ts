import { inspectAcpBackends } from "../../integrations/acp/launch.js";
import { acpElicitationActions, type AcpCommands } from "../../model/acp.js";

export const workerSummary = "跨宿主或点名成员用 worker_list 查目标，worker_send 派发或追问，worker_result 收取，worker_reply 答复，worker_cancel 取消。";

export const maxWaitMs = 600_000;
export const workerListLimit = 20;
export const workerListMax = 100;
export const listKinds = ["overview", "templates", "backends", "models", "tasks"] as const;
export const replyActions = ["select", ...acpElicitationActions] as const;

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const dispatch = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const taskId = { type: "string", minLength: 1, description: "同一项任务的稳定 ID，跨轮次沿用。" };
const turn = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "回执中的轮次，从 1 开始。" };
const offset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "续页时传 next 中的 offset。" };

export function buildPbotWorkerTools(commands: AcpCommands = {}, workspaceBound = false, root?: string) {
  const available = inspectAcpBackends(commands, root).filter(item => item.available).map(item => item.backend);
  const workspace = {
    type: "string", minLength: 1,
    description: `任务工作目录。支持绝对路径、~/ 和相对于${workspaceBound ? "当前工作区" : "启动目录"}的路径。`,
  };
  return [
    {
      name: "worker_list" as const,
      description: "查工作区成员、执行程序和当前会话的任务。默认列概况。丢失回执时先查 tasks，收取报告用 worker_result。",
      annotations: { ...read, title: "List Worker Targets and Tasks", openWorldHint: true },
      inputSchema: {
        type: "object", additionalProperties: false, required: [],
        properties: {
          kind: { type: "string", enum: [...listKinds], description: "overview 概况，templates 成员，backends 程序和版本，models 模型、思考等级和上下文窗口，tasks 任务。" },
          taskId: { ...taskId, description: "只查此任务和排队情况，自动选择 tasks。" },
          backend: { type: "string", minLength: 1, description: "仅 models 使用，必填后端 ID 或 @host。" },
          model: { type: "string", minLength: 1, description: "仅 models 使用，查该模型的可选设置。" },
          activeOnly: { type: "boolean", description: "仅列有未结束轮次的任务。" },
          limit: { type: "integer", minimum: 1, maximum: workerListMax, description: `每页任务数，默认 ${workerListLimit}。有 next 时将其原样传回。` },
          offset,
          workspace: { ...workspace, description: workspace.description + "筛选任务或查询目录下可用的后端和模型。" },
        },
      },
    },
    {
      name: "worker_send" as const,
      description: "派发或追问，助手可修改文件。新任务传 templateId、backend 或两者，可指定 workspace。需要特定模型时选对应模板。追问只传 taskId 和 message。把回执 {taskId, turn} 传给 worker_result。",
      annotations: { ...dispatch, title: "Send a Task or Follow-up" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["message"],
        properties: {
          message: { type: "string", minLength: 1, pattern: "\\S", description: "本轮请求。首次写清目标、资料位置、操作范围、交付物和验收依据。" },
          templateId: { type: "string", minLength: 1, description: "指定成员开启独立任务。general 是通用模板。" },
          backend: {
            type: "string", minLength: 1,
            description: "指定宿主或覆盖模板后端。@host 代表当前宿主。" + (available.length ? `当前可用 ${available.join("、")}。` : "用 worker_list 查 backends。"),
          },
          taskId: { ...taskId, description: "继续已有任务，沿用原配置。" },
          workspace: { ...workspace, description: workspace.description + "仅新建时可用，优先于模板路径。" },
        },
      },
    },
    {
      name: "worker_result" as const,
      description: "传派发回执等待该轮结果。needs_reply 或 blocked 时处理 pendingRequests。queued 或 running 时用原回执续等。长报告将 next 原样传回。",
      annotations: { ...read, title: "Get a Turn Result" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["taskId"],
        properties: {
          taskId,
          turn: { ...turn, description: "指定轮次，省略时固定为开始查询时的最新一轮。翻页必须带 turn。" },
          waitMs: { type: "integer", minimum: 0, maximum: maxWaitMs, description: "默认等到终态或需要答复。0 立即查看，正数限制本次等待的毫秒数。" },
          offset,
        },
      },
    },
    {
      name: "worker_reply" as const,
      description: "先展示权限选项、表单或链接。按用户决定，复制同一待答项的 taskId、turn 和 requestId 答复。返回原轮次的回执。",
      annotations: { ...dispatch, title: "Reply to a Worker Interaction" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["taskId", "turn", "requestId", "action"],
        properties: {
          taskId,
          turn: { ...turn, description: "待答项的所属轮次，阻塞时可能早于查询的轮次。" },
          requestId: { type: "string", minLength: 1, description: "待答项中的交互 ID。" },
          action: { type: "string", enum: [...replyActions], description: "权限用 select，表单或 URL 用 accept 或 decline，cancel 只取消本次交互。" },
          optionId: { type: "string", minLength: 1, description: "选择权限时传用户选中的 optionId，包括拒绝选项。其他动作省略。" },
          content: {
            type: "object", description: "仅接受表单时必填，按表单 schema 提交答案。",
            additionalProperties: { anyOf: [
              { type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: "string" } },
            ] },
          },
        },
      },
    },
    {
      name: "worker_cancel" as const,
      description: "取消此任务当前执行中和已排队的全部轮次，保留历史，之后可继续追问。只想结束等待时取消 worker_result 调用即可。",
      annotations: { ...read, title: "Cancel Unfinished Turns", readOnlyHint: false, destructiveHint: true },
      inputSchema: { type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId } },
    },
  ];
}

export const pbotWorkerTools = buildPbotWorkerTools();
export const mcpWorkerToolNames = pbotWorkerTools.map(tool => tool.name);
export type McpWorkerToolName = typeof mcpWorkerToolNames[number];
