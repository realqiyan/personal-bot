import type { WorkspaceThreadQuery, WorkspaceThreadResult } from "../../model/search.js";
import { readWorkspaceThread } from "../../services/search/conversation-thread.js";
import { searchWorkspace } from "../../services/search/workspace-search.js";
import type { SearchInput } from "./contract.js";
import { searchPreview } from "./preview.js";

export async function executeSearch(
  root: string,
  { full, ...args }: SearchInput,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const result = await searchWorkspace(root, args, signal ? { signal } : {});
  return full ? result : searchPreview(result);
}

export function executeThread(
  root: string,
  args: WorkspaceThreadQuery,
  signal?: AbortSignal,
): WorkspaceThreadResult {
  signal?.throwIfAborted();
  return readWorkspaceThread(root, args);
}
