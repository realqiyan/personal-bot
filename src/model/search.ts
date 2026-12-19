import type { MessageArchive, MessageHost } from "./message.js";

export const searchScopes = ["all", "docs", "messages"] as const;
export type WorkspaceSearchScope = typeof searchScopes[number];

export const searchGroupLimits = {
  docsDefault: 8,
  conversationsDefault: 6,
  max: 50,
} as const;

export const threadViews = ["turns", "user_only"] as const;
export type WorkspaceThreadView = typeof threadViews[number];

export const threadLimits = {
  defaultBefore: 1,
  maxBefore: 20,
  defaultAfter: 6,
  maxAfter: 30,
  defaultTurns: 10,
  defaultUserOnlyTurns: 50,
  maxTurns: 100,
  pageChars: 24_000,
  assistantChars: 3_000,
} as const;

export const searchEngineNames = ["hybrid", "vector", "rg", "lexical", "node"] as const;
export type SearchEngineName = typeof searchEngineNames[number];

export const conversationHitSpeakers = ["user", "assistant", "both", "title", "semantic"] as const;
export type ConversationHitSpeaker = typeof conversationHitSpeakers[number];

export interface WorkspaceSearchQuery {
  query?: string;
  scope?: WorkspaceSearchScope;
  from?: string;
  to?: string;
  pathPrefix?: string;
  host?: MessageHost;
  exact?: boolean;
  limit?: number;
  sessionOffset?: number;
}

export interface DocSearchHit {
  path: string;
  title: string;
  line?: number;
  snippet: string;
  /** Filesystem creation timestamp when supported by the OS/filesystem; never parsed from filenames. */
  createdAt?: string;
  /** Filesystem last-modified timestamp (mtime). */
  updatedAt: string;
  score?: number;
}

/** A missing speaker marks surrounding context, not a query match. */
export interface TimelinePreview {
  id: string;
  turn: number;
  from: string;
  to: string;
  speaker?: ConversationHitSpeaker;
  completed: boolean;
  line?: number;
  snippet: string;
  truncated: boolean;
}

export interface ConversationTimeline {
  branch: number;
  branchTurns: number;
  turns: TimelinePreview[];
  gaps: { fromTurn: number; toTurn: number }[];
  read: WorkspaceThreadQuery;
}

export interface ConversationSearchHit {
  id: string;
  host: MessageHost;
  path: string;
  title: string;
  from: string;
  to: string;
  branches: number;
  score?: number;
  matchedTurns: number;
  omittedMatches: number;
  timelines: ConversationTimeline[];
}

export interface WorkspaceSearchDocsGroup {
  total: number;
  truncated: boolean;
  items: DocSearchHit[];
}

export interface WorkspaceSearchConversationsGroup {
  totalSessions: number;
  nextSessionOffset?: number;
  totalExchanges: number;
  truncated: boolean;
  timeSpan?: {
    earliest: string;
    latest: string;
  };
  items: ConversationSearchHit[];
}

export interface WorkspaceSearchResult {
  summary: {
    query: string;
    scope: WorkspaceSearchScope;
    messageTimeRange?: {
      from?: string;
      to?: string;
    };
    engines: {
      docs?: SearchEngineName;
      messages?: SearchEngineName;
    };
    warnings: string[];
  };
  docs: WorkspaceSearchDocsGroup;
  conversations: WorkspaceSearchConversationsGroup;
}

export interface WorkspaceThreadQuery {
  id: string;
  from?: string;
  to?: string;
  view?: WorkspaceThreadView;
  branch?: number;
  before?: number;
  after?: number;
  fromTurn?: number;
  expectedTurnId?: string;
  limit?: number;
}

export interface ThreadBranchSummary {
  branch: number;
  turns: number;
  from: string;
  to: string;
  divergedAfterTurn?: number;
  containsAnchor?: boolean;
  lastUserPreview: string;
}

export interface ThreadTurn {
  id: string;
  turn: number;
  from: string;
  to: string;
  completed: boolean;
  line?: number;
  isAnchor?: boolean;
  inputs: string[];
  inputTimes?: string[];
  assistant?: string;
  assistantTruncated?: boolean;
}

export interface WorkspaceThreadResult {
  id: string;
  host: MessageHost;
  path: string;
  title: string;
  from: string;
  to: string;
  view: WorkspaceThreadView;
  branch: number;
  totalBranches: number;
  branchTurns: number;
  unbranched?: boolean;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  next?: WorkspaceThreadQuery;
  turns: ThreadTurn[];
  branchesSummary?: ThreadBranchSummary[];
  warnings: string[];
}

export interface VectorDocCandidate {
  path: string;
  line: number;
  title: string;
  score: number;
}

export interface VectorMessageCandidate {
  relPath: string;
  archiveId: string;
  exchangeId: string;
  chunk: number;
  score: number;
}

export interface SemanticQueryCandidates {
  docs: VectorDocCandidate[];
  messages: VectorMessageCandidate[];
  warnings: string[];
}

/** Internal extension contracts for horizontally composable sources and vertically pluggable backends. */
export interface SearchSourceContext {
  realRoot: string;
  query: string;
  exact: boolean;
  limit: number;
  sessionOffset?: number;
  pathPrefix?: string;
  host?: MessageHost;
  from?: string;
  to?: string;
  semantic?: SemanticQueryCandidates;
  signal?: AbortSignal;
}

export interface SearchSourceOutput<TGroup> {
  group: TGroup;
  engine?: SearchEngineName;
  warnings: string[];
}

export interface SearchSourceAdapter<TKey extends string, TGroup> {
  readonly key: TKey;
  search(context: SearchSourceContext): Promise<SearchSourceOutput<TGroup>>;
}

export interface MessageBackendCandidate {
  archiveId: string;
  exchangeId: string;
  score: number;
  speaker: ConversationHitSpeaker;
  matchedTokens: string[];
  /** Time of the latest user input that independently matched this query. */
  userTime?: string;
}

export interface MessageSearchBackendRequest {
  /** Already restricted to the requested host and event window. */
  archives: ReadonlyMap<string, MessageArchive>;
  query: string;
  exact: boolean;
  vectorCandidates?: readonly VectorMessageCandidate[];
  signal?: AbortSignal;
}

export interface MessageSearchBackendResult {
  candidates: MessageBackendCandidate[];
  engine: SearchEngineName;
  warnings: string[];
}

export interface MessageSearchBackend {
  readonly name: string;
  search(request: MessageSearchBackendRequest): Promise<MessageSearchBackendResult>;
}
