import { join } from "node:path";
import type { MessageArchive } from "../../model/message.js";
import type {
  MessageBackendCandidate, MessageSearchBackend, SearchEngineName, SearchSourceAdapter, SearchSourceContext,
  SearchSourceOutput, WorkspaceSearchConversationsGroup,
} from "../../model/search.js";
import { workspaceMessageFiles } from "../messages/workspace-messages.js";
import { conversationBackend } from "./conversation-backend.js";
import { pageSessions, presentSession, rankSession, type RankedSession } from "./conversation-evidence.js";
import { instant, timeBounds } from "../messages/message-window.js";
import { projectTimeline, type Timeline } from "./conversation-timeline.js";
import { analyzeLexicalQuery } from "./lexical.js";

const pagePreviewChars = 3_600;

/** One corpus per request. Candidate engines see only the projected exchanges that thread can read. */
export function createConversationSearchSource(
  backend: MessageSearchBackend = conversationBackend,
): SearchSourceAdapter<"conversations", WorkspaceSearchConversationsGroup> {
  return {
    key: "conversations",
    async search(context: SearchSourceContext): Promise<SearchSourceOutput<WorkspaceSearchConversationsGroup>> {
      const { realRoot, query, exact, signal, host, limit, sessionOffset = 0 } = context;
      signal?.throwIfAborted();
      const bounds = timeBounds(context);
      const files = workspaceMessageFiles(realRoot);
      const warnings = new Set<string>();
      const notice = files.migrationNotice();
      if (notice) warnings.add(notice);

      const vectors = context.semantic?.messages ?? [];
      const prefilter = query
        ? files.searchCandidateAnyWithPaths(analyzeLexicalQuery(query, exact).prefilterTerms, vectors.map(item => item.relPath))
        : { items: files.listWithPaths(host), engine: "node" as const };
      for (const warning of files.warnings) warnings.add(warning);
      const located = new Map(prefilter.items.map(item => [item.archive.id, item]));

      const corpus = new Map<string, MessageArchive>();
      const timelines = new Map<string, Timeline>();
      for (const [id, { archive }] of located) {
        signal?.throwIfAborted();
        if (host && archive.host !== host) continue;
        const timeline = projectTimeline(archive, bounds);
        if (!timeline.byId.size) continue;
        corpus.set(id, timeline.archive);
        timelines.set(id, timeline);
      }
      let engine: SearchEngineName = prefilter.engine;
      const candidates = new Map<string, MessageBackendCandidate[]>();
      if (query) {
        const result = await backend.search({
          archives: corpus, query, exact,
          vectorCandidates: vectors.filter(item => {
            const timeline = timelines.get(item.archiveId);
            // A full-turn embedding would expose text on the other side of the cutoff.
            return timeline?.byId.has(item.exchangeId) && !timeline.partialIds.has(item.exchangeId);
          }),
          ...(signal ? { signal } : {}),
        });
        if (result.engine !== "lexical" || (!exact && prefilter.engine === "rg")) engine = result.engine;
        for (const warning of result.warnings) warnings.add(warning);
        for (const candidate of result.candidates) {
          const list = candidates.get(candidate.archiveId) ?? [];
          list.push(candidate);
          candidates.set(candidate.archiveId, list);
        }
      }

      const sessions: RankedSession[] = [];
      let totalExchanges = 0;
      for (const [id, timeline] of timelines) {
        signal?.throwIfAborted();
        const path = ".pbot/messages/" + located.get(id)!.relPath;
        const session = rankSession(timeline, path, candidates.get(id) ?? [], !query);
        if (!session) continue;
        sessions.push(session);
        totalExchanges += query ? session.matches.size : timeline.byId.size;
      }
      const times = sessions.flatMap(session => [session.timeline.span.from, session.timeline.span.to])
        .filter(Boolean).sort((a, b) => instant(a) - instant(b));
      const selected = pageSessions(sessions, sessionOffset, limit, !query || exact);
      for (const session of selected) {
        for (const warning of session.timeline.warnings) warnings.add(warning);
      }
      // Share space for optional context after the primary hit, reply and branch tip.
      const allowance = Math.floor(pagePreviewChars / Math.max(1, selected.length));
      const items = selected.map(session => presentSession(session, join(realRoot, session.path), context, exact, allowance));
      const next = sessionOffset + items.length;
      const truncated = sessions.length > items.length || items.some(item =>
        item.omittedMatches > 0 || item.branches > item.timelines.filter(t => t.branch > 0).length ||
        item.timelines.some(path => path.gaps.length || path.turns.some(turn => turn.truncated)));
      return {
        group: {
          totalSessions: sessions.length, totalExchanges, truncated,
          ...(next < sessions.length ? { nextSessionOffset: next } : {}),
          ...(times.length ? { timeSpan: { earliest: times[0]!, latest: times.at(-1)! } } : {}),
          items,
        },
        engine, warnings: [...warnings],
      };
    },
  };
}

export const conversationSearchSource = createConversationSearchSource();
