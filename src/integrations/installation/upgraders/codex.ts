import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gte, lt, valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";

interface CodexPluginEntry {
  id: string;
  name?: string;
  version?: string;
  installed?: boolean;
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

function parsePluginList(raw: string): CodexPluginEntry[] {
  const parsed: unknown = JSON.parse(raw);
  const items = Array.isArray(parsed)
    ? parsed
    : object(parsed) && Array.isArray(parsed.installed)
      ? parsed.installed
      : object(parsed) && Array.isArray(parsed.plugins)
        ? parsed.plugins
        : [];
  const entries: CodexPluginEntry[] = [];
  for (const item of items) {
    if (!object(item)) continue;
    const id = typeof item.pluginId === "string"
      ? item.pluginId
      : typeof item.id === "string"
        ? item.id
        : typeof item.name === "string"
          ? item.name
          : undefined;
    if (!id) continue;
    entries.push({
      id,
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.version === "string" ? { version: item.version } : {}),
      ...(typeof item.installed === "boolean" ? { installed: item.installed } : {}),
    });
  }
  return entries;
}

function isMissingMarketplaceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /marketplace.*(not found|unknown|does not exist|not configured)|unknown marketplace/i.test(message);
}

export const codexUpgrader: HostUpgrader = {
  host: "codex",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
    if (!codex) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未找到 Codex CLI（codex），已跳过。",
      };
    }
    let entries: CodexPluginEntry[];
    try {
      const raw = await context.run(codex, ["plugin", "list", "-m", "pbot-local", "--json"], context.workspace);
      entries = parsePluginList(raw);
    } catch (error) {
      if (isMissingMarketplaceError(error)) {
        return {
          host: this.host,
          state: "skipped",
          detail: "未在 Codex 插件列表中找到 personal-bot，已跳过。",
        };
      }
      return {
        host: this.host,
        state: "failed",
        detail: `查询 Codex 插件列表失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const entry = entries.find(item =>
      item.installed !== false
      && (item.name === "personal-bot" || item.id === "personal-bot" || item.id.startsWith("personal-bot@")));
    if (!entry) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未在 Codex 插件列表中找到 personal-bot，已跳过。",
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
    const marketplaceDir = join(context.packageRoot, "lib", "codex-marketplace");
    const bundledVersion = await readManifestVersion(join(marketplaceDir, "plugins", "personal-bot", ".codex-plugin", "plugin.json"));
    if (!bundledVersion) {
      return {
        host: this.host,
        state: "skipped",
        ...(installedVersion ? { previousVersion: installedVersion } : {}),
        detail: `缺少 Codex 插件构建产物：${marketplaceDir}`,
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
    try {
      await context.run(codex, ["plugin", "marketplace", "add", marketplaceDir], context.workspace);
    } catch {
      // Marketplace may already be registered; proceed to re-install the plugin from it.
    }
    await context.run(codex, ["plugin", "add", "personal-bot@pbot-local"], context.workspace);
    return {
      host: this.host,
      state: "updated",
      ...(installedVersion ? { previousVersion: installedVersion } : {}),
      version: bundledVersion,
      scope: "user",
      detail: `已通过 codex plugin add 更新到 ${bundledVersion}。`,
      nextStep: "重启 Codex 会话；若 hooks 有变化，请在 Codex /hooks 中重新核对信任。",
    };
  },
};
