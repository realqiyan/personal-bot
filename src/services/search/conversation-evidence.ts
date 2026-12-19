import {
  threadLimits, type ConversationSearchHit, type ConversationTimeline, type MessageBackendCandidate, type TimelinePreview,
} from "../../model/search.js";
import { messageSessionSpan } from "../messages/message-index.js";
import { buildExchangeLineLookup, locateMatchLine } from "../messages/message-query.js";
import { inputTime, instant, type Exchange, type TimeWindow } from "../messages/message-window.js";
import { excerpt, sourceOffset } from "./excerpt.js";
import { branchPage, resolveBranch, threadTurnChars, type Branch, type Timeline } from "./conversation-timeline.js";

const maxAnchors = 3;
const maxTurns = 8;
const previewChars = 180;
const turnOverhead = 24; // Allow for the turn number, timestamp and field names.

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

function utterance(value: string, tokens: string[]) {
  const text = value.replace(/\s+/gu, " ").trim();
  const lower = text.toLowerCase();
  let first = -1, width = 0;
  for (const token of tokens) {
    const term = token.replace(/\s+/gu, " ");
    const pos = lower.indexOf(term);
    if (pos < 0 || (first >= 0 && pos >= first)) continue;
    first = pos;
    width = term.length;
  }
  return excerpt(text, previewChars, first < 0 ? 0 : sourceOffset(text, lower, first), width);
}

/** Reserve independent space for the latest intervention even when the original request is very long. */
function preview(exchange: Exchange, match: MessageBackendCandidate | undefined, showReply: boolean) {
  const tokens = match?.matchedTokens ?? [];
  const parts: string[] = [];
  const inputs = exchange.inputs;
  const matched = inputs.findIndex(text => tokens.some(term => text.toLowerCase().includes(term)));
  const indexes = inputs.length <= 4 ? inputs.map((_, index) => index)
    : [...new Set([0, Math.max(0, matched), inputs.length - 2, inputs.length - 1])].sort((a, b) => a - b);
  let truncated = indexes.length < inputs.length;
  let previous = -1;
  for (const index of indexes) {
    if (index > previous + 1) parts.push("…");
    previous = index;
    const piece = utterance(inputs[index]!, tokens);
    const time = inputs.length > 1 ? inputTime(exchange, index) : "";
    parts.push((time ? "Q [" + time + "]" : "Q") + ": " + piece.text);
    truncated ||= piece.clipped;
  }
  let speaker = match?.speaker;
  if (exchange.assistant && (!inputs.length || showReply)) {
    const piece = utterance(exchange.assistant, tokens);
    parts.push("A: " + piece.text);
    truncated ||= piece.clipped;
  } else if (speaker === "both") {
    speaker = "user";
  } else if (speaker === "assistant" || (speaker === "semantic" && !showReply)) {
    // This question provides context. The unseen answer is not a displayed hit.
    speaker = undefined;
  }
  return { snippet: parts.join("\n"), truncated, ...(speaker ? { speaker } : {}) };
}

function branchEvidence(
  session: RankedSession, branch: Branch, pinned: Set<string>, window: TimeWindow,
  lookup: ReturnType<typeof buildExchangeLineLookup>, allowance: number,
): ConversationTimeline {
  const { timeline, matches } = session;
  const { ids } = branch;
  // Show one representative answer alongside the user timeline. Turns with
  // no user input always need the answer to be intelligible.
  const reply = [...pinned].map(id => matches.get(id))
    .filter((hit): hit is MessageBackendCandidate => !!hit && hit.speaker !== "user" && hit.speaker !== "title")
    .sort((a, b) => b.score - a.score)[0];
  const included = new Map<number, ReturnType<typeof preview>>();
  function include(index: number, required = false) {
    const id = ids[index];
    if (!id || included.has(index) || included.size >= maxTurns) return;
    const piece = preview(timeline.byId.get(id)!, matches.get(id), id === reply?.exchangeId);
    const cost = piece.snippet.length + turnOverhead;
    if (!required && cost > allowance) return;
    included.set(index, piece);
    allowance -= cost;
  }

  const positions = [...pinned].map(id => ids.indexOf(id));
  const focus = positions[0]!;
  include(focus, true);
  include(ids.length - 1, true);
  if (reply) include(ids.indexOf(reply.exchangeId), true);
  include(focus - 1);
  include(focus + 1);
  for (const pos of positions) include(pos);
  for (let distance = 1; distance < maxTurns && included.size < maxTurns && allowance > 0; distance++) {
    for (const pos of positions) {
      if (included.has(pos - distance + 1)) include(pos - distance);
      if (included.has(pos + distance - 1)) include(pos + distance);
    }
  }

  const turns: TimelinePreview[] = [];
  const gaps: ConversationTimeline["gaps"] = [];
  let cursor = 0;
  for (const [index, piece] of [...included].sort(([a], [b]) => a - b)) {
    const id = ids[index]!;
    if (cursor < index) gaps.push({ fromTurn: cursor + 1, toTurn: index });
    cursor = index + 1;
    const exchange = timeline.byId.get(id)!;
    const match = matches.get(id);
    const line = match && piece.speaker && piece.speaker !== "title" && piece.speaker !== "semantic"
      ? locateMatchLine(lookup, exchange, match.matchedTokens) : undefined;
    turns.push({
      id, turn: index + 1, from: exchange.from, to: exchange.to, completed: exchange.completed,
      ...(line ? { line } : {}),
      ...piece,
    });
  }
  // Keep the anchor on the first page even when earlier inputs are very long.
  let start = focus;
  let remaining = threadLimits.pageChars - threadTurnChars(timeline.byId.get(ids[focus]!)!, "turns");
  while (included.has(start - 1)) {
    remaining -= threadTurnChars(timeline.byId.get(ids[start - 1]!)!, "turns");
    if (remaining < 0) break;
    start--;
  }
  let end = focus;
  while (included.has(end + 1)) end++;
  const read = branchPage(branch, window, start + 1, "turns");
  if (end + 1 < ids.length) read.limit = end - start + 1;
  return { branch: branch.number, branchTurns: ids.length, turns, gaps, read };
}

export function presentSession(
  session: RankedSession, absolutePath: string, window: TimeWindow, exact: boolean, allowance: number,
): ConversationSearchHit {
  const { timeline, matches } = session;
  const groups = new Map<Branch, Set<string>>();
  for (const anchor of anchors(session)) {
    const branch = resolveBranch(timeline, anchor.id);
    const ids = groups.get(branch) ?? new Set<string>();
    ids.add(anchor.id);
    groups.set(branch, ids);
  }
  const lookup = buildExchangeLineLookup(absolutePath);
  const timelines = [...groups].map(([branch, pinned]) =>
    branchEvidence(session, branch, pinned, window, lookup, allowance / groups.size));
  const shown = new Set(timelines.flatMap(item => item.turns.filter(turn => turn.speaker).map(turn => turn.id)));
  return {
    id: timeline.archive.id, host: timeline.archive.host, path: session.path, title: timeline.title,
    from: timeline.span.from, to: timeline.span.to, branches: timeline.branches.length,
    ...(!exact && matches.size ? { score: session.score } : {}),
    matchedTurns: matches.size, omittedMatches: matches.size - shown.size, timelines,
  };
}
