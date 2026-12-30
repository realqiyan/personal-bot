import { object } from "../../common/json.js";
import { isOneOf, requireThat } from "../../common/validation.js";
import { isAcpElicitationValue, type AcpElicitationContent } from "../../model/acp.js";
import { workerWorkspace } from "../../services/workspace/worker-templates.js";
import { booleanArgument, integerArgument, stringArgument } from "./tool-arguments.js";
import {
  listKinds, maxWaitMs, replyActions, workerListLimit, workerListMax, type McpWorkerToolName,
} from "./worker-tools.js";

type Args = Record<string, unknown>;

function only(args: Args, fields: string[]) {
  const extra = Object.keys(args).find(key => args[key] !== undefined && !fields.includes(key));
  requireThat(extra === undefined, `此操作只接受 ${fields.join(", ")}，收到 ${extra}。`);
}

function replyArgument(args: Args) {
  const requestId = stringArgument(args, "requestId", true);
  const action = stringArgument(args, "action", true);
  requireThat(isOneOf(action, replyActions), `action 必须是 ${replyActions.join(", ")} 之一。`);
  const optionId = stringArgument(args, "optionId");
  if (action === "select") requireThat(optionId, "选择权限必须指定 optionId。");
  else requireThat(optionId === undefined, "只有 select 可用 optionId。");
  const content = args.content;
  if (content !== undefined) {
    requireThat(action === "accept" && object(content), "只有接受表单时可传入 content 对象。");
    for (const [field, value] of Object.entries(content)) {
      requireThat(isAcpElicitationValue(value), `content.${field} 必须是字符串、数字、布尔值或字符串数组。`);
    }
  }
  return {
    requestId, action, ...(optionId ? { optionId } : {}),
    ...(content !== undefined ? { content: content as AcpElicitationContent } : {}),
  };
}

function sendArgument(args: Args) {
  const message = stringArgument(args, "message", true);
  const taskId = stringArgument(args, "taskId");
  const templateId = stringArgument(args, "templateId");
  const backend = stringArgument(args, "backend");
  if (taskId) {
    only(args, ["taskId", "message"]);
    return { taskId, message };
  }
  requireThat(templateId || backend, "新任务需要 templateId 或 backend，追问需要 taskId。");
  return { templateId, backend, message };
}

function listArgument(args: Args) {
  const taskId = stringArgument(args, "taskId");
  const kind = stringArgument(args, "kind") ?? (taskId ? "tasks" : "overview");
  requireThat(isOneOf(kind, listKinds), `kind 必须是 ${listKinds.join(", ")} 之一。`);
  if (kind === "models") {
    only(args, ["kind", "backend", "model", "workspace"]);
    return { kind, backend: stringArgument(args, "backend", true), model: stringArgument(args, "model") } as const;
  }
  if (taskId) {
    requireThat(kind === "tasks", "taskId 只能用于 tasks。");
    only(args, ["taskId", "kind", "workspace"]);
    return { kind, taskId } as const;
  }
  only(args, kind === "tasks" || kind === "overview" ? ["kind", "activeOnly", "limit", "offset", "workspace"] : ["kind", "workspace"]);
  return {
    kind,
    activeOnly: booleanArgument(args, "activeOnly") ?? false,
    limit: integerArgument(args, "limit", 1, workerListMax) ?? workerListLimit,
    offset: integerArgument(args, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0,
  } as const;
}

export function parseWorkerCall(name: McpWorkerToolName, args: Args, base = process.cwd()) {
  for (const [key, value] of Object.entries(args)) {
    requireThat(value !== null, `参数 ${key} 不能为 null。`);
    if (typeof value === "string") requireThat(value.trim() && !value.includes("\0"), `参数 ${key} 不能为空白或含空字符。`);
  }
  const path = stringArgument(args, "workspace");
  const workspace = path ? workerWorkspace(base, path) : undefined;
  switch (name) {
    case "worker_send": return { name, workspace, ...sendArgument(args) } as const;
    case "worker_list": return { name, workspace, ...listArgument(args) } as const;
    case "worker_result": {
      const turn = integerArgument(args, "turn", 1, Number.MAX_SAFE_INTEGER);
      const offset = integerArgument(args, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
      requireThat(!offset || turn, "翻页需要原任务的 turn。请将 next 原样传回。");
      return { name, taskId: stringArgument(args, "taskId", true), turn, offset,
        waitMs: integerArgument(args, "waitMs", 0, maxWaitMs) ?? Infinity } as const;
    }
    case "worker_reply": {
      const turn = integerArgument(args, "turn", 1, Number.MAX_SAFE_INTEGER);
      requireThat(turn, "请指定待答请求的 turn。");
      return { name, taskId: stringArgument(args, "taskId", true), turn, reply: replyArgument(args) } as const;
    }
    case "worker_cancel": return { name, taskId: stringArgument(args, "taskId", true) } as const;
  }
}

export type WorkerCall = ReturnType<typeof parseWorkerCall>;
