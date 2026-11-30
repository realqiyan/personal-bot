import type { PluginHostAdapter } from "../../../model/plugin-host.js";
import { parsePromptEvent, pluginWorkspaceRoot, promptHooks } from "../prompt-hooks.js";

const boundWorkspaceRoot = () => process.env.CLAUDE_PROJECT_DIR;

export async function claudeWorkspaceRoot(cwd: string, projectDirectory = boundWorkspaceRoot()): Promise<string> {
  return pluginWorkspaceRoot(projectDirectory || cwd);
}

export const claudeAdapter: PluginHostAdapter = {
  host: "claude",
  nativeRootAgents: false,
  nativeWorkspaceSkills: false,
  indexBundledSkills: true,
  initCommandHint: "pbot init",
  usage: "用法：pbot plugin claude init|status",
  boundWorkspaceRoot,
  resolveRoot(cwd) {
    return claudeWorkspaceRoot(cwd);
  },
  parseEvent: parsePromptEvent,
  ...promptHooks,
};
