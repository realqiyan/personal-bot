import { isMessageIdentifier, isOneOf, messageIdentifierPattern, requireThat } from "../../common/validation.js";
import { searchGroupLimits, searchScopes, threadLimits, threadViews } from "../../model/search.js";
import { readWorkspaceThread } from "../../services/search/conversation-thread.js";
import { executeSearch } from "../../tools/search/actions.js";
import { searchDescription, searchFields, threadDescription, threadFields } from "../../tools/search/descriptions.js";
import { booleanArgument, integerArgument, stringArgument, workspaceProperty } from "./tool-arguments.js";

export const searchSummary = "续做项目或查证以往决定时用 workspace_search 检索文档和历史对话，workspace_thread 回读对话原文。";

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

function optionalTrimmedString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  requireThat(typeof value === "string", `参数 ${key} 必须是字符串。`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function callWorkspaceSearchTool(
  root: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const query = optionalTrimmedString(args, "query");
  const scope = stringArgument(args, "scope");
  if (scope !== undefined) requireThat(isOneOf(scope, searchScopes), `无效的 scope：${scope}（可选：${searchScopes.join("、")}）。`);
  const pathPrefix = optionalTrimmedString(args, "pathPrefix");
  const host = stringArgument(args, "host");
  if (host !== undefined) requireThat(isMessageIdentifier(host), `无效的 host：${host}（以小写字母或数字开头，仅允许小写字母、数字和连字符，最多 64 字符）。`);
  const from = stringArgument(args, "from");
  const to = stringArgument(args, "to");
  const sessionOffset = integerArgument(args, "sessionOffset", 0, Number.MAX_SAFE_INTEGER);
  const exact = booleanArgument(args, "exact");
  const full = booleanArgument(args, "full");
  const limit = integerArgument(args, "limit", 1, searchGroupLimits.max);

  const result = await executeSearch(
    root,
    {
      ...(full ? { full } : {}),
      ...(query ? { query } : {}),
      ...(scope ? { scope } : {}),
      ...(pathPrefix ? { pathPrefix } : {}),
      ...(host ? { host } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(sessionOffset !== undefined ? { sessionOffset } : {}),
      ...(exact !== undefined ? { exact } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
    signal,
  );
  if (args.workspace) {
    for (const item of result.conversations.items) {
      for (const timeline of item.timelines) Object.assign(timeline.read, { workspace: root });
    }
  }
  return result;
}

export function callWorkspaceThreadTool(
  root: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const id = stringArgument(args, "id", true);
  const from = stringArgument(args, "from");
  const to = stringArgument(args, "to");
  const view = stringArgument(args, "view");
  if (view !== undefined) requireThat(isOneOf(view, threadViews), `无效的 view：${view}（可选：${threadViews.join("、")}）。`);
  const branch = integerArgument(args, "branch", 1, Number.MAX_SAFE_INTEGER);
  const before = integerArgument(args, "before", 0, threadLimits.maxBefore);
  const after = integerArgument(args, "after", 0, threadLimits.maxAfter);
  const expectedTurnId = stringArgument(args, "expectedTurnId");
  const fromTurn = integerArgument(args, "fromTurn", 1, Number.MAX_SAFE_INTEGER);
  const limit = integerArgument(args, "limit", 1, threadLimits.maxTurns);

  const result = readWorkspaceThread(root, {
    id,
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(view ? { view } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(expectedTurnId ? { expectedTurnId } : {}),
    ...(fromTurn !== undefined ? { fromTurn } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  if (args.workspace && result.next) Object.assign(result.next, { workspace: root });
  return result;
}
