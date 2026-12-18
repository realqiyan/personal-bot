import type { MessageHost } from "./message.js";

export const searchScopes = ["all", "docs", "messages"] as const;
export type WorkspaceSearchScope = typeof searchScopes[number];

export const searchModes = ["auto", "hybrid", "bm25", "exact"] as const;
export type WorkspaceSearchMode = typeof searchModes[number];

export type WorkspaceSearchEngine = "qmd-query" | "qmd-search" | "rg" | "node";

export const searchPageLimits = {
  default: 20,
  max: 50,
} as const;

export interface WorkspaceSearchQuery {
  query?: string;
  scope?: WorkspaceSearchScope;
  mode?: WorkspaceSearchMode;
  pathPrefix?: string;
  host?: MessageHost;
  sessionId?: string;
  from?: string;
  to?: string;
  offset?: number;
  limit?: number;
}

export interface WorkspaceDocMatch {
  kind: "doc";
  path: string;
  title: string;
  line?: number;
  snippet: string;
  score?: number;
  collection?: string;
  engine: WorkspaceSearchEngine;
}

export interface WorkspaceMessageMatch {
  kind: "session" | "exchange";
  path: string;
  line?: number;
  host: MessageHost;
  id: string;
  sessionId: string;
  name: string;
  from: string;
  to: string;
  completed: boolean;
  snippet: string;
  engine: WorkspaceSearchEngine;
}

export type WorkspaceSearchMatch = WorkspaceDocMatch | WorkspaceMessageMatch;

export interface WorkspaceSearchResult {
  matches: WorkspaceSearchMatch[];
  total: number;
  nextOffset: number | null;
  engines: {
    docs?: WorkspaceSearchEngine;
    messages?: WorkspaceSearchEngine;
  };
  warnings: string[];
}
