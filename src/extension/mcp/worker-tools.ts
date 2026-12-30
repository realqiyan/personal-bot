import { inspectAcpBackends } from "../../integrations/acp/launch.js";
import { acpElicitationActions, type AcpCommands } from "../../model/acp.js";

export const workerSummary = "请 Codex、Claude Code 等 Agent 或指定成员接手任务、独立复核时，worker_send 派发，worker_result 收取，worker_list 查模板、后端和任务，worker_reply 答复，worker_cancel 取消。";

export const maxWaitMs = 600_000;
export const workerListLimit = 20;
export const workerListMax = 100;
export const listKinds = ["overview", "templates", "backends", "models", "tasks"] as const;
export const replyActions = ["select", ...acpElicitationActions] as const;

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const dispatch = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const taskId = { type: "string", minLength: 1, description: "回执中的 taskId。" };
const turn = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "回执中的 turn。" };
const offset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "续页位置，取自 next。" };

export function buildPbotWorkerTools(commands: AcpCommands = {}, workspaceBound = false, root?: string) {
  const available = inspectAcpBackends(commands, root).filter(item => item.available).map(item => item.backend);
  const base = workspaceBound ? "当前工作区" : "启动目录";
  const workspace = { type: "string", minLength: 1 };
  const pathSyntax = `支持绝对路径、~/ 和相对${base}的路径。`;
  return [
    {
      name: "worker_list" as const,
      description: "查可用的成员模板和后端、后端支持的模型设置，以及本会话派出的任务。丢失回执时用它找回 taskId 和 turn。结果有 next 时，把 next 作为参数原样传回续页。",
      annotations: { ...read, title: "List Worker Targets and Tasks", openWorldHint: true },
      inputSchema: {
        type: "object", additionalProperties: false, required: [],
        properties: {
          kind: { type: "string", enum: [...listKinds], description: "省略时为 overview：模板、可用后端和最近任务。templates 成员模板，backends 全部后端的可用性和版本，models 模型、思考等级和上下文窗口，tasks 任务。" },
          taskId: { ...taskId, description: "只查这项任务，含执行中和排队的轮次。" },
          backend: { type: "string", minLength: 1, description: "kind 为 models 时必填，填后端 ID 或 @host。" },
          model: { type: "string", minLength: 1, description: "kind 为 models 时可选，查该模型的思考等级和上下文窗口。" },
          activeOnly: { type: "boolean", description: "只列仍有未结束轮次的任务。" },
          limit: { type: "integer", minimum: 1, maximum: workerListMax, description: `每页任务数，默认 ${workerListLimit}。` },
          offset,
          workspace: { ...workspace, description: "按工作目录筛选任务，或查询该目录可用的后端和模型。" + pathSyntax },
        },
      },
    },
    {
      name: "worker_send" as const,
      description: "新建任务或追问，立即返回回执 {taskId, turn}，用 worker_result 收取。助手可修改文件，只读或限定范围时在 message 中写明。新任务传 templateId、backend 或两者。追问只传 taskId 和 message。",
      annotations: { ...dispatch, title: "Send a Task or Follow-up" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["message"],
        properties: {
          message: { type: "string", minLength: 1, pattern: "\\S", description: "本轮请求。助手看不到当前对话，首轮写清目标、资料位置、操作范围、交付物和验收依据。" },
          templateId: { type: "string", minLength: 1, description: "成员模板 ID，可用 worker_list 查。general 是内置通用助手。" },
          backend: {
            type: "string", minLength: 1,
            description: "要使用的后端，与 templateId 同传时覆盖模板的后端。@host 是与当前会话同类型的新 Agent。"
              + (available.length ? `当前可用 ${available.join("、")}。` : "用 worker_list 查 backends。"),
          },
          taskId: { ...taskId, description: "要追问的任务，沿用原配置。" },
          workspace: { ...workspace, description: `新任务的工作目录，省略时用模板目录或${base}。` + pathSyntax },
        },
      },
    },
    {
      name: "worker_result" as const,
      description: "传回执收取该轮结果。needs_reply 是本轮在等答复，blocked 是较早一轮在等答复：先用 worker_reply 处理 pendingRequests，再用原回执继续收取。queued 或 running 时用原回执续等。有 next 时把它作为参数原样传回续读，其中已包含 taskId 和 turn。失败或中断时先核实已发生的操作，再决定是否重派。",
      annotations: { ...read, title: "Get a Turn Result" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["taskId"],
        properties: {
          taskId,
          turn: { ...turn, description: "回执中的 turn，省略时取最新一轮。" },
          waitMs: { type: "integer", minimum: 0, maximum: maxWaitMs, description: "省略时等到本轮结束或需要答复。0 立即返回当前状态，正数为最长等待毫秒数。" },
          offset,
        },
      },
    },
    {
      name: "worker_reply" as const,
      description: "先向用户展示待答项的权限选项、表单或链接，再按用户的决定答复。taskId、turn 和 requestId 从同一待答项复制。返回待答项所属轮次的回执，可用它收取那一轮的结果。",
      annotations: { ...dispatch, title: "Reply to a Worker Interaction" },
      inputSchema: {
        type: "object", additionalProperties: false, required: ["taskId", "turn", "requestId", "action"],
        properties: {
          taskId,
          turn: { ...turn, description: "待答项中的 turn。" },
          requestId: { type: "string", minLength: 1, description: "待答项中的 requestId。" },
          action: { type: "string", enum: [...replyActions], description: "权限请求用 select；表单或链接用 accept 接受、decline 拒绝；cancel 不作答，只取消本次交互。" },
          optionId: { type: "string", minLength: 1, description: "select 时传用户选中的 optionId，拒绝也选对应的拒绝选项。其他动作省略。" },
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
      description: "取消该任务执行中和排队的全部轮次。任务和已有结果保留，之后仍可追问。",
      annotations: { ...read, title: "Cancel Unfinished Turns", readOnlyHint: false, destructiveHint: true },
      inputSchema: { type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId } },
    },
  ];
}

export const pbotWorkerTools = buildPbotWorkerTools();
export const mcpWorkerToolNames = pbotWorkerTools.map(tool => tool.name);
export type McpWorkerToolName = typeof mcpWorkerToolNames[number];
