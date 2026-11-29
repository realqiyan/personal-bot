import { gte, valid } from "semver";
import { object } from "../../../common/json.js";
import { pluginVersion } from "../../../common/version.js";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";
import { marketplaceUpdate } from "../marketplace-update.js";

export interface ClaudePluginEntry {
  id: string;
  version?: string;
  scope?: string;
}

export function parseClaudePluginList(raw: string, workspace: string): ClaudePluginEntry[] {
  const parsed: unknown = JSON.parse(raw);
  const items = Array.isArray(parsed)
    ? parsed
    : object(parsed) && Array.isArray(parsed.plugins)
      ? parsed.plugins
      : [];
  const entries: ClaudePluginEntry[] = [];
  for (const item of items) {
    if (!object(item)) continue;
    if (typeof item.projectPath === "string" && item.projectPath && item.projectPath !== workspace) continue;
    const id = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : undefined;
    if (!id) continue;
    entries.push({
      id,
      ...(typeof item.version === "string" ? { version: item.version } : {}),
      ...(typeof item.scope === "string" ? { scope: item.scope } : {}),
    });
  }
  return entries;
}

export function selectClaudePlugin(entries: ClaudePluginEntry[]): ClaudePluginEntry | undefined {
  const candidates = entries.filter(entry => entry.id === "personal-bot" || entry.id.startsWith("personal-bot@"));
  return candidates.find(entry => entry.scope === "user") ?? candidates[0];
}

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
      const raw = await context.run(claude, ["plugin", "list", "--json"], context.workspace);
      entries = parseClaudePluginList(raw, context.workspace);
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
    const installedVersion = entry.version;
    const scope = entry.scope ?? "user";
    const requiredShell = context.requestedVersion ?? pluginVersion;
    if (!context.forcePlugins && installedVersion && valid(installedVersion) && gte(installedVersion, requiredShell)) {
      return {
        host: this.host,
        state: "up-to-date",
        previousVersion: installedVersion,
        version: installedVersion,
        scope,
        detail: "薄壳版本已是最新（运行时由本机 pbot CLI 提供）。",
      };
    }
    const atIndex = entry.id.indexOf("@");
    const marketplace = atIndex > 0 ? entry.id.slice(atIndex + 1) : undefined;
    if (marketplace) {
      await context.run(claude, ["plugin", "marketplace", "update", marketplace], context.workspace);
    }
    const updateArgs = ["plugin", "update", entry.id, "--yes"];
    if (entry.scope) updateArgs.push("--scope", entry.scope);
    await context.run(claude, updateArgs, context.workspace);
    const raw = await context.run(claude, ["plugin", "list", "--json"], context.workspace);
    const updated = parseClaudePluginList(raw, context.workspace).find(item => item.id === entry.id && item.scope === entry.scope);
    return marketplaceUpdate(this.host, scope, installedVersion, updated?.version, requiredShell, "重启 Claude Code 会话使新版本生效。");
  },
};
