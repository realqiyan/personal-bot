import type { WorkspaceSearchQuery, WorkspaceSearchResult, WorkspaceThreadQuery, WorkspaceThreadResult } from "../../model/search.js";
import { readWorkspaceThread } from "../../services/search/conversation-thread.js";
import { searchWorkspace } from "../../services/search/workspace-search.js";

export async function executeSearch(
  root: string,
  args: WorkspaceSearchQuery,
  signal?: AbortSignal,
): Promise<WorkspaceSearchResult> {
  signal?.throwIfAborted();
  return searchWorkspace(root, args, signal ? { signal } : {});
}

export function executeThread(
  root: string,
  args: WorkspaceThreadQuery,
  signal?: AbortSignal,
): WorkspaceThreadResult {
  signal?.throwIfAborted();
  return readWorkspaceThread(root, args);
}
