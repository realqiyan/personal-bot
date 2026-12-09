import type { PluginHostAdapter } from "../../../model/plugin-host.js";
import { parsePromptEvent, pluginWorkspaceRoot, promptHooks } from "../prompt-hooks.js";

const boundWorkspaceRoot = () =>
  process.env.QODER_PROJECT_DIR ||
  process.env.PBOT_WORKSPACE_ROOT ||
  (process.env.QODER_CLI === "1" ? process.cwd() : undefined);

export const qoderAdapter: PluginHostAdapter = {
  host: "qoder",
  mcpClientRoots: true,
  nativeRootAgents: true,
  nativeWorkspaceSkills: true,
  indexBundledSkills: true,
  initCommandHint: "pbot init",
  usage: "用法：pbot plugin qoder init|status",
  boundWorkspaceRoot,
  resolveRoot(cwd) {
    return pluginWorkspaceRoot(boundWorkspaceRoot() || cwd);
  },
  parseEvent: parsePromptEvent,
  ...promptHooks,
};
