import type { WorkspaceSearchQuery, WorkspaceSearchResult } from "../../model/search.js";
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
