import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { gte, lt, valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";

interface QoderPluginEntry {
  id: string;
  name?: string;
  version?: string;
  scope?: string;
  projectPath?: string;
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

function parsePluginList(raw: string): QoderPluginEntry[] {
  const parsed: unknown = JSON.parse(raw);
  const items = Array.isArray(parsed)
    ? parsed
    : object(parsed) && Array.isArray(parsed.plugins)
      ? parsed.plugins
      : [];
  const entries: QoderPluginEntry[] = [];
  for (const item of items) {
    if (!object(item)) continue;
    const id = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : undefined;
    if (!id) continue;
    entries.push({
      id,
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.version === "string" ? { version: item.version } : {}),
      ...(typeof item.scope === "string" ? { scope: item.scope } : {}),
      ...(typeof item.projectPath === "string" ? { projectPath: item.projectPath } : {}),
    });
  }
  return entries;
}

async function resolvePathSafe(value: string): Promise<string> {
  try { return await realpath(value); } catch { return value; }
}

async function selectMatchingEntry(entries: QoderPluginEntry[], workspace: string): Promise<QoderPluginEntry | undefined> {
  const canonicalWorkspace = await resolvePathSafe(workspace);
  const candidates = entries.filter(entry =>
    entry.name === "personal-bot" || entry.id === "personal-bot" || entry.id.startsWith("personal-bot@"));
  if (!candidates.length) return undefined;
  const scopedMatches: QoderPluginEntry[] = [];
  for (const entry of candidates) {
    if (!entry.projectPath) {
      scopedMatches.push(entry);
      continue;
    }
    if (await resolvePathSafe(entry.projectPath) === canonicalWorkspace) scopedMatches.push(entry);
  }
  const priority = new Map<string, number>([["local", 0], ["project", 1], ["user", 2]]);
  scopedMatches.sort((a, b) => (priority.get(a.scope ?? "") ?? 9) - (priority.get(b.scope ?? "") ?? 9));
  return scopedMatches[0];
}

export const qoderUpgrader: HostUpgrader = {
  host: "qoder",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const qodercli = context.env.PBOT_QODER_COMMAND || await context.findExecutable("qodercli");
    if (!qodercli) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未找到 Qoder CLI（qodercli），已跳过。",
      };
    }
    let entries: QoderPluginEntry[];
    try {
      const raw = await context.run(qodercli, ["plugin", "list", "--json"], context.workspace);
      entries = parsePluginList(raw);
    } catch (error) {
      return {
        host: this.host,
        state: "failed",
        detail: `查询 Qoder CLI 插件列表失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const entry = await selectMatchingEntry(entries, context.workspace);
    if (!entry) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未在 Qoder CLI 插件列表中找到 personal-bot，已跳过。",
      };
    }
    const installedVersion = entry.version;
    const scope = entry.scope ?? "user";
    if (installedVersion && valid(installedVersion) && gte(installedVersion, context.targetVersion)) {
      return {
        host: this.host,
        state: "up-to-date",
        previousVersion: installedVersion,
        version: installedVersion,
        scope,
        detail: "已是最新版本。",
      };
    }
    const pluginDir = join(context.packageRoot, "lib", "qoder-plugin");
    const bundledVersion = await readManifestVersion(join(pluginDir, ".qoder-plugin", "plugin.json"));
    if (!bundledVersion) {
      return {
        host: this.host,
        state: "skipped",
        ...(installedVersion ? { previousVersion: installedVersion } : {}),
        scope,
        detail: `缺少 Qoder CLI 插件构建产物：${pluginDir}`,
      };
    }
    if (lt(bundledVersion, context.targetVersion)) {
      return {
        host: this.host,
        state: "skipped",
        ...(installedVersion ? { previousVersion: installedVersion } : {}),
        scope,
        detail: `当前本地包产物版本为 ${bundledVersion}，低于目标版本 ${context.targetVersion}；请先更新全局 personal-bot 包。`,
      };
    }
    await context.run(qodercli, ["plugin", "install", pluginDir, "--scope", scope], context.workspace);
    return {
      host: this.host,
      state: "updated",
      ...(installedVersion ? { previousVersion: installedVersion } : {}),
      version: bundledVersion,
      scope,
      detail: `已按原有作用域（${scope}）通过 qodercli plugin install 更新到 ${bundledVersion}。`,
      nextStep: "重启 Qoder CLI 会话使新版本生效。",
    };
  },
};
