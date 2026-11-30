import { valid } from "semver";
import { object } from "../../common/json.js";
import type { HostInstallContext } from "../../model/installation.js";

export const codexMarketplace = "personal-bot";
export const codexPluginId = `personal-bot@${codexMarketplace}`;

type CodexContext = Pick<HostInstallContext, "run" | "workspace">;

export async function readCodexList(context: CodexContext, codex: string, kind: "marketplaces" | "plugins"): Promise<unknown> {
  const args = kind === "marketplaces" ? ["plugin", "marketplace", "list", "--json"] : ["plugin", "list", "--json", "--marketplace", codexMarketplace];
  return JSON.parse(await context.run(codex, args, context.workspace));
}

export async function installedCodexPlugin(context: CodexContext, codex: string) {
  const list = await readCodexList(context, codex, "plugins");
  if (!object(list) || !Array.isArray(list.installed)) throw new Error("无法读取 Codex 已安装插件列表。");
  const installed: unknown[] = list.installed;
  const entry = installed.find(item => object(item) && item.pluginId === codexPluginId && item.installed !== false);
  if (!object(entry)) return undefined;
  if (typeof entry.version !== "string" || !valid(entry.version)) throw new Error("无法读取 Codex 插件的已安装版本。");
  return {
    version: entry.version,
    enabled: entry.enabled !== false,
    sourceType: object(entry.marketplaceSource) ? entry.marketplaceSource.sourceType : undefined,
    path: object(entry.source) && typeof entry.source.path === "string" ? entry.source.path : undefined,
  };
}

export async function addCodexPlugin(context: CodexContext, codex: string): Promise<string> {
  const raw = await context.run(codex, ["plugin", "add", codexPluginId, "--json"], context.workspace);
  const result: unknown = JSON.parse(raw);
  if (!object(result) || result.pluginId !== codexPluginId || typeof result.version !== "string" || !valid(result.version)) {
    throw new Error(`Codex 未返回 ${codexPluginId} 的安装版本。`);
  }
  return result.version;
}
