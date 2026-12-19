import { isMessageIdentifier, isOneOf, requireThat } from "../../common/validation.js";
import { searchGroupLimits, searchScopes, threadLimits, threadViews } from "../../model/search.js";
import { readWorkspaceThread } from "../../services/search/conversation-thread.js";
import { searchWorkspace } from "../../services/search/workspace-search.js";
import { booleanArgument, integerArgument, stringArgument } from "./tool-contract.js";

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
  includeMessages: boolean,
  signal?: AbortSignal,
) {
  const query = optionalTrimmedString(args, "query");
  const scope = stringArgument(args, "scope");
  if (scope !== undefined) requireThat(isOneOf(scope, searchScopes), `无效的 scope：${scope}（可选：${searchScopes.join("、")}）。`);
  const pathPrefix = optionalTrimmedString(args, "pathPrefix");
  const host = stringArgument(args, "host");
  if (host !== undefined) requireThat(isMessageIdentifier(host), `无效的 host：${host}（仅允许字母、数字、点、下划线和连字符）。`);
  const from = stringArgument(args, "from");
  const to = stringArgument(args, "to");
  const sessionOffset = integerArgument(args, "sessionOffset", 0, Number.MAX_SAFE_INTEGER);
  const exact = booleanArgument(args, "exact");
  const limit = integerArgument(args, "limit", 1, searchGroupLimits.max);

  const result = await searchWorkspace(
    root,
    {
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
    { includeMessages, ...(signal ? { signal } : {}) },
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
  includeMessages: boolean,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  requireThat(includeMessages, "当前工作区已停用消息归档功能（features.messages: false）。");
  const id = stringArgument(args, "id", true);
  const from = stringArgument(args, "from");
  const to = stringArgument(args, "to");
  const view = stringArgument(args, "view");
  if (view !== undefined) requireThat(isOneOf(view, threadViews), `无效的 view：${view}（可选：${threadViews.join("、")}）。`);
  const branch = integerArgument(args, "branch", 1, Number.MAX_SAFE_INTEGER);
  const before = integerArgument(args, "before", 0, threadLimits.maxBefore);
  const after = integerArgument(args, "after", 0, threadLimits.maxAfter);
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
    ...(fromTurn !== undefined ? { fromTurn } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  if (args.workspace && result.next) Object.assign(result.next, { workspace: root });
  return result;
}
