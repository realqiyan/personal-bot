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

export async function findQoderPlugin(context: QoderContext, cli: string): Promise<QoderInstallation | undefined> {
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
  const market = matches.filter(entry => entry.id === qoderPluginId);
  return market.find(entry => entry.scope === "user") ?? market[0] ?? matches[0];
}
