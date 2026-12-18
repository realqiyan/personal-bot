import type { WorkspaceSearchQuery, WorkspaceSearchResult, WorkspaceThreadQuery, WorkspaceThreadResult } from "../../model/search.js";
import { readWorkspaceThread } from "../../services/search/conversation-thread.js";
import { searchWorkspace, type SearchWorkspaceOptions } from "../../services/search/workspace-search.js";

export async function executeSearch(
  root: string,
  args: WorkspaceSearchQuery,
  options: SearchWorkspaceOptions = {},
  signal?: AbortSignal,
): Promise<WorkspaceSearchResult> {
  signal?.throwIfAborted();
  return searchWorkspace(root, args, { ...options, ...(signal ? { signal } : {}) });
}

export function executeThread(
  root: string,
  args: WorkspaceThreadQuery,
  signal?: AbortSignal,
): WorkspaceThreadResult {
  signal?.throwIfAborted();
  return readWorkspaceThread(root, args);
}
