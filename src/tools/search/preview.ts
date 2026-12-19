import type { ConversationSearchHit, WorkspaceSearchResult } from "../../model/search.js";

function utc(time: string) {
  const ms = Date.parse(time);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16) : "";
}

function conversation(hit: ConversationSearchHit, browsing: boolean) {
  const date = utc(hit.from).slice(0, 10);
  const showTitle = browsing || hit.timelines.some(timeline => timeline.turns.some(turn => turn.speaker === "title"));
  return {
    host: hit.host,
    ...(date ? { date } : {}),
    ...(showTitle ? { title: hit.title } : {}),
    ...(hit.branches > 1 ? { branches: hit.branches } : {}),
    ...(browsing ? {} : { matchedTurns: hit.matchedTurns }),
    ...(hit.omittedMatches ? { omittedMatches: hit.omittedMatches } : {}),
    timelines: hit.timelines.map(({ branch, branchTurns, turns, gaps, read }) => ({
      branch, branchTurns,
      turns: turns.map(({ turn, from, speaker, completed, snippet }) => {
        const time = utc(from);
        return {
          turn,
          ...(time ? { time: (time.startsWith(date + "T") ? time.slice(11) : time) + "Z" } : {}),
          ...(!completed ? { completed } : {}),
          ...(speaker ? { match: speaker } : {}),
          snippet,
        };
      }),
      ...(gaps.length ? { gaps: gaps.map(({ fromTurn, toTurn }) => fromTurn === toTurn ? String(fromTurn) : fromTurn + "-" + toTurn) } : {}),
      read,
    })),
  };
}

/** One projection of the search result for all command and tool entrypoints. */
export function searchPreview({ summary, docs, conversations }: WorkspaceSearchResult) {
  return {
    summary,
    docs: {
      ...docs,
      items: docs.items.map(({ path, line, title, snippet, updatedAt }) => ({
        path, line, title, updatedAt: updatedAt.slice(0, 10), snippet,
      })),
    },
    conversations: {
      totalSessions: conversations.totalSessions,
      totalExchanges: conversations.totalExchanges,
      truncated: conversations.truncated,
      ...(conversations.nextSessionOffset !== undefined ? { nextSessionOffset: conversations.nextSessionOffset } : {}),
      items: conversations.items.map(hit => conversation(hit, !summary.query)),
    },
  };
}
