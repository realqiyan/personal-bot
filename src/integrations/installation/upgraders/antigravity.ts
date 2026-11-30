import { object } from "../../../common/json.js";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";
import { installNpmPlugin } from "../npm-plugin.js";
import { checkInstalledVersion } from "../upgrade-version.js";

interface AntigravityPluginEntry {
  name: string;
  version?: string;
}

export function parseAntigravityPluginList(raw: string): AntigravityPluginEntry[] {
  const parsed: unknown = JSON.parse(raw);
  const items = Array.isArray(parsed)
    ? parsed
    : object(parsed) && Array.isArray(parsed.plugins)
      ? parsed.plugins
      : [];
  const entries: AntigravityPluginEntry[] = [];
  for (const item of items) {
    if (!object(item) || typeof item.name !== "string") continue;
    entries.push({
      name: item.name,
      ...(typeof item.version === "string" ? { version: item.version } : {}),
    });
  }
  return entries;
}

export const antigravityUpgrader: HostUpgrader = {
  host: "antigravity",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const agy = context.env.PBOT_AGY_COMMAND || await context.findExecutable("agy");
    if (!agy) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未找到 Antigravity CLI（agy），已跳过。",
      };
    }
    const installedPlugin = async () => {
      const raw = await context.run(agy, ["plugin", "list", "--json"], context.workspace);
      return parseAntigravityPluginList(raw).find(item => item.name === "personal-bot");
    };
    let entry: AntigravityPluginEntry | undefined;
    try {
      entry = await installedPlugin();
    } catch (error) {
      return {
        host: this.host,
        state: "failed",
        detail: `查询 Antigravity 插件列表失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!entry) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未在 Antigravity 插件列表中找到 personal-bot，已跳过。",
      };
    }
    const installedVersion = entry.version;
    const current = checkInstalledVersion(this.host, "user", installedVersion, context.targetVersion);
    if (current) return current;
    await installNpmPlugin(context, context.targetVersion, "antigravity-plugin", "plugin.json",
      dir => context.run(agy, ["plugin", "install", dir], context.workspace));
    const version = (await installedPlugin())?.version;
    const previous = { host: this.host, scope: "user", ...(installedVersion ? { previousVersion: installedVersion } : {}) };
    if (version !== context.targetVersion) {
      return {
        ...previous, state: "failed", ...(version ? { version } : {}),
        detail: `Antigravity 的实际安装版本为 ${version ?? "未知"}，目标版本为 ${context.targetVersion}。`,
      };
    }
    return {
      ...previous, state: "updated", version,
      detail: `已通过 agy plugin install 更新到 ${version}。`,
      nextStep: "重启 Antigravity 会话使新版本生效。",
    };
  },
};
