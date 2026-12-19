import { readWorkspaceConfig, workspaceFeatures, shouldRefreshSearch } from "../../services/workspace/workspace-config.js";
import { syncWorkspaceSearchIndex } from "../../services/search/semantic-index.js";

async function refresh() {
  const [host, sessionId] = process.argv.slice(2);
  const root = process.cwd();
  const config = await readWorkspaceConfig(root);
  if (!host || !shouldRefreshSearch(config) || process.env.PBOT_SUBAGENT_RUN_ID) return;
  await syncWorkspaceSearchIndex(root, {
    includeMessages: workspaceFeatures(config).messages,
    ...(sessionId ? { skipSession: { host, sessionId } } : {}),
    startup: true,
  });
}

void refresh().catch(error => {
  if (error?.code !== "PBOT_SEARCH_INDEX_BUSY") process.exitCode = 1;
});
