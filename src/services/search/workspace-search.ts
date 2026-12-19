import { realpathSync } from "node:fs";
import { requireThat } from "../../common/validation.js";
import {
  searchGroupLimits,
  searchScopes,
  type SearchSourceAdapter,
  type SearchSourceContext,
  type WorkspaceSearchConversationsGroup,
  type WorkspaceSearchDocsGroup,
  type WorkspaceSearchQuery,
  type WorkspaceSearchResult,
  type WorkspaceSearchScope,
} from "../../model/search.js";
import { timeBounds } from "./conversation-timeline.js";
import { conversationSearchSource } from "./conversation-search.js";
import { docsSearchSource } from "./docs-search.js";
import { prepareWorkspaceVectorQuery } from "./semantic-index.js";

function normalizePrefix(prefix?: string): string | undefined {
  if (!prefix) return undefined;
  const cleaned = prefix.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleaned) return undefined;
  requireThat(!cleaned.split("/").includes(".."), "pathPrefix 不能包含 ..。");
  return cleaned;
}

export interface SearchWorkspaceOptions {
  /** Whether `.pbot/messages/` is enabled for this workspace (matches `features.messages`). */
  includeMessages?: boolean;
  /** Optional cancellation signal forwarded to external search subprocesses and embedding requests. */
  signal?: AbortSignal;
}

export interface WorkspaceSearchSources {
  docs: SearchSourceAdapter<"docs", WorkspaceSearchDocsGroup>;
  conversations: SearchSourceAdapter<"conversations", WorkspaceSearchConversationsGroup>;
}

const emptyDocsGroup = (): WorkspaceSearchDocsGroup => ({
  total: 0,
  truncated: false,
  items: [],
});

const emptyConversationsGroup = (): WorkspaceSearchConversationsGroup => ({
  totalSessions: 0,
  totalExchanges: 0,
  truncated: false,
  items: [],
});

/**
 * Create a unified workspace search facade that orchestrates independent source adapters in parallel.
 * New sources or pluggable backends can be composed here without coupling docs and conversation logic.
 */
export function createWorkspaceSearch(
  sources: WorkspaceSearchSources = { docs: docsSearchSource, conversations: conversationSearchSource },
) {
  return async function runWorkspaceSearch(
    root: string,
    query: WorkspaceSearchQuery = {},
    options: SearchWorkspaceOptions = {},
  ): Promise<WorkspaceSearchResult> {
    const { signal } = options;
    signal?.throwIfAborted();

    const includeMessages = options.includeMessages !== false;
    const exact = query.exact === true;

    if (query.limit !== undefined) {
      requireThat(
        Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= searchGroupLimits.max,
        `limit 必须是 1–${searchGroupLimits.max} 的整数。`,
      );
    }

    const prefix = normalizePrefix(query.pathPrefix);
    const hasMessageFilter = Boolean(query.host || query.from || query.to || query.sessionOffset !== undefined);
    const scope: WorkspaceSearchScope = query.scope ?? (
      prefix && !hasMessageFilter ? "docs" : hasMessageFilter && !prefix ? "messages" : "all"
    );
    requireThat((searchScopes as readonly string[]).includes(scope), `无效的搜索范围：${scope}`);

    const bounds = timeBounds(query);
    if (query.sessionOffset !== undefined) {
      requireThat(scope !== "docs" && Number.isSafeInteger(query.sessionOffset) && query.sessionOffset >= 0,
        "sessionOffset 仅用于对话分页，必须为非负整数。");
    }

    const realRoot = realpathSync(root);
    const trimmedQuery = (query.query ?? "").trim();
    const warnings: string[] = [];
    const engines: WorkspaceSearchResult["summary"]["engines"] = {};

    const wantDocs = scope === "docs" || (scope === "all" && (Boolean(trimmedQuery) || Boolean(prefix) || !includeMessages));
    const wantMessages = (scope === "messages" || scope === "all") && includeMessages;

    if (wantDocs && query.to !== undefined) {
      warnings.push("文档只提供当前内容。还原历史状态时请使用时间窗内的对话或有版本依据的资料。");
    }
    if (scope === "messages" && !includeMessages) {
      warnings.push("当前工作区已停用消息归档功能（features.messages: false）。");
    }

    const semantic = trimmedQuery && !exact
      ? await prepareWorkspaceVectorQuery(realRoot, trimmedQuery, {
        wantDocs,
        wantMessages,
        bounds,
        ...(query.host ? { host: query.host } : {}),
        ...(prefix ? { pathPrefix: prefix } : {}),
        ...(signal ? { signal } : {}),
      })
      : undefined;
    if (semantic?.warnings.length) {
      warnings.push(...semantic.warnings);
    }

    const baseContext: Omit<SearchSourceContext, "limit"> = {
      realRoot,
      query: trimmedQuery,
      exact,
      ...(prefix ? { pathPrefix: prefix } : {}),
      ...(query.host ? { host: query.host } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      includeMessages,
      ...(query.sessionOffset !== undefined ? { sessionOffset: query.sessionOffset } : {}),
      ...(semantic ? { semantic } : {}),
      ...(signal ? { signal } : {}),
    };

    const docsLimit = query.limit ?? searchGroupLimits.docsDefault;
    const conversationsLimit = query.limit ?? searchGroupLimits.conversationsDefault;

    const [docsOut, conversationsOut] = await Promise.all([
      wantDocs
        ? sources.docs.search({ ...baseContext, limit: docsLimit })
        : Promise.resolve(undefined),
      wantMessages
        ? sources.conversations.search({ ...baseContext, limit: conversationsLimit })
        : Promise.resolve(undefined),
    ]);

    if (docsOut) {
      if (docsOut.engine) engines.docs = docsOut.engine;
      warnings.push(...docsOut.warnings);
    }
    if (conversationsOut) {
      if (conversationsOut.engine) engines.messages = conversationsOut.engine;
      warnings.push(...conversationsOut.warnings);
    }

    const messageTimeRange = query.from || query.to
      ? { ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) }
      : undefined;

    return {
      summary: {
        query: trimmedQuery,
        scope,
        ...(messageTimeRange ? { messageTimeRange } : {}),
        engines,
        warnings: [...new Set(warnings)],
      },
      docs: docsOut?.group ?? emptyDocsGroup(),
      conversations: conversationsOut?.group ?? emptyConversationsGroup(),
    };
  };
}

/**
 * Unified workspace search across independent document and conversation search modules,
 * returning grouped results (`summary`, `docs`, `conversations`).
 */
export const searchWorkspace = createWorkspaceSearch();
