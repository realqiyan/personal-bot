import { requireThat } from "../../common/validation.js";
import type { MessageArchive, MessageExchange } from "../../model/message.js";
import type { WorkspaceThreadQuery, WorkspaceThreadView } from "../../model/search.js";
import { messageSessionSpan, orderedMessageExchanges } from "../messages/message-index.js";

export type Exchange = MessageArchive["exchanges"][number];
export interface TimeWindow { from?: string; to?: string }
export interface Bounds { start: number; end: number }

export function timeBounds(window: TimeWindow): Bounds {
  const start = window.from === undefined ? -Infinity : Date.parse(window.from);
  const end = window.to === undefined ? Infinity : Date.parse(window.to);
  requireThat(start <= end, "时间范围无效：请使用 ISO 日期或时间，且 from 不晚于 to。");
  return { start, end };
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

export function instant(time: string): number {
  const ms = Date.parse(time);
  return Number.isFinite(ms) ? ms : -Infinity;
}

export function inputTime(item: MessageExchange, index: number): string {
  return item.inputTimes?.[index] ?? (index === 0 ? item.from : "");
}

export function compact(text: string, limit: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

/** An embedding represents a whole exchange. A partial window must search its visible text only. */
export function withinWindow(item: TimeWindow, bounds: Bounds): boolean {
  if (bounds.start === -Infinity && bounds.end === Infinity) return true;
  const start = Date.parse(item.from ?? "");
  const end = Date.parse(item.to ?? "");
  return bounds.start <= start && start <= end && end <= bounds.end;
}

// Project before scoring, branching, computing metadata or rendering. A user intervention
// and the eventual assistant reply can fall on different sides of a time boundary.
function projectExchange(item: Exchange, bounds: Bounds): Exchange | undefined {
  if (bounds.start === -Infinity && bounds.end === Infinity) return item;
  const inside = (time: string) => {
    const ms = Date.parse(time);
    return bounds.start <= ms && ms <= bounds.end;
  };
  const whole = withinWindow(item, bounds);
  const inputs: string[] = [];
  const inputTimes: string[] = [];
  for (const [index, input] of item.inputs.entries()) {
    const time = inputTime(item, index);
    if (time ? inside(time) : whole) {
      inputs.push(input);
      inputTimes.push(time);
    }
  }
  const answer = item.assistant !== undefined && inside(item.to);
  if (!inputs.length && !answer) return undefined;
  if (whole && inputs.length === item.inputs.length) return item;
  const times = inputTimes.filter(Boolean);
  if (answer) times.push(item.to);
  times.sort((a, b) => instant(a) - instant(b));
  return {
    id: item.id,
    entryIds: item.entryIds,
    inputs,
    inputTimes,
    ...(answer ? { assistant: item.assistant } : {}),
    from: times[0]!,
    to: times.at(-1)!,
    completed: answer && item.completed,
  };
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
  const exchanges: Exchange[] = [];
  const partialIds = new Set<string>();
  const warnings = new Set<string>();
  for (const exchange of orderedMessageExchanges(source)) {
    const visible = projectExchange(exchange, bounds);
    if (!visible) continue;
    exchanges.push(visible);
    if (visible.inputs.length !== exchange.inputs.length || visible.assistant !== exchange.assistant) {
      partialIds.add(visible.id);
      if (exchange.inputs.some((_, i) => !inputTime(exchange, i))) {
        warnings.add("部分输入缺少单独的时间，跨越时间边界的问答仅显示可定位的内容。");
      }
    }
  }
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
  // Session names have no event time. A later rename must not appear in a historical view.
  const name = bounds.start === -Infinity && bounds.end === Infinity ? source.name.trim() : "";
  const archive = { ...source, name, exchanges, branches: [...paths.values()] };
  const branches = archive.branches.map((ids, index) => {
    const { from, to } = messageSessionSpan(ids.map(id => byId.get(id)!));
    return { number: index + 1, ids, from, to };
  });
  const first = exchanges.find(item => item.inputs.some(Boolean))?.inputs.find(Boolean);
  return {
    archive, byId, branches, partialIds, warnings: [...warnings],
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
