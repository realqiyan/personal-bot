import { requireThat } from "../../common/validation.js";
import type { MessageArchive, MessageExchange } from "../../model/message.js";
import { orderedMessageExchanges } from "./message-index.js";

/** Original YAML input positions for a cropped turn, kept out of stored archives. */
export type Exchange = MessageArchive["exchanges"][number] & { sourceInputIndices?: number[] };
export interface TimeWindow { from?: string; to?: string }
export interface Bounds { start: number; end: number }

export function timeBounds(window: TimeWindow): Bounds {
  const start = window.from === undefined ? -Infinity : Date.parse(window.from);
  const end = window.to === undefined ? Infinity : Date.parse(window.to);
  requireThat(start <= end, "时间范围无效：请使用 ISO 日期或时间，且 from 不晚于 to。");
  return { start, end };
}

export function instant(time: string): number {
  const ms = Date.parse(time);
  return Number.isFinite(ms) ? ms : -Infinity;
}

export function inputTime(item: MessageExchange, index: number): string {
  return item.inputTimes?.[index] ?? (index === 0 ? item.from : "");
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
  const sourceInputIndices: number[] = [];
  for (const [index, input] of item.inputs.entries()) {
    const time = inputTime(item, index);
    if (time ? inside(time) : whole) {
      inputs.push(input);
      sourceInputIndices.push(index);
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
    sourceInputIndices,
    ...(answer ? { assistant: item.assistant } : {}),
    from: times[0]!,
    to: times.at(-1)!,
    completed: answer && item.completed,
  };
}

/** Project once so browsing, scoring and citations see the same utterances. */
export function projectMessages(source: MessageArchive, bounds: Bounds) {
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
  // Session names have no event time. A later rename must not appear in a historical view.
  const name = bounds.start === -Infinity && bounds.end === Infinity ? source.name.trim() : "";
  return { exchanges, name, partialIds, warnings: [...warnings] };
}
