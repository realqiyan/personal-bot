import { realpathSync } from "node:fs";
import { join } from "node:path";
import { requireThat } from "../../common/validation.js";
import {
  threadLimits, threadViews, type ThreadTurn, type WorkspaceThreadQuery, type WorkspaceThreadResult,
} from "../../model/search.js";
import { buildExchangeLineLookup, parseExchangeNodeId } from "../messages/message-query.js";
import { workspaceMessageFiles } from "../messages/workspace-messages.js";
import { timeBounds } from "../messages/message-window.js";
import { branchPage, compact, projectTimeline, resolveBranch, type Branch, type Timeline } from "./conversation-timeline.js";

const maxAssistantCharsPerTurn = 3_000;
const pageCharacterBudget = 24_000;

function branchPreview(branch: Branch, view: Timeline): string {
  for (let i = branch.ids.length - 1; i >= 0; i--) {
    const input = view.byId.get(branch.ids[i]!)!.inputs.findLast(text => text.trim());
    if (input) return compact(input, 100);
  }
  return "";
}

function sharedPrefixLength(a: readonly string[], b: readonly string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

export function readWorkspaceThread(root: string, query: WorkspaceThreadQuery): WorkspaceThreadResult {
  const id = query.id?.trim();
  requireThat(Boolean(id), "请提供会话 ID 或轮次 ID。");
  const view = query.view ?? "turns";
  requireThat(threadViews.includes(view), "无效的 view。");
  const before = query.before ?? threadLimits.defaultBefore;
  const after = query.after ?? threadLimits.defaultAfter;
  const fromTurn = query.fromTurn ?? 1;
  const limit = query.limit ?? (view === "user_only" ? threadLimits.defaultUserOnlyTurns : threadLimits.defaultTurns);
  requireThat(Number.isInteger(before) && before >= 0 && before <= threadLimits.maxBefore, "before 超出范围。");
  requireThat(Number.isInteger(after) && after >= 0 && after <= threadLimits.maxAfter, "after 超出范围。");
  requireThat(Number.isSafeInteger(fromTurn) && fromTurn >= 1, "fromTurn 必须是正整数。");
  requireThat(Number.isInteger(limit) && limit >= 1 && limit <= threadLimits.maxTurns, "limit 超出范围。");

  const bounds = timeBounds(query);
  const parsed = parseExchangeNodeId(id);
  const anchor = parsed ? id : undefined;
  const anchored = !!anchor && query.fromTurn === undefined;
  if (anchored) {
    requireThat(query.limit === undefined, "用轮次 ID 分页时请指定 fromTurn（CLI 用 --from-turn）。看前后文时请去掉 limit。");
  } else {
    requireThat(query.before === undefined && query.after === undefined, "看前后文请用轮次 ID 和 before、after。分页时请去掉 before、after。");
  }

  const files = workspaceMessageFiles(realpathSync(root));
  const located = files.readWithPath(parsed?.archiveId ?? id);
  requireThat(located, "对话或轮次不存在，请重新搜索。");
  const timeline = projectTimeline(located.archive, bounds);
  const selected = resolveBranch(timeline, anchor, query.branch);
  const { archive, branches, byId, title } = timeline;
  const branchTurns = selected.ids.length;
  const position = anchor ? selected.ids.indexOf(anchor) : -1;
  const start = anchored ? Math.max(0, position - before) : Math.min(branchTurns, fromTurn - 1);
  if (query.expectedTurnId !== undefined) {
    requireThat(query.fromTurn !== undefined && selected.ids[start] === query.expectedTurnId,
      "续读位置已变化，请重新搜索。手动跳页时请省略 expectedTurnId。");
  }
  let end = Math.min(branchTurns, anchored ? position + after + 1 : start + limit);
  if (!anchored) {
    // Page only at turn boundaries. Even an unusually long first input must be readable.
    let remaining = pageCharacterBudget;
    for (let index = start; index < end; index++) {
      const exchange = byId.get(selected.ids[index]!)!;
      remaining -= exchange.inputs.reduce((sum, input) => sum + input.length, 0);
      if (view === "turns") remaining -= Math.min(exchange.assistant?.length ?? 0, maxAssistantCharsPerTurn);
      if (index > start && remaining < 0) { end = index; break; }
    }
  }
  const lookup = buildExchangeLineLookup(join(files.directory, located.relPath));
  const turns: ThreadTurn[] = selected.ids.slice(start, end).map((turnId, index) => {
    const exchange = byId.get(turnId)!;
    const line = lookup?.byExchangeId.get(turnId)?.start;
    const assistant = view === "turns" ? exchange.assistant : undefined;
    return {
      id: turnId,
      turn: start + index + 1,
      from: exchange.from,
      to: exchange.to,
      completed: exchange.completed,
      ...(line !== undefined ? { line } : {}),
      ...(anchored && turnId === anchor ? { isAnchor: true } : {}),
      inputs: exchange.inputs,
      ...(exchange.inputTimes ? { inputTimes: exchange.inputTimes } : {}),
      ...(assistant !== undefined ? { assistant: assistant.slice(0, maxAssistantCharsPerTurn) } : {}),
      ...(assistant && assistant.length > maxAssistantCharsPerTurn ? { assistantTruncated: true } : {}),
    };
  });
  const branchesSummary = branches.map(branch => {
    const shared = sharedPrefixLength(selected.ids, branch.ids);
    return {
      branch: branch.number,
      turns: branch.ids.length,
      from: branch.from,
      to: branch.to,
      ...(shared && branch !== selected ? { divergedAfterTurn: shared } : {}),
      ...(anchor ? { containsAnchor: branch.ids.includes(anchor) } : {}),
      lastUserPreview: branchPreview(branch, timeline),
    };
  });
  const notice = files.migrationNotice();
  return {
    id: archive.id,
    host: archive.host,
    path: ".pbot/messages/" + located.relPath,
    title,
    from: selected.from,
    to: selected.to,
    view,
    branch: selected.number,
    totalBranches: branches.length,
    branchTurns,
    ...(!selected.number ? { unbranched: true } : {}),
    hasMoreBefore: start > 0,
    hasMoreAfter: end < branchTurns,
    ...(end < branchTurns ? { next: { ...branchPage(selected, query, end + 1, view), limit } } : {}),
    turns,
    ...(branches.length > 1 || !selected.number ? { branchesSummary } : {}),
    warnings: [...new Set([...(notice ? [notice] : []), ...files.warnings, ...timeline.warnings])],
  };
}
