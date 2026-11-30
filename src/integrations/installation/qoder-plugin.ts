import { valid } from "semver";
import { object } from "../../common/json.js";
import type { HostInstallContext } from "../../model/installation.js";

export const qoderMarketplace = "personal-bot";
export const qoderRepository = "realqiyan/personal-bot";
export const qoderPluginId = `personal-bot@${qoderMarketplace}`;
const localId = "personal-bot@local";
export const localQoderDetail = (scope: string) =>
  `已按目录安装 ${localId}。切换 Git 市场时，在原工作区执行 qodercli plugin uninstall ${localId} --scope ${scope} --keep-data，再运行 pbot install qoder。`;

type QoderContext = Pick<HostInstallContext, "run" | "workspace">;
export interface QoderInstallation {
  id: string;
  scope: string;
  version: string;
}

const scopeRank: Record<string, number> = { project: 0, local: 1, user: 2 };

export async function listQoderPlugins(context: QoderContext, cli: string): Promise<QoderInstallation[]> {
  const raw = await context.run(cli, ["plugin", "list", "--json"], context.workspace);
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error("无法读取 Qoder 已安装插件列表。");
  const matches: QoderInstallation[] = [];
  for (const item of list) {
    if (!object(item) || (item.id !== qoderPluginId && item.id !== localId)) continue;
    if (typeof item.projectPath === "string" && item.projectPath && item.projectPath !== context.workspace) continue;
    if (typeof item.version !== "string" || !valid(item.version)) {
      throw new Error(`无法读取 ${item.id} 的安装版本。`);
    }
    const scope = typeof item.scope === "string" && item.scope ? item.scope : "user";
    matches.push({ id: item.id, scope, version: item.version });
  }
  return matches;
}

/** Prefer project scope over local, then user scope. */
export async function findQoderPlugin(context: QoderContext, cli: string): Promise<QoderInstallation | undefined> {
  const matches = await listQoderPlugins(context, cli);
  const market = matches.filter(entry => entry.id === qoderPluginId);
  const ordered = (market.length ? market : matches).slice().sort(
    (a, b) => (scopeRank[a.scope] ?? 9) - (scopeRank[b.scope] ?? 9),
  );
  return ordered[0];
}

export async function uninstallOtherQoderScopes(context: QoderContext, cli: string, targetScope: string): Promise<void> {
  const matches = await listQoderPlugins(context, cli);
  for (const entry of matches) {
    if (entry.id === qoderPluginId && entry.scope === targetScope) continue;
    await context.run(cli, ["plugin", "uninstall", entry.id, "--scope", entry.scope, "--keep-data"], context.workspace);
  }
}
