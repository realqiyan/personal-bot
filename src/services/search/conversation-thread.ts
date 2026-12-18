import { realpathSync } from "node:fs";
import { join } from "node:path";
import { requireThat } from "../../common/validation.js";
import type { MessageArchive, MessageExchange } from "../../model/message.js";
import {
  threadLimits,
  threadViews,
  type ThreadBranchSummary,
  type ThreadTurn,
  type WorkspaceThreadQuery,
  type WorkspaceThreadResult,
  type WorkspaceThreadView,
} from "../../model/search.js";
import { messageSessionSpan, messageSessionTitle, orderedMessageExchanges } from "../messages/message-index.js";
import { buildExchangeLineLookup, locateMatchLine, parseExchangeNodeId } from "../messages/message-query.js";
import { workspaceMessageFiles } from "../messages/workspace-messages.js";

const maxAssistantCharsPerTurn = 3_000;
const workspaceMessagePath = (relPath: string) => `.pbot/messages/${relPath}`;

function compactPreview(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, Math.max(1, maxChars - 1)) + "…";
}

function fallbackSessionTitle(archive: MessageArchive, ordered: readonly (MessageExchange & { id: string })[]): string {
  const explicit = messageSessionTitle(archive);
  if (explicit) return explicit;
  for (const item of ordered) {
    const first = item.inputs.find(text => text.trim().length > 0);
    if (first) return compactPreview(first, 60);
  }
  return archive.id;
}

function branchSpanAndPreview(
  ids: readonly string[],
  byId: ReadonlyMap<string, MessageExchange & { id: string }>,
): { from: string; to: string; lastUserPreview: string } {
  const exchanges = ids.map(id => byId.get(id)).filter((item): item is MessageExchange & { id: string } => Boolean(item));
  const span = messageSessionSpan(exchanges);
  let lastUserPreview = "";
  for (let i = exchanges.length - 1; i >= 0; i--) {
    const ex = exchanges[i]!;
    const user = ex.inputs.filter(t => t.trim().length > 0).join(" ");
    if (user) {
      lastUserPreview = compactPreview(user, 100);
      break;
    }
  }
  if (!lastUserPreview) {
    const last = exchanges.at(-1);
    lastUserPreview = last?.assistant?.trim() ? `[助手续跑] ${compactPreview(last.assistant, 80)}` : "(无用户输入)";
  }
  return { from: span.from, to: span.to, lastUserPreview };
}

function sharedPrefixLength(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a[i] === b[i]) i++;
  return i;
}

/**
 * Read a conversation archive or exchange along its true branch timeline (`archive.branches`),
 * defaulting to forward-looking verification around an exchange anchor or user-only scanning.
 */
export function readWorkspaceThread(root: string, query: WorkspaceThreadQuery): WorkspaceThreadResult {
  const id = query.id?.trim();
  requireThat(Boolean(id), "请提供会话 ID（archiveId）或轮次 ID（exchangeId）。");

  const view: WorkspaceThreadView = query.view ?? "turns";
  requireThat((threadViews as readonly string[]).includes(view), `无效的 view：${view}（可选：turns、user_only）。`);

  const before = query.before ?? threadLimits.defaultBefore;
  const after = query.after ?? threadLimits.defaultAfter;
  requireThat(
    Number.isInteger(before) && before >= 0 && before <= threadLimits.maxBefore,
    `before 必须是 0–${threadLimits.maxBefore} 的整数。`,
  );
  requireThat(
    Number.isInteger(after) && after >= 0 && after <= threadLimits.maxAfter,
    `after 必须是 0–${threadLimits.maxAfter} 的整数。`,
  );

  const fromTurn = query.fromTurn ?? 1;
  requireThat(Number.isInteger(fromTurn) && fromTurn >= 1, "fromTurn 必须是大于等于 1 的整数。");

  const defaultLimit = view === "user_only" ? threadLimits.defaultUserOnlyTurns : threadLimits.defaultTurns;
  const limit = query.limit ?? defaultLimit;
  requireThat(
    Number.isInteger(limit) && limit >= 1 && limit <= threadLimits.maxTurns,
    `limit 必须是 1–${threadLimits.maxTurns} 的整数。`,
  );

  const realRoot = realpathSync(root);
  const files = workspaceMessageFiles(realRoot);
  const warnings: string[] = [];
  const legacyNotice = files.migrationNotice();
  if (legacyNotice) warnings.push(legacyNotice);

  const parsedExchange = parseExchangeNodeId(id);
  const archiveId = parsedExchange ? parsedExchange.archiveId : id;
  const located = files.readWithPath(archiveId);
  warnings.push(...files.warnings);
  requireThat(located, "对话或轮次不存在，请重新搜索。");

  const { archive, relPath } = located;
  const ordered = orderedMessageExchanges(archive);
  const byId = new Map(ordered.map(item => [item.id, item]));
  const anchorId = parsedExchange ? id : undefined;
  if (anchorId) {
    requireThat(byId.has(anchorId), "指定的对话轮次不存在，请重新搜索。");
  }

  const branches = archive.branches.filter(branch => branch.length > 0);
  const totalBranches = Math.max(1, branches.length);

  let selectedBranchNumber = 1;
  let selectedIds: readonly string[];
  let unbranched = false;

  if (branches.length === 0) {
    selectedIds = ordered.map(item => item.id);
    unbranched = true;
    if (query.branch !== undefined) {
      requireThat(query.branch === 1, "该对话仅包含 1 条顺序记录，branch 只能为 1。");
    }
  } else if (query.branch !== undefined) {
    requireThat(
      Number.isInteger(query.branch) && query.branch >= 1 && query.branch <= branches.length,
      `branch 必须是 1–${branches.length} 的整数。`,
    );
    selectedBranchNumber = query.branch;
    selectedIds = branches[query.branch - 1]!;
    if (anchorId) {
      requireThat(selectedIds.includes(anchorId), `指定的轮次不在分支 ${query.branch} 中。`);
    }
  } else if (anchorId) {
    const containing = branches
      .map((ids, idx) => ({ idx, ids, info: branchSpanAndPreview(ids, byId) }))
      .filter(entry => entry.ids.includes(anchorId));
    if (containing.length > 0) {
      containing.sort((a, b) => b.info.to.localeCompare(a.info.to) || b.ids.length - a.ids.length || a.idx - b.idx);
      const best = containing[0]!;
      selectedBranchNumber = best.idx + 1;
      selectedIds = best.ids;
    } else {
      // Orphan exchange not present in any recorded branch: isolate to the anchor itself instead of stitching sibling branches.
      selectedBranchNumber = 0;
      selectedIds = [anchorId];
      unbranched = true;
    }
  } else {
    const ranked = branches.map((ids, idx) => ({ idx, ids, info: branchSpanAndPreview(ids, byId) }));
    ranked.sort((a, b) => b.info.to.localeCompare(a.info.to) || b.ids.length - a.ids.length || a.idx - b.idx);
    const best = ranked[0]!;
    selectedBranchNumber = best.idx + 1;
    selectedIds = best.ids;
  }

  const branchTurns = selectedIds.length;
  let startIdx: number;
  let endIdx: number;
  if (anchorId) {
    const anchorIdx = selectedIds.indexOf(anchorId);
    requireThat(anchorIdx >= 0, "指定的对话轮次不存在，请重新搜索。");
    startIdx = Math.max(0, anchorIdx - before);
    endIdx = Math.min(branchTurns - 1, anchorIdx + after);
  } else {
    startIdx = Math.min(branchTurns, fromTurn - 1);
    endIdx = Math.min(branchTurns - 1, startIdx + limit - 1);
  }

  const lookup = buildExchangeLineLookup(join(files.directory, relPath));
  const turns: ThreadTurn[] = [];
  for (let i = startIdx; i <= endIdx; i++) {
    const turnId = selectedIds[i]!;
    const exchange = byId.get(turnId);
    if (!exchange) continue;
    const line = locateMatchLine(lookup, turnId, []);
    let assistant: string | undefined;
    let assistantTruncated = false;
    if (view === "turns" && exchange.assistant !== undefined) {
      if (exchange.assistant.length > maxAssistantCharsPerTurn) {
        assistant = exchange.assistant.slice(0, maxAssistantCharsPerTurn) + "…";
        assistantTruncated = true;
      } else {
        assistant = exchange.assistant;
      }
    }
    turns.push({
      id: turnId,
      turn: i + 1,
      from: exchange.from,
      to: exchange.to,
      completed: exchange.completed,
      ...(line !== undefined ? { line } : {}),
      ...(anchorId && turnId === anchorId ? { isAnchor: true } : {}),
      inputs: [...exchange.inputs],
      ...(assistant !== undefined ? { assistant } : {}),
      ...(assistantTruncated ? { assistantTruncated: true } : {}),
    });
  }

  let branchesSummary: ThreadBranchSummary[] | undefined;
  if (branches.length > 1) {
    branchesSummary = branches.map((ids, idx) => {
      const info = branchSpanAndPreview(ids, byId);
      const prefixLen = selectedBranchNumber > 0 && idx + 1 !== selectedBranchNumber
        ? sharedPrefixLength(selectedIds, ids)
        : 0;
      return {
        branch: idx + 1,
        turns: ids.length,
        from: info.from,
        to: info.to,
        ...(prefixLen > 0 ? { divergedAfterTurn: prefixLen } : {}),
        ...(anchorId ? { containsAnchor: ids.includes(anchorId) } : {}),
        lastUserPreview: info.lastUserPreview,
      };
    });
  }

  const sessionSpan = messageSessionSpan(ordered);
  const hasMoreBefore = startIdx > 0;
  const hasMoreAfter = branchTurns > 0 && endIdx < branchTurns - 1;

  return {
    id: archive.id,
    host: archive.host,
    path: workspaceMessagePath(relPath),
    title: fallbackSessionTitle(archive, ordered),
    from: sessionSpan.from,
    to: sessionSpan.to,
    view,
    branch: selectedBranchNumber,
    totalBranches,
    branchTurns,
    ...(unbranched ? { unbranched: true } : {}),
    hasMoreBefore,
    hasMoreAfter,
    ...(hasMoreAfter ? { nextTurn: endIdx + 2 } : {}),
    turns,
    ...(branchesSummary ? { branchesSummary } : {}),
    warnings: [...new Set(warnings)],
  };
}
