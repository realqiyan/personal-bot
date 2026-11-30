import { isHistoryIdentifier, requireThat } from "../../common/validation.js";
import { historyPageLimits } from "../../model/history.js";
import { readWorkspaceHistory, searchWorkspaceHistory } from "../../services/history/history-query.js";
import { integerArgument, maxOffset, stringArgument } from "./tool-contract.js";

export function callHistoryTool(name: "history_search" | "history_read", root: string, args: Record<string, unknown>) {
  const host = stringArgument(args, "host");
  if (host !== undefined) requireThat(isHistoryIdentifier(host), "无效的 host 来源：" + host);
  const offset = integerArgument(args, "offset", 0, maxOffset) ?? 0;
  if (name === "history_read") {
    const id = stringArgument(args, "id", true);
    const limit = integerArgument(args, "limit", 1, historyPageLimits.read.max) ?? historyPageLimits.read.default;
    const childrenOffset = integerArgument(args, "childrenOffset", 0, maxOffset) ?? 0;
    return { node: readWorkspaceHistory(root, id, offset, limit, childrenOffset, host) };
  }
  const dimension = stringArgument(args, "dimension");
  if (dimension !== undefined) requireThat(isHistoryIdentifier(dimension), "无效的 dimension：" + dimension);
  const query = stringArgument(args, "query");
  const sessionId = stringArgument(args, "sessionId");
  const from = stringArgument(args, "from");
  const to = stringArgument(args, "to");
  const limit = integerArgument(args, "limit", 1, historyPageLimits.search.max) ?? historyPageLimits.search.default;
  return searchWorkspaceHistory(root, {
    ...(host ? { host } : {}),
    ...(dimension ? { dimension } : {}),
    ...(query ? { query } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    offset,
    limit,
  });
}
