import { inspectAcpBackends } from "../../integrations/acp/launch.js";
import { acpElicitationActions, type AcpCommands } from "../../model/acp.js";

export const workerSummary = "委派 Codex、Claude Code 等 Agent 或成员模板执行与复核：worker_list 查模板、后端和任务，worker_send 派发，worker_result 收取，worker_reply 答复，worker_cancel 取消。";

export const maxWaitMs = 600_000;
export const workerListLimit = 20;
export const workerListMax = 100;
export const listKinds = ["overview", "templates", "backends", "models", "tasks"] as const;
export const replyActions = ["select", ...acpElicitationActions] as const;

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const dispatch = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const taskId = { type: "string", minLength: 1, description: "回执中的 taskId。" };
const turn = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "回执中的 turn。" };
const offset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "分页偏移；有 next 时直接以 next 为参数续页。" };

export function buildPbotWorkerTools(commands: AcpCommands = {}, workspaceBound = false, root?: string) {
  const available = inspectAcpBackends(commands, root).filter(item => item.available).map(item => item.backend);
  const base = workspaceBound ? "当前工作区" : "启动目录";
  const workspace = { type: "string", minLength: 1 };
  const pathSyntax = `支持绝对路径、~/ 和相对${base}的路径。`;
  return [
    {
      name: "worker_list" as const,
      description: "查成员模板、后端与模型选项，以及当前会话的任务（含 taskId 和 turn）。有 next 时原样传回续页。",
      annotations: { ...read, title: "List Worker Targets and Tasks", openWorldHint: true },
      inputSchema: {
        type: "object", additionalProperties: false, required: [],
        properties: {
          kind: { type: "string", enum: [...listKinds], description: "默认 overview（模板、可用后端和最近任务）。templates 查模板，backends 查全部后端可用性与版本，models 查后端模型、思考等级和上下文窗口（供配模板），tasks 查任务。" },
          taskId: { ...taskId, description: "只查该任务，含执行中和排队的轮次。" },
          backend: { type: "string", minLength: 1, description: "kind 为 models 时必填，填后端 ID 或 @host。" },
          model: { type: "string", minLength: 1, description: "kind 为 models 时可选，查该模型的思考等级和上下文窗口。" },
          activeOnly: { type: "boolean", description: "仅列仍有未结束轮次的任务。" },
          limit: { type: "integer", minimum: 1, maximum: workerListMax, description: `每页任务数，默认 ${workerListLimit}。` },
          offset,
          workspace: { ...workspace, description: "按工作目录筛选任务，或查该目录可用的后端与模型。" + pathSyntax },
        },
      },
    },
    {
      name: "worker_send" as const,
      description: "新建任务或追问，立即返回回执 {taskId, turn}，用 worker_result 收取。受派助手可改文件，只读或限范围时在 message 中写明。新任务传 templateId、backend 或两者；追问只传 taskId 和 message。",
      annotations: { ...dispatch, title: "Send a Task or Follow-up" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["message"],
        properties: {
          message: { type: "string", minLength: 1, pattern: "\\S", description: "本轮请求。受派助手看不到当前对话，首轮写清目标、资料位置、操作范围、交付物和验收依据。" },
          templateId: { type: "string", minLength: 1, description: "成员模板 ID（可用 worker_list 查）；general 按默认后端启动。" },
          backend: {
            type: "string", minLength: 1,
            description: "后端 ID（覆盖模板后端）；@host 为当前宿主类型的新 Agent。"
              + (available.length ? `本机检测到：${available.join("、")}。` : "用 worker_list 查 backends。"),
          },
          taskId: { ...taskId, description: "要追问的任务，沿用原配置。" },
          workspace: { ...workspace, description: `新任务的工作目录，省略时用模板目录或${base}。` + pathSyntax },
        },
      },
    },
    {
      name: "worker_result" as const,
      description: "收取该轮结果。needs_reply（本轮待答）或 blocked（前轮待答）时先用 worker_reply 处理 pendingRequests，再用原回执继续收取；queued 或 running 时用原回执续等；长报告有 next 时原样传回续读。失败或中断时先核实已发生的操作再决定是否重派。",
      annotations: { ...read, title: "Get a Turn Result" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["taskId"],
        properties: {
          taskId,
          turn: { ...turn, description: "回执中的 turn，省略时取最新一轮。" },
          waitMs: { type: "integer", minimum: 0, maximum: maxWaitMs, description: "最长等待毫秒数。省略时一直等到结束或待答，0 立即返回当前状态。" },
          offset: { ...offset, description: "长报告分页偏移；有 next 时直接以 next 为参数续读。" },
        },
      },
    },
    {
      name: "worker_reply" as const,
      description: "先向用户展示待答项的权限选项、表单或链接，再按用户决定答复。taskId、turn、requestId 从同一待答项复制。返回待答轮次的回执；答复后用目标轮次回执调 worker_result 收取。",
      annotations: { ...dispatch, title: "Reply to a Worker Interaction" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["taskId", "turn", "requestId", "action"],
        properties: {
          taskId: { ...taskId, description: "待答项中的 taskId。" },
          turn: { ...turn, description: "待答项中的 turn。" },
          requestId: { type: "string", minLength: 1, description: "待答项中的 requestId。" },
          action: { type: "string", enum: [...replyActions], description: "权限用 select；表单或链接用 accept 接受、decline 拒绝；cancel 取消本次交互（不作答）。" },
          optionId: { type: "string", minLength: 1, description: "select 时传用户选中的 optionId（拒绝也选对应拒绝项）；其他动作省略。" },
          content: {
            type: "object", description: "接受表单时按待答项的 schema 填写答案。",
            additionalProperties: { anyOf: [
              { type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: "string" } },
            ] },
          },
        },
      },
    },
    {
      name: "worker_cancel" as const,
      description: "取消该任务所有未结束轮次（含待答、执行中和排队）。任务和已有结果保留，之后仍可追问。",
      annotations: { ...read, title: "Cancel Unfinished Turns", readOnlyHint: false, destructiveHint: true },
      inputSchema: { type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId } },
    },
  ];
}

export const pbotWorkerTools = buildPbotWorkerTools();
export const mcpWorkerToolNames = pbotWorkerTools.map(tool => tool.name);
export type McpWorkerToolName = typeof mcpWorkerToolNames[number];
