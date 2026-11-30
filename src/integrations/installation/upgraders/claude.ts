import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";
import {
  claudeMarketplace,
  listClaudePlugins,
  parseClaudePluginList,
  selectClaudePlugin,
  uninstallOtherClaudeScopes,
  type ClaudePluginEntry,
} from "../claude-plugin.js";
import { checkInstalledVersion, marketplaceUpdate } from "../upgrade-version.js";

export { parseClaudePluginList, selectClaudePlugin, type ClaudePluginEntry };

export const claudeUpgrader: HostUpgrader = {
  host: "claude",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const claude = context.env.PBOT_CLAUDE_COMMAND || await context.findExecutable("claude");
    if (!claude) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未找到 Claude Code CLI（claude），已跳过。",
      };
    }
    let entries: ClaudePluginEntry[];
    try {
      entries = await listClaudePlugins(context, claude);
    } catch (error) {
      return {
        host: this.host,
        state: "failed",
        detail: `查询 Claude 插件列表失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const entry = selectClaudePlugin(entries);
    if (!entry) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未在 Claude 插件列表中找到 personal-bot，已跳过。",
      };
    }
    const targetScope = context.options.scope ?? "project";
    const inTarget = entries.find(item => (item.scope ?? "user") === targetScope);
    const hasOtherScopes = entries.some(item => (item.scope ?? "user") !== targetScope);
    const installedVersion = (inTarget ?? entry).version;
    const scopeAligned = Boolean(inTarget) && !hasOtherScopes;
    const current = checkInstalledVersion(this.host, targetScope, installedVersion, context.targetVersion, Boolean(context.forcePlugins) || !scopeAligned);
    if (current) return current;

    const atIndex = entry.id.indexOf("@");
    const marketplace = atIndex > 0 ? entry.id.slice(atIndex + 1) : undefined;
    if (marketplace) {
      await context.run(claude, ["plugin", "marketplace", "update", marketplace], context.workspace);
    }
    if (inTarget) {
      await context.run(claude, ["plugin", "update", inTarget.id, "--yes", "--scope", targetScope], context.workspace);
    } else if (marketplace) {
      await context.run(claude, ["plugin", "install", entry.id, "--scope", targetScope, "--yes"], context.workspace);
    } else {
      await context.run(
        claude,
        ["plugin", "install", "personal-bot", "--marketplace", claudeMarketplace, "--scope", targetScope, "--yes"],
        context.workspace,
      );
    }
    if (hasOtherScopes) {
      await uninstallOtherClaudeScopes(context, claude, targetScope);
    }
    const refreshed = await listClaudePlugins(context, claude);
    const updated = refreshed.find(item => (item.scope ?? "user") === targetScope);
    const result = marketplaceUpdate(this.host, targetScope, installedVersion, updated?.version, context.targetVersion, "重启 Claude Code 会话使新版本生效。");
    if (!scopeAligned && result.state === "up-to-date") {
      return { ...result, state: "updated", detail: `已迁移到 ${targetScope} 作用域（${result.version}）。`, nextStep: "重启 Claude Code 会话使新版本生效。" };
    }
    return result;
  },
};
