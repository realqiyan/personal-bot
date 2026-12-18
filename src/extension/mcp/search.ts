import { isMessageIdentifier, isOneOf, requireThat } from "../../common/validation.js";
import { searchModes, searchPageLimits, searchScopes } from "../../model/search.js";
import { searchWorkspace } from "../../services/search/workspace-search.js";
import { integerArgument, maxOffset, stringArgument } from "./tool-contract.js";

function optionalQueryArgument(args: Record<string, unknown>): string | undefined {
  const value = args.query;
  if (value === undefined || value === null) return undefined;
  requireThat(typeof value === "string", "参数 query 必须是字符串。");
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function callWorkspaceSearchTool(
  root: string,
  args: Record<string, unknown>,
  includeMessages: boolean,
  signal?: AbortSignal,
) {
  const query = optionalQueryArgument(args);
  const scope = stringArgument(args, "scope");
  if (scope !== undefined) requireThat(isOneOf(scope, searchScopes), `无效的 scope：${scope}（可选：${searchScopes.join("、")}）。`);
  const mode = stringArgument(args, "mode");
  if (mode !== undefined) requireThat(isOneOf(mode, searchModes), `无效的 mode：${mode}（可选：${searchModes.join("、")}）。`);
  const pathPrefix = stringArgument(args, "pathPrefix");
  const host = stringArgument(args, "host");
  if (host !== undefined) requireThat(isMessageIdentifier(host), `无效的 host：${host}（仅允许字母、数字、点、下划线和连字符）。`);
  const sessionId = stringArgument(args, "sessionId");
  const from = stringArgument(args, "from");
  const to = stringArgument(args, "to");
  const offset = integerArgument(args, "offset", 0, maxOffset) ?? 0;
  const limit = integerArgument(args, "limit", 1, searchPageLimits.max) ?? searchPageLimits.default;

  return searchWorkspace(
    root,
    {
      ...(query ? { query } : {}),
      ...(scope ? { scope } : {}),
      ...(mode ? { mode } : {}),
      ...(pathPrefix ? { pathPrefix } : {}),
      ...(host ? { host } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      offset,
      limit,
    },
    { includeMessages, ...(signal ? { signal } : {}) },
  );
}
