import { spawn } from "node:child_process";
import { join } from "node:path";
import { packageRoot } from "../../common/paths.js";
import type { WorkspaceConfiguration } from "../../model/workspace-config.js";
import { shouldRefreshSearch } from "../../services/workspace/workspace-config.js";

export function refreshOnSessionStart(
  root: string, config: WorkspaceConfiguration, host: string, sessionId?: string,
): void {
  if (!shouldRefreshSearch(config) || process.env.PBOT_SUBAGENT_RUN_ID) return;

  // A hook exits immediately. Keep the indexer independent of its stdio and lifetime.
  const failed = () => console.warn("[personal-bot] 无法启动索引刷新，请运行 pbot search index 检查。");
  try {
    const child = spawn(process.execPath, [join(packageRoot, "lib/extension/search-refresh.js"), host, sessionId ?? ""], {
      cwd: root, detached: true, stdio: "ignore", windowsHide: true,
    });
    child.once("error", failed);
    child.unref();
  } catch { failed(); }
}
