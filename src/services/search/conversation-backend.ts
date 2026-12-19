import type { MessageArchive } from "../../model/message.js";
import type {
  ConversationHitSpeaker, MessageBackendCandidate, MessageSearchBackend, MessageSearchBackendRequest,
} from "../../model/search.js";
import { analyzeLexicalQuery, lexicalRankWeight, scoreTextMatch, type LexicalQuery } from "./lexical.js";
import { inputTime, instant, type Exchange } from "../messages/message-window.js";

type Match = MessageBackendCandidate & { direct: boolean };

function evaluate(archive: MessageArchive, exchange: Exchange, lexical: LexicalQuery): Match | undefined {
  // Match literal phrases inside a single utterance. Joining fields manufactures
  // phrases across input boundaries and can misattribute the assistant's words.
  const inputs = exchange.inputs.map(text => scoreTextMatch(text.toLowerCase(), lexical));
  const assistant = scoreTextMatch((exchange.assistant ?? "").toLowerCase(), lexical);
  const userMatch = inputs.find(part => part.matched);
  let userTime = "";
  for (const [index, part] of inputs.entries()) {
    if (!part.matched) continue;
    const time = inputTime(exchange, index);
    if (instant(time) > instant(userTime)) userTime = time;
  }
  const user = inputs.some(part => part.matchedTokens.length);
  const reply = assistant.matchedTokens.length > 0;
  if (!user && !reply) return undefined;
  const speaker: ConversationHitSpeaker = user && reply ? "both" : user ? "user" : "assistant";
  const combined = lexical.exact
    ? userMatch ?? assistant
    : scoreTextMatch([...exchange.inputs, exchange.assistant ?? ""].join("\n").toLowerCase(), lexical);
  // Use the strongest independent input, even when the answer is a long
  // list that happens to cover additional words.
  const userScore = inputs.reduce((best, part) => part.matched ? Math.max(best, part.score) : best, 0);
  const score = Math.max(userScore * 1.25, combined.score * (assistant.matched ? 0.65 : 1));
  return {
    archiveId: archive.id,
    exchangeId: exchange.id,
    speaker,
    matchedTokens: combined.matchedTokens,
    ...(userTime ? { userTime } : {}),
    score: Number(score.toFixed(4)),
    direct: combined.matched,
  };
}

function lexicalMatches(archive: MessageArchive, lexical: LexicalQuery): MessageBackendCandidate[] {
  const direct: Match[] = [];
  const partials = new Map<string, Match>();
  for (const exchange of archive.exchanges) {
    const match = evaluate(archive, exchange, lexical);
    if (match?.direct) direct.push(match);
    else if (match && !lexical.exact) partials.set(exchange.id, match);
  }
  if (partials.size < 2 && direct.length) return direct;
  // Never synthesize a match by combining mutually exclusive branches.
  const accepted = new Set<Match>();
  for (const branch of archive.branches) {
    const partial = branch.flatMap(id => partials.get(id) ?? []);
    const terms = new Set(partial.flatMap(match => match.matchedTokens));
    if (terms.size >= 2) for (const match of partial) accepted.add(match);
  }
  if (direct.length || accepted.size) return [...direct, ...accepted];

  // A title is evidence about a session, not a user hit on every exchange in it.
  const title = scoreTextMatch(archive.name.toLowerCase(), lexical);
  const first = archive.exchanges[0];
  return title.matched && first ? [{
    archiveId: archive.id, exchangeId: first.id, speaker: "title", matchedTokens: title.matchedTokens, score: title.score,
  }] : [];
}

function fuse(request: MessageSearchBackendRequest, lexical: MessageBackendCandidate[], vector: MessageBackendCandidate[]) {
  const scores = new Map<string, MessageBackendCandidate>();
  for (const list of [lexical, vector]) {
    const sorted = list.sort((a, b) => b.score - a.score || a.exchangeId.localeCompare(b.exchangeId));
    let rank = 1;
    for (const [index, item] of sorted.entries()) {
      if (item.score !== sorted[index - 1]?.score) rank = index + 1;
      const key = item.archiveId + "\0" + item.exchangeId;
      const previous = scores.get(key);
      const weight = list === lexical ? lexicalRankWeight(item.score) : 1;
      const score = (previous?.score ?? 0) + weight * 30 / (60 + rank);
      scores.set(key, { ...(previous ?? item), score: Number(score.toFixed(4)) });
    }
  }
  request.signal?.throwIfAborted();
  return [...scores.values()];
}

/** Retrieval operates only on the visible corpus. Ranking sessions and expanding branches belong to the presenter. */
export const conversationBackend: MessageSearchBackend = {
  name: "hybrid",
  async search(request) {
    const query = analyzeLexicalQuery(request.query, request.exact);
    const lexical: MessageBackendCandidate[] = [];
    for (const archive of request.archives.values()) {
      request.signal?.throwIfAborted();
      lexical.push(...lexicalMatches(archive, query));
    }
    const vector: MessageBackendCandidate[] = [];
    for (const item of request.vectorCandidates ?? []) {
      const archive = request.archives.get(item.archiveId);
      const exchange = archive?.exchanges.find(exchange => exchange.id === item.exchangeId);
      if (!archive || !exchange) continue;
      const match = evaluate(archive, exchange, query);
      vector.push({
        archiveId: item.archiveId,
        exchangeId: item.exchangeId,
        score: item.score,
        speaker: match?.direct ? match.speaker : "semantic",
        matchedTokens: match?.matchedTokens ?? [],
        ...(match?.userTime ? { userTime: match.userTime } : {}),
      });
    }
    return {
      candidates: vector.length ? fuse(request, lexical, vector) : lexical,
      engine: vector.length ? lexical.length ? "hybrid" : "vector" : "lexical",
      warnings: [],
    };
  },
};
