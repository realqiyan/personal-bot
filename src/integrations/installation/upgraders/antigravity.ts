import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gte, lt, valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";

interface AntigravityPluginEntry {
  name: string;
  version?: string;
}

async function readManifestVersion(path: string): Promise<string | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    return object(data) && typeof data.version === "string" && valid(data.version) ? data.version : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function parsePluginList(raw: string): AntigravityPluginEntry[] {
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
    let entries: AntigravityPluginEntry[];
    try {
      const raw = await context.run(agy, ["plugin", "list", "--json"], context.workspace);
      entries = parsePluginList(raw);
    } catch (error) {
      return {
        host: this.host,
        state: "failed",
        detail: `查询 Antigravity 插件列表失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const entry = entries.find(item => item.name === "personal-bot");
    if (!entry) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未在 Antigravity 插件列表中找到 personal-bot，已跳过。",
      };
    }
    const installedVersion = entry.version;
    if (installedVersion && valid(installedVersion) && gte(installedVersion, context.targetVersion)) {
      return {
        host: this.host,
        state: "up-to-date",
        previousVersion: installedVersion,
        version: installedVersion,
        scope: "user",
        detail: "已是最新版本。",
      };
    }
    const pluginDir = join(context.packageRoot, "lib", "antigravity-plugin");
    const bundledVersion = await readManifestVersion(join(pluginDir, "plugin.json"));
    if (!bundledVersion) {
      return {
        host: this.host,
        state: "skipped",
        ...(installedVersion ? { previousVersion: installedVersion } : {}),
        detail: `缺少 Antigravity 插件构建产物：${pluginDir}`,
      };
    }
    if (lt(bundledVersion, context.targetVersion)) {
      return {
        host: this.host,
        state: "skipped",
        ...(installedVersion ? { previousVersion: installedVersion } : {}),
        detail: `当前本地包产物版本为 ${bundledVersion}，低于目标版本 ${context.targetVersion}；请先更新全局 personal-bot 包。`,
      };
    }
    await context.run(agy, ["plugin", "install", pluginDir], context.workspace);
    return {
      host: this.host,
      state: "updated",
      ...(installedVersion ? { previousVersion: installedVersion } : {}),
      version: bundledVersion,
      scope: "user",
      detail: `已通过 agy plugin install 更新到 ${bundledVersion}。`,
      nextStep: "重启 Antigravity 会话使新版本生效。",
    };
  },
};
