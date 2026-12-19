import { join } from "node:path";
import { requireThat } from "../../common/validation.js";
import type { MessageArchive, MessageExchange } from "../../model/message.js";
import type {
  ConversationExchangeHit,
  ConversationFollowUp,
  ConversationHitSpeaker,
  ConversationSearchHit,
  MessageBackendCandidate,
  MessageSearchBackend,
  MessageSearchBackendRequest,
  MessageSearchBackendResult,
  SearchEngineName,
  SearchSourceAdapter,
  SearchSourceContext,
  SearchSourceOutput,
  VectorMessageCandidate,
  WorkspaceSearchConversationsGroup,
} from "../../model/search.js";
import type { LocatedMessageArchive } from "../../storage/message-files.js";
import { formatExchangeText, messageSessionSpan, messageSessionTitle, orderedMessageExchanges } from "../messages/message-index.js";
import { buildExchangeLineLookup, inTimeRange, locateMatchLine } from "../messages/message-query.js";
import { workspaceMessageFiles } from "../messages/workspace-messages.js";
import { analyzeLexicalQuery, scoreTextMatch, type LexicalQuery } from "./lexical.js";

const maxHitsPerConversation = 3;
const maxInlineFollowUps = 5;
const rrfK = 60;
const workspaceMessagePath = (relPath: string) => `.pbot/messages/${relPath}`;

/** Internal cache attached by search backends to avoid re-reading/re-parsing matched YAML files. */
const backendArchiveCache = new WeakMap<MessageSearchBackendResult, Map<string, LocatedMessageArchive>>();

export function attachBackendArchiveCache(
  result: MessageSearchBackendResult,
  cache: Map<string, LocatedMessageArchive>,
): void {
  backendArchiveCache.set(result, cache);
}

function compactPreview(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, Math.max(1, maxChars - 1)) + "…";
}

function fallbackSessionTitle(archive: MessageArchive, ordered: readonly (MessageExchange & { id: string })[]): string {
  const explicit = messageSessionTitle(archive);
  if (explicit) return explicit;
  for (const item of ordered) {
    const firstInput = item.inputs.find(text => text.trim().length > 0);
    if (firstInput) return compactPreview(firstInput, 60);
  }
  return archive.id;
}

function formatFollowUpPreview(exchange: MessageExchange): string {
  const userText = exchange.inputs.filter(text => text.trim().length > 0).join(" ");
  if (userText) return compactPreview(userText, 120);
  if (exchange.assistant?.trim()) return `[助手续跑] ${compactPreview(exchange.assistant, 80)}`;
  return "(空轮次)";
}

function buildExchangeSnippet(exchange: MessageExchange, tokens: readonly string[], speaker: ConversationHitSpeaker): string {
  const userText = exchange.inputs.filter(Boolean).map(text => `Q: ${text}`).join("\n\n");
  const fullText = formatExchangeText(exchange);
  // Only narrow to userText when the match is purely on user inputs; "both" preserves both user and assistant context.
  const primary = speaker === "user" && userText ? userText : fullText;
  if (!tokens.length) return primary.slice(0, 400);

  const lower = primary.toLowerCase();
  let best = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  if (best < 0 && primary !== fullText) {
    const fullLower = fullText.toLowerCase();
    for (const token of tokens) {
      const idx = fullLower.indexOf(token);
      if (idx >= 0 && (best < 0 || idx < best)) best = idx;
    }
    const start = best >= 0 ? Math.max(0, best - 80) : 0;
    return fullText.slice(start, start + 400);
  }
  const start = best >= 0 ? Math.max(0, best - 80) : 0;
  return primary.slice(start, start + 400);
}

interface VisibleArchiveView {
  ordered: (MessageExchange & { id: string })[];
  byId: Map<string, MessageExchange & { id: string }>;
  branches: string[][];
}

/**
 * Project an archive onto its visible timeline up to `beforeMs` so historical cutoff queries (`to`)
 * never leak future turns, future branch forks, or future timestamps.
 */
function buildVisibleArchiveView(archive: MessageArchive, beforeMs: number): VisibleArchiveView {
  const fullOrdered = orderedMessageExchanges(archive);
  if (beforeMs === Infinity) {
    return {
      ordered: fullOrdered,
      byId: new Map(fullOrdered.map(item => [item.id, item])),
      branches: archive.branches.filter(branch => branch.length > 0),
    };
  }
  const ordered = fullOrdered.filter(item => inTimeRange(item.from, item.to, -Infinity, beforeMs));
  const byId = new Map(ordered.map(item => [item.id, item]));
  const seenKeys = new Set<string>();
  const branches: string[][] = [];
  for (const branch of archive.branches) {
    const trimmed = branch.filter(id => byId.has(id));
    if (!trimmed.length) continue;
    const key = trimmed.join("\0");
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    branches.push(trimmed);
  }
  return { ordered, byId, branches };
}

interface BranchContext {
  branchIds: readonly string[];
  turn: number;
  branchTurns: number;
  subsequentTurns: number;
  forkBranches?: number;
}

function branchEndTimestamp(branch: readonly string[], byId: ReadonlyMap<string, MessageExchange & { id: string }>): string {
  let latest = "";
  for (let i = branch.length - 1; i >= 0; i--) {
    const ex = byId.get(branch[i]!);
    const ts = ex?.to || ex?.from || "";
    if (ts && ts > latest) latest = ts;
  }
  return latest;
}

/** Locate an exchange along its canonical visible branch (picking the most recently active branch if on a shared prefix). */
function resolveExchangeBranchContext(
  view: VisibleArchiveView,
  exchangeId: string,
): BranchContext {
  const containing: { ids: readonly string[]; index: number; latest: string }[] = [];
  for (const branch of view.branches) {
    const idx = branch.indexOf(exchangeId);
    if (idx >= 0) {
      containing.push({ ids: branch, index: idx, latest: branchEndTimestamp(branch, view.byId) });
    }
  }
  if (containing.length > 0) {
    containing.sort((a, b) => b.latest.localeCompare(a.latest) || b.ids.length - a.ids.length);
    const primary = containing[0]!;
    const turn = primary.index + 1;
    const branchTurns = primary.ids.length;
    return {
      branchIds: primary.ids,
      turn,
      branchTurns,
      subsequentTurns: branchTurns - turn,
      ...(containing.length > 1 ? { forkBranches: containing.length } : {}),
    };
  }
  const orderedIds = view.ordered.map(item => item.id);
  const idx = Math.max(0, orderedIds.indexOf(exchangeId));
  return {
    branchIds: orderedIds,
    turn: idx + 1,
    branchTurns: orderedIds.length,
    subsequentTurns: Math.max(0, orderedIds.length - (idx + 1)),
  };
}

function extractFollowUps(
  branchIds: readonly string[],
  afterTurn: number,
  byId: ReadonlyMap<string, MessageExchange & { id: string }>,
): ConversationFollowUp[] | undefined {
  const remaining = branchIds
    .slice(afterTurn)
    .map((id, offset) => ({ id, turn: afterTurn + offset + 1, exchange: byId.get(id) }))
    .filter((entry): entry is { id: string; turn: number; exchange: MessageExchange & { id: string } } => Boolean(entry.exchange));
  if (!remaining.length) return undefined;

  const picked = remaining.length <= maxInlineFollowUps
    ? remaining
    : [remaining[0]!, remaining[1]!, remaining.at(-1)!];

  const followUps: ConversationFollowUp[] = picked.map(entry => ({
    id: entry.id,
    turn: entry.turn,
    time: entry.exchange.to || entry.exchange.from,
    preview: formatFollowUpPreview(entry.exchange),
  }));
  return followUps.length ? followUps : undefined;
}

function evaluateExchangeMatch(
  titleLower: string,
  exchange: MessageExchange,
  lexical: LexicalQuery,
): {
  matched: boolean;
  score: number;
  speaker: ConversationHitSpeaker;
  matchedTokens: string[];
  partialTokens: string[];
  partialScore: number;
} {
  const userLower = exchange.inputs.join("\n").toLowerCase();
  const asstLower = (exchange.assistant ?? "").toLowerCase();

  const userMatch = userLower ? scoreTextMatch(userLower, lexical) : { matched: false, score: 0, matchedTokens: [], exactPhrase: false };
  const asstMatch = asstLower ? scoreTextMatch(asstLower, lexical) : { matched: false, score: 0, matchedTokens: [], exactPhrase: false };
  const titleMatch = titleLower ? scoreTextMatch(titleLower, lexical) : { matched: false, score: 0, matchedTokens: [], exactPhrase: false };
  const combinedText = `${titleLower}\n${userLower}\n${asstLower}`;
  const combinedMatch = scoreTextMatch(combinedText, lexical);

  const userHitTokens = lexical.terms.filter(term => userLower.includes(term.text)).map(term => term.text);
  const asstHitTokens = lexical.terms.filter(term => asstLower.includes(term.text)).map(term => term.text);
  const titleHitTokens = lexical.terms.filter(term => titleLower.includes(term.text)).map(term => term.text);
  const allHitTokens = [...new Set([...userHitTokens, ...asstHitTokens, ...titleHitTokens])];

  let speaker: ConversationHitSpeaker;
  if (userHitTokens.length && asstHitTokens.length) speaker = "both";
  else if (userHitTokens.length) speaker = "user";
  else if (asstHitTokens.length) speaker = "assistant";
  else speaker = "title";

  // Grant full user role bias only when the user text itself matches or carries a substantive share of terms.
  const userSubstantive = userMatch.matched || (userHitTokens.length > 0 && userHitTokens.length >= asstHitTokens.length);
  const roleBias = userSubstantive ? 0.25 : speaker === "both" ? 0.08 : speaker === "title" ? 0.1 : 0;
  const completionFactor = exchange.completed ? 1 : 0.85;

  if (!userMatch.matched && !asstMatch.matched && !titleMatch.matched && !combinedMatch.matched) {
    if (!allHitTokens.length || lexical.exact) {
      return { matched: false, score: 0, speaker, matchedTokens: [], partialTokens: [], partialScore: 0 };
    }
    const partialWeight = lexical.terms
      .filter(term => allHitTokens.includes(term.text))
      .reduce((sum, term) => sum + term.weight, 0);
    const partialCoverage = lexical.totalCoreWeight > 0 ? partialWeight / lexical.totalCoreWeight : 0;
    const partialScore = Number((((partialCoverage * 0.75) + roleBias * 0.7) * completionFactor).toFixed(4));
    return { matched: false, score: 0, speaker, matchedTokens: [], partialTokens: allHitTokens, partialScore };
  }

  const baseScore = Math.max(
    userMatch.score * 1.15,
    titleMatch.score * 1.0,
    combinedMatch.score * (userSubstantive ? 1.0 : 0.65),
    asstMatch.score * 0.55,
  );
  const score = Number(((baseScore + roleBias) * completionFactor).toFixed(4));
  const matchedTokens = [...new Set([
    ...userMatch.matchedTokens,
    ...asstMatch.matchedTokens,
    ...titleMatch.matchedTokens,
    ...combinedMatch.matchedTokens,
  ])];
  return { matched: true, score, speaker, matchedTokens, partialTokens: allHitTokens, partialScore: score };
}

/** Score a list of already-loaded archives lexically (reused by both the baseline backend and hot-tail merge). */
export function scoreArchivesLexically(
  items: readonly LocatedMessageArchive[],
  request: Pick<MessageSearchBackendRequest, "query" | "exact" | "host" | "afterMs" | "beforeMs" | "signal">,
): { candidates: MessageBackendCandidate[]; locatedByArchiveId: Map<string, LocatedMessageArchive> } {
  const lexical = analyzeLexicalQuery(request.query, request.exact);
  const candidates: MessageBackendCandidate[] = [];
  const locatedByArchiveId = new Map<string, LocatedMessageArchive>();

  for (const located of items) {
    request.signal?.throwIfAborted();
    const { archive } = located;
    if (request.host && archive.host !== request.host) continue;
    const titleLower = messageSessionTitle(archive).toLowerCase();
    const archiveDirect: MessageBackendCandidate[] = [];
    const archivePartials: { exchangeId: string; tokens: string[]; speaker: ConversationHitSpeaker; score: number }[] = [];

    for (const item of orderedMessageExchanges(archive)) {
      if (!inTimeRange(item.from, item.to, request.afterMs, request.beforeMs)) continue;
      const evaluated = evaluateExchangeMatch(titleLower, item, lexical);
      if (evaluated.matched) {
        archiveDirect.push({
          archiveId: archive.id,
          exchangeId: item.id,
          score: evaluated.score,
          speaker: evaluated.speaker,
          matchedTokens: evaluated.matchedTokens,
        });
      } else if (evaluated.partialTokens.length > 0) {
        archivePartials.push({
          exchangeId: item.id,
          tokens: evaluated.partialTokens,
          speaker: evaluated.speaker,
          score: evaluated.partialScore,
        });
      }
    }

    if (archiveDirect.length > 0) {
      locatedByArchiveId.set(archive.id, located);
      candidates.push(...archiveDirect);
    } else if (!request.exact && lexical.terms.length >= 2 && archivePartials.length >= 2) {
      const unionTokens = new Set(archivePartials.flatMap(entry => entry.tokens));
      const unionWeight = lexical.terms
        .filter(term => unionTokens.has(term.text))
        .reduce((sum, term) => sum + term.weight, 0);
      const meetsSessionThreshold = lexical.terms.length >= 3
        ? unionTokens.size >= 2
        : unionWeight >= lexical.minScore;
      if (meetsSessionThreshold) {
        locatedByArchiveId.set(archive.id, located);
        for (const partial of archivePartials) {
          candidates.push({
            archiveId: archive.id,
            exchangeId: partial.exchangeId,
            score: partial.score,
            speaker: partial.speaker,
            matchedTokens: partial.tokens,
          });
        }
      }
    }
  }

  return { candidates, locatedByArchiveId };
}

function inferVectorExchangeDetails(
  titleLower: string,
  exchange: MessageExchange,
  lexical: LexicalQuery,
): { speaker: ConversationHitSpeaker; matchedTokens: string[]; completionFactor: number } {
  const userLower = exchange.inputs.join("\n").toLowerCase();
  const asstLower = (exchange.assistant ?? "").toLowerCase();
  const userTokens = lexical.terms.filter(term => userLower.includes(term.text)).map(term => term.text);
  const asstTokens = lexical.terms.filter(term => asstLower.includes(term.text)).map(term => term.text);
  const titleTokens = lexical.terms.filter(term => titleLower.includes(term.text)).map(term => term.text);
  const matchedTokens = [...new Set([...userTokens, ...asstTokens, ...titleTokens])];

  let speaker: ConversationHitSpeaker;
  if (userTokens.length && asstTokens.length) speaker = "both";
  else if (userTokens.length) speaker = "user";
  else if (asstTokens.length) speaker = "assistant";
  else if (titleTokens.length) speaker = "title";
  else {
    const hasUser = exchange.inputs.some(text => text.trim().length > 0);
    const hasAsst = Boolean(exchange.assistant?.trim());
    speaker = hasUser && hasAsst ? "both" : hasUser ? "user" : "assistant";
  }

  return {
    speaker,
    matchedTokens,
    completionFactor: exchange.completed ? 1 : 0.85,
  };
}

function fuseLexicalAndVectorMessages(
  files: ReturnType<typeof workspaceMessageFiles>,
  lexical: LexicalQuery,
  lexicalCandidates: readonly MessageBackendCandidate[],
  vectorCandidates: readonly VectorMessageCandidate[],
  locatedByArchiveId: Map<string, LocatedMessageArchive>,
  request: Pick<MessageSearchBackendRequest, "host" | "afterMs" | "beforeMs" | "signal">,
): { candidates: MessageBackendCandidate[]; usedVector: boolean } {
  // Validate vector candidates against current YAML archives, host filter, and [afterMs, beforeMs] cutoff.
  const validVector: {
    archiveId: string;
    exchangeId: string;
    score: number;
    speaker: ConversationHitSpeaker;
    matchedTokens: string[];
    completionFactor: number;
  }[] = [];
  const seenVecPairs = new Set<string>();
  const sortedVec = [...vectorCandidates].sort((a, b) => b.score - a.score || a.exchangeId.localeCompare(b.exchangeId));

  for (const vec of sortedVec) {
    request.signal?.throwIfAborted();
    const pairKey = `${vec.archiveId}\0${vec.exchangeId}`;
    if (seenVecPairs.has(pairKey)) continue;
    seenVecPairs.add(pairKey);

    let located = locatedByArchiveId.get(vec.archiveId);
    if (!located) {
      located = files.readWithPath(vec.archiveId);
      if (!located) continue;
      locatedByArchiveId.set(vec.archiveId, located);
    }
    const { archive } = located;
    if (request.host && archive.host !== request.host) continue;
    const exchange = archive.exchanges.find(item => item.id === vec.exchangeId);
    if (!exchange || !inTimeRange(exchange.from, exchange.to, request.afterMs, request.beforeMs)) continue;

    const details = inferVectorExchangeDetails(messageSessionTitle(archive).toLowerCase(), exchange, lexical);
    validVector.push({
      archiveId: vec.archiveId,
      exchangeId: vec.exchangeId,
      score: vec.score,
      ...details,
    });
  }

  if (!validVector.length) {
    return { candidates: [...lexicalCandidates], usedVector: false };
  }

  // Deduplicate lexical candidates by (archiveId, exchangeId) before ranking for RRF.
  const bestLex = new Map<string, MessageBackendCandidate>();
  for (const item of lexicalCandidates) {
    const key = `${item.archiveId}\0${item.exchangeId}`;
    const prev = bestLex.get(key);
    if (!prev || item.score > prev.score) bestLex.set(key, item);
  }
  const rankedLex = [...bestLex.values()].sort((a, b) => b.score - a.score || a.exchangeId.localeCompare(b.exchangeId));

  const fused = new Map<string, { candidate: MessageBackendCandidate; rrf: number }>();

  for (let i = 0; i < rankedLex.length; i++) {
    const item = rankedLex[i]!;
    const key = `${item.archiveId}\0${item.exchangeId}`;
    fused.set(key, { candidate: item, rrf: 1.1 / (rrfK + i + 1) });
  }

  for (let i = 0; i < validVector.length; i++) {
    const item = validVector[i]!;
    const key = `${item.archiveId}\0${item.exchangeId}`;
    const vecContrib = (1.0 / (rrfK + i + 1)) * item.completionFactor;
    const existing = fused.get(key);
    if (existing) {
      existing.rrf += vecContrib;
    } else {
      fused.set(key, {
        candidate: {
          archiveId: item.archiveId,
          exchangeId: item.exchangeId,
          score: 0,
          speaker: item.speaker,
          matchedTokens: item.matchedTokens,
        },
        rrf: vecContrib,
      });
    }
  }

  const candidates = [...fused.values()]
    .map(({ candidate, rrf }) => ({
      ...candidate,
      score: Number((rrf * 30).toFixed(4)),
    }))
    .sort((a, b) => b.score - a.score || a.exchangeId.localeCompare(b.exchangeId));

  return { candidates, usedVector: true };
}

/** Unified conversation backend: rg OR pre-filter + speaker-weighted lexical scoring, fused via RRF with vector recall when available. */
export const lexicalMessageBackend: MessageSearchBackend = {
  name: "lexical",
  async search(request: MessageSearchBackendRequest): Promise<MessageSearchBackendResult> {
    request.signal?.throwIfAborted();
    const files = workspaceMessageFiles(request.realRoot);
    const warnings: string[] = [];
    const legacyNotice = files.migrationNotice();
    if (legacyNotice) warnings.push(legacyNotice);

    const lexical = analyzeLexicalQuery(request.query, request.exact);
    const prefiltered = request.exact
      ? files.searchCandidateWithPaths(request.query)
      : files.searchCandidateAnyWithPaths(lexical.prefilterTerms);
    warnings.push(...files.warnings);

    const { candidates: lexCandidates, locatedByArchiveId } = scoreArchivesLexically(prefiltered.items, request);
    const lexicalEngine: SearchEngineName = request.exact ? prefiltered.engine : prefiltered.engine === "rg" ? "lexical" : "node";

    let finalCandidates = lexCandidates;
    let engine: SearchEngineName = lexicalEngine;

    if (!request.exact && request.vectorCandidates && request.vectorCandidates.length > 0) {
      const fused = fuseLexicalAndVectorMessages(
        files,
        lexical,
        lexCandidates,
        request.vectorCandidates,
        locatedByArchiveId,
        request,
      );
      warnings.push(...files.warnings);
      if (fused.usedVector) {
        finalCandidates = fused.candidates;
        engine = lexCandidates.length > 0 ? "hybrid" : "vector";
      }
    }

    const result: MessageSearchBackendResult = {
      candidates: finalCandidates,
      engine,
      warnings: [...new Set(warnings)],
    };
    attachBackendArchiveCache(result, locatedByArchiveId);
    return result;
  },
};

interface RankedConversation {
  hit: ConversationSearchHit;
  relPath: string;
  hitTokens: Map<string, string[]>;
  rankScore: number;
}

function selectConversations(
  sessions: readonly RankedConversation[],
  limit: number,
  exact: boolean,
): RankedConversation[] {
  if (sessions.length <= limit) {
    return [...sessions]
      .sort((a, b) => b.hit.to.localeCompare(a.hit.to) || b.rankScore - a.rankScore || a.hit.id.localeCompare(b.hit.id));
  }

  if (exact) {
    return [...sessions]
      .sort((a, b) => b.hit.to.localeCompare(a.hit.to) || a.hit.id.localeCompare(b.hit.id))
      .slice(0, limit);
  }

  // Relevance primary + recency safeguard: pull from a broad relevance pool (top 30),
  // guarantee up to 1-2 slots for the newest relevant sessions in the pool, then present newest-first.
  const poolSize = Math.max(30, limit * 3);
  const byRelevance = [...sessions]
    .sort((a, b) => b.rankScore - a.rankScore || b.hit.to.localeCompare(a.hit.to) || a.hit.id.localeCompare(b.hit.id))
    .slice(0, poolSize);

  const selected = byRelevance.slice(0, limit);
  const selectedIds = new Set(selected.map(item => item.hit.id));
  const recentReserve = limit >= 4 ? 2 : limit >= 2 ? 1 : 0;
  if (recentReserve > 0) {
    const newestNotSelected = [...byRelevance]
      .sort((a, b) => b.hit.to.localeCompare(a.hit.to) || b.rankScore - a.rankScore || a.hit.id.localeCompare(b.hit.id))
      .filter(item => !selectedIds.has(item.hit.id))
      .slice(0, recentReserve);
    for (let i = 0; i < newestNotSelected.length; i++) {
      selected[selected.length - 1 - i] = newestNotSelected[i]!;
    }
  }

  selected.sort((a, b) => b.hit.to.localeCompare(a.hit.to) || b.rankScore - a.rankScore || a.hit.id.localeCompare(b.hit.id));
  return selected;
}

function attachLineNumbers(
  messageDir: string,
  selected: readonly RankedConversation[],
): ConversationSearchHit[] {
  return selected.map(entry => {
    const lookup = buildExchangeLineLookup(join(messageDir, entry.relPath));
    if (!lookup) return entry.hit;
    return {
      ...entry.hit,
      hits: entry.hit.hits.map(hit => {
        const line = locateMatchLine(lookup, hit.id, entry.hitTokens.get(hit.id) ?? []);
        return line !== undefined ? { ...hit, line } : hit;
      }),
    };
  });
}

function computeTimeSpan(sessions: readonly { from: string; to: string }[]): { earliest: string; latest: string } | undefined {
  const times = sessions.flatMap(item => [item.from, item.to]).filter(Boolean).sort();
  if (!times.length) return undefined;
  return { earliest: times[0]!, latest: times.at(-1)! };
}

function listRecentConversations(
  realRoot: string,
  host: string | undefined,
  afterMs: number,
  beforeMs: number,
  limit: number,
  signal?: AbortSignal,
): SearchSourceOutput<WorkspaceSearchConversationsGroup> {
  signal?.throwIfAborted();
  const files = workspaceMessageFiles(realRoot);
  const warnings: string[] = [];
  const legacyNotice = files.migrationNotice();
  if (legacyNotice) warnings.push(legacyNotice);

  const archives = files.listWithPaths(host);
  warnings.push(...files.warnings);

  const sessions: RankedConversation[] = [];
  let totalExchanges = 0;
  for (const { archive, relPath } of archives) {
    signal?.throwIfAborted();
    const view = buildVisibleArchiveView(archive, beforeMs);
    if (!view.ordered.length) continue;

    // Require at least one turn inside [afterMs, beforeMs] so cutoff/range queries never surface out-of-window turns.
    const inWindow = afterMs === -Infinity && beforeMs === Infinity
      ? view.ordered
      : view.ordered.filter(item => inTimeRange(item.from, item.to, afterMs, beforeMs));
    if (!inWindow.length) continue;

    const span = messageSessionSpan(view.ordered);
    totalExchanges += view.ordered.length;
    const latest = inWindow.at(-1)!;
    const ctx = resolveExchangeBranchContext(view, latest.id);
    const speaker: ConversationHitSpeaker = latest.inputs.some(t => t.trim())
      ? (latest.assistant?.trim() ? "both" : "user")
      : "assistant";

    sessions.push({
      relPath,
      hitTokens: new Map([[latest.id, []]]),
      rankScore: 0,
      hit: {
        id: archive.id,
        host: archive.host,
        path: workspaceMessagePath(relPath),
        title: fallbackSessionTitle(archive, view.ordered),
        from: span.from,
        to: span.to,
        turns: view.ordered.length,
        branches: Math.max(1, view.branches.length),
        completed: span.completed,
        hits: [{
          id: latest.id,
          turn: ctx.turn,
          branchTurns: ctx.branchTurns,
          subsequentTurns: ctx.subsequentTurns,
          ...(ctx.forkBranches !== undefined ? { forkBranches: ctx.forkBranches } : {}),
          time: latest.to || latest.from,
          speaker,
          completed: latest.completed,
          snippet: buildExchangeSnippet(latest, [], speaker),
        }],
      },
    });
  }

  sessions.sort((a, b) => b.hit.to.localeCompare(a.hit.to) || a.hit.id.localeCompare(b.hit.id));
  const timeSpan = computeTimeSpan(sessions.map(item => item.hit));
  const selected = sessions.slice(0, limit);
  const items = attachLineNumbers(files.directory, selected);
  return {
    group: {
      totalSessions: sessions.length,
      totalExchanges,
      truncated: sessions.length > items.length,
      ...(timeSpan ? { timeSpan } : {}),
      items,
    },
    engine: "node",
    warnings: [...new Set(warnings)],
  };
}

/** Create a conversation search source backed by any pluggable MessageSearchBackend. */
export function createConversationSearchSource(
  backend: MessageSearchBackend = lexicalMessageBackend,
): SearchSourceAdapter<"conversations", WorkspaceSearchConversationsGroup> {
  return {
    key: "conversations",
    async search(context: SearchSourceContext): Promise<SearchSourceOutput<WorkspaceSearchConversationsGroup>> {
      context.signal?.throwIfAborted();
      const afterMs = context.from === undefined ? -Infinity : Date.parse(context.from);
      const beforeMs = context.to === undefined ? Infinity : Date.parse(context.to);
      requireThat(
        !Number.isNaN(afterMs) && !Number.isNaN(beforeMs) && afterMs <= beforeMs,
        "时间范围无效：请使用 ISO 日期或时间，且 from 不晚于 to。",
      );

      if (!context.query) {
        return listRecentConversations(context.realRoot, context.host, afterMs, beforeMs, context.limit, context.signal);
      }

      const backendResult = await backend.search({
        realRoot: context.realRoot,
        query: context.query,
        exact: context.exact,
        ...(context.host ? { host: context.host } : {}),
        afterMs,
        beforeMs,
        ...(context.semantic ? { vectorCandidates: context.semantic.messages } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
      });

      const byArchive = new Map<string, MessageBackendCandidate[]>();
      for (const candidate of backendResult.candidates) {
        let list = byArchive.get(candidate.archiveId);
        if (!list) {
          list = [];
          byArchive.set(candidate.archiveId, list);
        }
        list.push(candidate);
      }

      const files = workspaceMessageFiles(context.realRoot);
      const cachedArchives = backendArchiveCache.get(backendResult);
      const sessions: RankedConversation[] = [];
      let totalMatchedExchanges = 0;

      for (const [archiveId, candidates] of byArchive) {
        context.signal?.throwIfAborted();
        const located = cachedArchives?.get(archiveId) ?? files.readWithPath(archiveId);
        if (!located) continue;
        const { archive, relPath } = located;
        const view = buildVisibleArchiveView(archive, beforeMs);
        if (!view.ordered.length) continue;
        const span = messageSessionSpan(view.ordered);

        // Deduplicate candidates per exchangeId keeping highest score.
        const bestByExchange = new Map<string, MessageBackendCandidate>();
        for (const c of candidates) {
          if (!view.byId.has(c.exchangeId)) continue;
          const prev = bestByExchange.get(c.exchangeId);
          if (!prev || c.score > prev.score) bestByExchange.set(c.exchangeId, c);
        }
        if (!bestByExchange.size) continue;
        totalMatchedExchanges += bestByExchange.size;

        // Pick top representative hits within a competitive score band, then order chronologically within the conversation.
        const rankedCandidates = [...bestByExchange.values()]
          .sort((a, b) => b.score - a.score || a.exchangeId.localeCompare(b.exchangeId));
        const topScore = rankedCandidates[0]?.score ?? 0;
        const scoreFloor = context.exact ? 0 : topScore * 0.65;
        const picked = rankedCandidates
          .filter((item, index) => index === 0 || item.score >= scoreFloor)
          .slice(0, maxHitsPerConversation);

        const resolvedHits: { hit: ConversationExchangeHit; ctx: BranchContext; tokens: string[] }[] = [];
        for (const candidate of picked) {
          const exchange = view.byId.get(candidate.exchangeId);
          if (!exchange) continue;
          const ctx = resolveExchangeBranchContext(view, exchange.id);
          resolvedHits.push({
            ctx,
            tokens: candidate.matchedTokens,
            hit: {
              id: exchange.id,
              turn: ctx.turn,
              branchTurns: ctx.branchTurns,
              subsequentTurns: ctx.subsequentTurns,
              ...(ctx.forkBranches !== undefined ? { forkBranches: ctx.forkBranches } : {}),
              time: exchange.to || exchange.from,
              speaker: candidate.speaker,
              completed: exchange.completed,
              snippet: buildExchangeSnippet(exchange, candidate.matchedTokens, candidate.speaker),
            },
          });
        }
        if (!resolvedHits.length) continue;

        resolvedHits.sort((a, b) => a.hit.time.localeCompare(b.hit.time) || a.hit.turn - b.hit.turn || a.hit.id.localeCompare(b.hit.id));
        const lastResolved = resolvedHits.at(-1)!;
        const followUps = lastResolved.hit.subsequentTurns > 0
          ? extractFollowUps(lastResolved.ctx.branchIds, lastResolved.hit.turn, view.byId)
          : undefined;

        const multiHitBonus = Math.min(0.2, (bestByExchange.size - 1) * 0.05);
        const rankScore = Number((topScore + multiHitBonus).toFixed(4));

        sessions.push({
          relPath,
          hitTokens: new Map(resolvedHits.map(entry => [entry.hit.id, entry.tokens])),
          rankScore,
          hit: {
            id: archive.id,
            host: archive.host,
            path: workspaceMessagePath(relPath),
            title: fallbackSessionTitle(archive, view.ordered),
            from: span.from,
            to: span.to,
            turns: view.ordered.length,
            branches: Math.max(1, view.branches.length),
            completed: span.completed,
            ...(context.exact ? {} : { score: rankScore }),
            hits: resolvedHits.map(entry => entry.hit),
            ...(followUps ? { followUps } : {}),
          },
        });
      }

      const timeSpan = computeTimeSpan(sessions.map(item => item.hit));
      const selected = selectConversations(sessions, context.limit, context.exact);
      const items = attachLineNumbers(files.directory, selected);
      return {
        group: {
          totalSessions: sessions.length,
          totalExchanges: totalMatchedExchanges,
          truncated: sessions.length > items.length,
          ...(timeSpan ? { timeSpan } : {}),
          items,
        },
        engine: backendResult.engine,
        warnings: [...new Set([...backendResult.warnings, ...files.warnings])],
      };
    },
  };
}

export const conversationSearchSource = createConversationSearchSource();
