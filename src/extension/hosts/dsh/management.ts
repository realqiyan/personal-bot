import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Context } from "@deepseek-ai/cordis";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import type {} from "@deepseek-ai/dsh-typert-registry";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { Static } from "typebox";
import { json, type Json } from "../../../common/json.js";
import { messageIdentifierPattern, requireThat } from "../../../common/validation.js";
import { schema } from "../../../common/schema.js";
import { searchStatus } from "../../../services/search/setup.js";
import { publicWorkspaceConfig } from "../../../services/workspace/workspace-config.js";
import { packageVersion } from "../../../common/version.js";
import { messagePageLimits, type MessageHost, type MessageQuery } from "../../../model/message.js";
import { inspectWorkspaceMessages } from "../../../services/messages/message-migrate.js";
import { readWorkspaceMessages, searchWorkspaceMessages } from "../../../services/messages/message-query.js";
import { inputObject, need, nullable, pick } from "../../../tools/input.js";
import * as Type from "../../../tools/typebox.js";
import { pbotReadRemote } from "../../../ui/dsh/remote.js";
import type { DshWorkspaces, DshWorkspace } from "./workspace.js";

const requestSchema = Type.Object({ parentSessionId: Type.String({ minLength: 1 }), input: Type.Optional(Type.Unknown()) }, { additionalProperties: false });
const validRequest = schema(requestSchema);

const dshMessageParameters = Type.Object({
  action: Type.Union([Type.Literal("search"), Type.Literal("read")]),
  host: nullable(Type.String({ pattern: messageIdentifierPattern.source })),
  query: nullable(Type.String()),
  sessionId: nullable(Type.String()),
  from: nullable(Type.String()),
  to: nullable(Type.String()),
  id: nullable(Type.String()),
  offset: nullable(Type.Integer({ minimum: 0 })),
  limit: nullable(Type.Integer({ minimum: 1, maximum: messagePageLimits.read.max })),
  childrenOffset: nullable(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false });
const validDshMessage = schema(dshMessageParameters);

function executeDshMessages(root: string, value: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  const args = inputObject(value, validDshMessage, "消息查询参数格式无效");
  if (args.action === "search") {
    const limit = args.limit === undefined ? messagePageLimits.search.default : args.limit as number;
    requireThat(limit <= messagePageLimits.search.max, `search 的 limit 最多 ${messagePageLimits.search.max}。`);
    const query = pick(args, ["host", "query", "sessionId", "from", "to", "offset", "limit"]) as MessageQuery;
    return searchWorkspaceMessages(root, query);
  }
  const id = need("read", args, "id") as string;
  const node = readWorkspaceMessages(
    root,
    id,
    args.offset as number | undefined,
    args.limit as number | undefined,
    args.childrenOffset as number | undefined,
    args.host as MessageHost | undefined,
  );
  return { node, warnings: node.warnings };
}

export function dshStatus(workspace: DshWorkspace): Json {
  workspace.check();
  return json({
    host: "dsh",
    release: packageVersion,
    enabled: true,
    state: "running",
    workspaceRoot: workspace.root,
    sessionId: workspace.agent.id,
    model: workspace.agent.model.current() ?? null,
    search: workspace.features.search ? searchStatus(workspace.root) : null,
    recording: workspace.features.messages,
    messages: inspectWorkspaceMessages(workspace.root),
  });
}

/** Status remains available when this workspace has not opted in. */
export async function dshWorkspaceStatus(workspaces: DshWorkspaces, agent: Agent): Promise<Json> {
  const { root, configuration } = await workspaces.configuration(agent);
  if (!configuration.enabled) {
    return json({
      host: "dsh",
      release: packageVersion,
      enabled: false,
      state: configuration.error ? "error" : "disabled",
      nextStep: configuration.error ? configuration.error : "/pbot init",
      workspaceRoot: root,
      sessionId: agent.id,
      configuration: publicWorkspaceConfig(configuration),
      model: agent.model.current() ?? null,
    });
  }
  return json({ ...dshStatus(await workspaces.get(agent)) as Record<string, Json>, configuration: publicWorkspaceConfig(configuration) });
}

/** Native Remote owns transport and access checks. These workspace reads do not admit or cancel execution. */
export class PbotManagement extends TypertRemoteService {
  constructor(ctx: Context, private readonly workspaces: DshWorkspaces) { super(ctx, "pbotManagement", { namespace: "pbot" }); }

  private parent(request: Json, signal: AbortSignal) {
    signal.throwIfAborted(); requireThat(validRequest(request), "管理查询参数无效。");
    const args = request as Static<typeof requestSchema>;
    const agent = this.ctx.agents.get(SessionId(args.parentSessionId));
    requireThat(agent, "父会话未加载或已关闭，请在原生会话页面重新打开。");
    return { agent, input: args.input };
  }

  private async workspace(request: Json, signal: AbortSignal) {
    const { agent, input } = this.parent(request, signal);
    const workspace = await this.workspaces.get(agent);
    signal.throwIfAborted(); workspace.check();
    return { workspace, input, signal: AbortSignal.any([signal, workspace.lifetime.signal]) };
  }

  @Remote
  async snapshot(request: Json, signal: AbortSignal): Promise<Json> {
    const { agent, input } = this.parent(request, signal);
    requireThat(input === undefined, "工作区状态查询不接受额外参数。");
    const status = await dshWorkspaceStatus(this.workspaces, agent);
    signal.throwIfAborted(); return status;
  }

  @Remote
  async messages(request: Json, signal: AbortSignal): Promise<Json> {
    const current = await this.workspace(request, signal), { workspace, input } = current;
    requireThat(workspace.features.search, "当前工作区已停用工作区搜索（features.search: false）。");
    const result = executeDshMessages(workspace.root, input, current.signal);
    workspace.check(); current.signal.throwIfAborted(); return json(result);
  }
}

declare module "@deepseek-ai/cordis" { interface Context { pbotManagement: PbotManagement } }

export function registerDshManagement(ctx: Context, workspaces: DshWorkspaces) {
  ctx.typert.register({
    package: pbotReadRemote.package, face: "host", schemas: [],
    model: { services: [], events: [], objects: [] }, invocations: pbotReadRemote.descriptors,
  });
  return new PbotManagement(ctx, workspaces);
}
