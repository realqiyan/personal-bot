import { requireThat } from "../../common/validation.js";
import type { MessageArchive } from "../../model/message.js";
import { threadLimits, type WorkspaceThreadQuery, type WorkspaceThreadView } from "../../model/search.js";
import { messageSessionSpan } from "../messages/message-index.js";
import { instant, projectMessages, type Bounds, type Exchange, type TimeWindow } from "../messages/message-window.js";

export function threadTurnChars(turn: Exchange, view: WorkspaceThreadView) {
  const inputs = turn.inputs.reduce((sum, input) => sum + input.length, 0);
  return inputs + (view === "turns" ? Math.min(turn.assistant?.length ?? 0, threadLimits.assistantChars) : 0);
}

/** Bind even a currently single branch to its observed tip. If a fork changes
 * the numbering, resolveBranch rejects a mismatched path instead of switching. */
export function branchPage(
  branch: Branch, { from, to }: TimeWindow, fromTurn: number, view: WorkspaceThreadView,
): WorkspaceThreadQuery {
  return {
    id: branch.ids.at(-1)!,
    ...(branch.number ? { branch: branch.number } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    fromTurn, view, expectedTurnId: branch.ids[fromTurn - 1]!,
  };
}

export function compact(text: string, limit: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

export interface Branch {
  number: number;
  ids: string[];
  from: string;
  to: string;
}

export interface Timeline {
  archive: MessageArchive;
  byId: Map<string, Exchange>;
  branches: Branch[];
  partialIds: Set<string>;
  title: string;
  span: ReturnType<typeof messageSessionSpan>;
  warnings: string[];
}

export function projectTimeline(source: MessageArchive, bounds: Bounds): Timeline {
  const { name, exchanges, warnings, partialIds } = projectMessages(source, bounds);
  const byId = new Map(exchanges.map(item => [item.id, item]));
  // A native entry has one predecessor. When a future fork is cut off, the remainder
  // can be both a prefix and a complete path. Only keep visible tips.
  const paths = new Map<string, string[]>();
  const internal = new Set<string>();
  const recorded = source.branches.filter(ids => ids.length);
  for (const path of recorded) {
    const ids = path.filter(id => byId.has(id));
    if (!ids.length) continue;
    paths.set(ids.at(-1)!, ids);
    for (let i = 0; i + 1 < ids.length; i++) internal.add(ids[i]!);
  }
  for (const id of internal) paths.delete(id);
  if (!recorded.length && exchanges.length) paths.set("", exchanges.map(item => item.id));
  const archive = { ...source, name, exchanges, branches: [...paths.values()] };
  const branches = archive.branches.map((ids, index) => {
    const { from, to } = messageSessionSpan(ids.map(id => byId.get(id)!));
    return { number: index + 1, ids, from, to };
  });
  const first = exchanges.find(item => item.inputs.some(Boolean))?.inputs.find(Boolean);
  return {
    archive, byId, branches, partialIds, warnings,
    title: name || compact(first || archive.id, 60),
    span: messageSessionSpan(exchanges),
  };
}

/** Both tools resolve a shared prefix identically. An orphan never inherits a sibling's context. */
export function resolveBranch(view: Timeline, anchor?: string, number?: number): Branch {
  if (anchor) requireThat(view.byId.has(anchor), "时间范围内没有指定轮次，请重新搜索。");
  if (number !== undefined) {
    const selected = view.branches[number - 1];
    requireThat(Number.isInteger(number) && selected, "没有指定分支，请核对时间范围和分支编号。");
    requireThat(!anchor || selected.ids.includes(anchor), "指定的轮次不在该分支中。请重新搜索并使用对应分支的 read 参数。");
    return selected;
  }
  const candidates = view.branches.filter(branch => !anchor || branch.ids.includes(anchor));
  candidates.sort((a, b) => instant(b.to) - instant(a.to) || b.ids.length - a.ids.length || a.number - b.number);
  if (candidates[0]) return candidates[0];
  requireThat(anchor, "时间范围内没有可读取的分支。");
  const { from, to } = view.byId.get(anchor)!;
  return { number: 0, ids: [anchor], from, to };
}
