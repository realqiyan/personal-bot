import { valid } from "semver";
import { object } from "../../common/json.js";
import type { HostInstallContext } from "../../model/installation.js";

export const codexMarketplace = "personal-bot";
export const codexPluginId = `personal-bot@${codexMarketplace}`;
export const legacyCodexId = "personal-bot@pbot-local";
export const legacyCodexDetail = `已安装旧本地市场插件 ${legacyCodexId}。切换 Git 市场时，先执行 codex plugin remove ${legacyCodexId}，再运行 pbot install codex。`;

type CodexContext = Pick<HostInstallContext, "run" | "workspace">;

export async function addCodexPlugin(context: CodexContext, codex: string): Promise<string> {
  const raw = await context.run(codex, ["plugin", "add", codexPluginId, "--json"], context.workspace);
  const result: unknown = JSON.parse(raw);
  if (!object(result) || result.pluginId !== codexPluginId || typeof result.version !== "string" || !valid(result.version)) {
    throw new Error(`Codex 未返回 ${codexPluginId} 的安装版本。`);
  }
  return result.version;
}
