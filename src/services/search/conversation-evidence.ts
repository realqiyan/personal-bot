import type {
  ConversationSearchHit, ConversationTimeline, MessageBackendCandidate, TimelinePreview,
} from "../../model/search.js";
import { messageSessionSpan } from "../messages/message-index.js";
import { buildExchangeLineLookup, locateMatchLine } from "../messages/message-query.js";
import { inputTime, instant, type Exchange, type TimeWindow } from "../messages/message-window.js";
import { branchPage, resolveBranch, type Branch, type Timeline } from "./conversation-timeline.js";

const maxAnchors = 3;
const maxTurns = 8;

const latestActivity = (item: Exchange) => instant(messageSessionSpan([item]).to);

export interface RankedSession {
  timeline: Timeline;
  path: string;
  matches: Map<string, MessageBackendCandidate>;
  score: number;
  latest: number;
  latestUser: number;
}

export function rankSession(
  timeline: Timeline, path: string, candidates: MessageBackendCandidate[], browsing: boolean,
): RankedSession | undefined {
  const matches = new Map<string, MessageBackendCandidate>();
  let top = 0, latest = -Infinity, latestUser = -Infinity;
  for (const match of candidates) {
    const exchange = timeline.byId.get(match.exchangeId);
    if (!exchange || (matches.get(match.exchangeId)?.score ?? -Infinity) >= match.score) continue;
    matches.set(match.exchangeId, match);
    top = Math.max(top, match.score);
    const user = instant(match.userTime ?? "");
    latestUser = Math.max(latestUser, user);
    latest = Math.max(latest, match.speaker === "user" ? user : latestActivity(exchange));
  }
  if (!browsing && !matches.size) return undefined;
  return { timeline, path, matches, score: top, latest: browsing ? instant(timeline.span.to) : latest, latestUser };
}

const newest = (a: RankedSession, b: RankedSession) =>
  b.latest - a.latest || b.score - a.score || a.path.localeCompare(b.path);

/** Interleave two complete queues before paging. The same session never consumes two slots. */
export function pageSessions(sessions: RankedSession[], offset: number, limit: number, chronological: boolean): RankedSession[] {
  if (chronological) return sessions.sort(newest).slice(offset, offset + limit);
  const byScore = [...sessions].sort((a, b) => b.score - a.score || newest(a, b));
  const byUser = sessions.filter(item => Number.isFinite(item.latestUser)).sort((a, b) => b.latestUser - a.latestUser || newest(a, b));
  const selected = new Set<RankedSession>();
  let relevant = 0, recent = 0;
  while (selected.size < Math.min(sessions.length, offset + limit)) {
    while (recent < byUser.length && selected.has(byUser[recent]!)) recent++;
    while (relevant < byScore.length && selected.has(byScore[relevant]!)) relevant++;
    const takeRecent = selected.size % 3 === 0 && recent < byUser.length;
    selected.add(takeRecent ? byUser[recent++]! : byScore[relevant++]!);
  }
  return [...selected].slice(offset).sort(newest);
}

function anchors(session: RankedSession): Exchange[] {
  const { timeline, matches } = session;
  const all = timeline.archive.exchanges;
  if (!matches.size) {
    return [all.reduce((a, b) => latestActivity(b) >= latestActivity(a) ? b : a)];
  }
  const found = all.filter(item => matches.has(item.id));
  const score = (item: Exchange) => matches.get(item.id)!.score;
  const user = (item: Exchange) => instant(matches.get(item.id)!.userTime ?? "");
  const latestUser = found.filter(item => Number.isFinite(user(item))).sort((a, b) => user(b) - user(a))[0];
  const best = [...found].sort((a, b) => score(b) - score(a) || latestActivity(b) - latestActivity(a));
  const chronological = [...found].sort((a, b) => instant(a.from) - instant(b.from));
  const ordered = [latestUser, best[0], chronological[0], chronological.at(-1), ...best];
  return [...new Set(ordered.filter((item): item is Exchange => !!item))].slice(0, maxAnchors);
}

function excerpt(value: string, tokens: string[], budget: number) {
  const text = value.replace(/\s+/gu, " ").trim();
  if (text.length <= budget) return { text, clipped: false };
  const lower = text.toLowerCase();
  const first = Math.min(...tokens.map(term => lower.indexOf(term)).filter(pos => pos >= 0));
  const start = Number.isFinite(first) ? Math.max(0, Math.min(first - 40, text.length - budget)) : 0;
  const part = text.slice(start, start + budget);
  return { text: (start ? "…" : "") + part + (start + budget < text.length ? "…" : ""), clipped: true };
}

/** Reserve independent space for the latest intervention even when the original request is very long. */
function preview(exchange: Exchange, match?: MessageBackendCandidate): Pick<TimelinePreview, "snippet" | "truncated"> {
  const tokens = match?.matchedTokens ?? [];
  const parts: string[] = [];
  const inputs = exchange.inputs;
  const matched = inputs.findIndex(text => tokens.some(term => text.toLowerCase().includes(term)));
  const indexes = inputs.length <= 4 ? inputs.map((_, index) => index)
    : [...new Set([0, Math.max(0, matched), inputs.length - 2, inputs.length - 1])].sort((a, b) => a - b);
  let truncated = indexes.length < inputs.length;
  const budget = match ? 400 : 200;
  let previous = -1;
  for (const index of indexes) {
    if (index > previous + 1) parts.push("…");
    previous = index;
    const piece = excerpt(inputs[index]!, tokens, Math.floor(budget / indexes.length));
    const time = inputs.length > 1 ? inputTime(exchange, index) : "";
    parts.push((time ? "Q [" + time + "]" : "Q") + ": " + piece.text);
    truncated ||= piece.clipped;
  }
  if (exchange.assistant && (!inputs.length || match && match.speaker !== "user")) {
    const piece = excerpt(exchange.assistant, tokens, budget);
    parts.push("A: " + piece.text);
    truncated ||= piece.clipped;
  }
  return { snippet: parts.join("\n"), truncated };
}

function branchEvidence(
  session: RankedSession, branch: Branch, pinned: Set<string>, window: TimeWindow,
  lookup: ReturnType<typeof buildExchangeLineLookup>,
): ConversationTimeline {
  const { timeline, matches } = session;
  const { ids } = branch;
  // Keep the branch tip and a small window around representative matches.
  // A later query may itself be the only match, so include preceding turns too.
  const included = new Set(pinned);
  included.add(ids.at(-1)!);
  const positions = [...included].map(id => ids.indexOf(id));
  for (let distance = 1; distance < ids.length && included.size < Math.min(maxTurns, ids.length); distance++) {
    for (const position of positions) {
      for (const index of [position - distance, position + distance]) {
        const id = ids[index];
        if (id && included.size < maxTurns) included.add(id);
      }
    }
  }

  const turns: TimelinePreview[] = [];
  const gaps: ConversationTimeline["gaps"] = [];
  let cursor = 0;
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index]!;
    if (!included.has(id)) continue;
    if (cursor < index) gaps.push({ fromTurn: cursor + 1, toTurn: index });
    cursor = index + 1;
    const exchange = timeline.byId.get(id)!;
    const match = matches.get(id);
    const line = match && match.speaker !== "title" && match.speaker !== "semantic"
      ? locateMatchLine(lookup, exchange, match.matchedTokens) : undefined;
    turns.push({
      id, turn: index + 1, from: exchange.from, to: exchange.to, completed: exchange.completed,
      ...(line ? { line } : {}),
      ...(match ? { speaker: match.speaker } : {}),
      ...preview(exchange, match),
    });
  }
  const read = branchPage(branch, window, turns[0]!.turn, "turns");
  return { branch: branch.number, branchTurns: ids.length, turns, gaps, read };
}

export function presentSession(session: RankedSession, absolutePath: string, window: TimeWindow, exact: boolean): ConversationSearchHit {
  const { timeline, matches } = session;
  const groups = new Map<Branch, Set<string>>();
  for (const anchor of anchors(session)) {
    const branch = resolveBranch(timeline, anchor.id);
    const ids = groups.get(branch) ?? new Set<string>();
    ids.add(anchor.id);
    groups.set(branch, ids);
  }
  const lookup = buildExchangeLineLookup(absolutePath);
  const timelines = [...groups].map(([branch, pinned]) => branchEvidence(session, branch, pinned, window, lookup));
  const shown = new Set(timelines.flatMap(item => item.turns.filter(turn => turn.speaker).map(turn => turn.id)));
  return {
    id: timeline.archive.id, host: timeline.archive.host, path: session.path, title: timeline.title,
    from: timeline.span.from, to: timeline.span.to, branches: timeline.branches.length,
    ...(!exact && matches.size ? { score: session.score } : {}),
    matchedTurns: matches.size, omittedMatches: matches.size - shown.size, timelines,
  };
}
