import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gte, valid } from "semver";
import { object } from "../../../common/json.js";
import { pluginVersion } from "../../../common/version.js";
import type { HostUpgradeContext, HostUpgrader } from "../../../model/installation.js";
import { addCodexPlugin, codexMarketplace, codexPluginId, legacyCodexDetail, legacyCodexId } from "../codex-plugin.js";
import { marketplaceUpdate } from "../marketplace-update.js";

export async function installedCodexPlugin(
  context: Pick<HostUpgradeContext, "run" | "workspace">,
  codex: string,
) {
  const raw = await context.run(codex, ["plugin", "list", "--json"], context.workspace);
  const list: unknown = JSON.parse(raw);
  if (!object(list) || !Array.isArray(list.installed)) throw new Error("无法读取 Codex 已安装插件列表。");
  const installed: unknown[] = list.installed;
  const find = (id: string) => installed.find(item => object(item) && item.pluginId === id && item.installed !== false);
  const entry = find(codexPluginId) ?? find(legacyCodexId);
  if (!object(entry)) return undefined;
  if (typeof entry.version !== "string" || !valid(entry.version)) throw new Error("无法读取 Codex 插件的已安装版本。");
  return {
    legacy: entry.pluginId === legacyCodexId,
    version: entry.version,
    enabled: entry.enabled !== false,
    sourceType: object(entry.marketplaceSource) ? entry.marketplaceSource.sourceType : undefined,
    path: object(entry.source) && typeof entry.source.path === "string" ? entry.source.path : undefined,
  };
}

export const codexUpgrader: HostUpgrader = {
  host: "codex",
  async upgrade(context) {
    const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
    if (!codex) return { host: this.host, state: "skipped", detail: "未找到 Codex CLI（codex），已跳过。" };
    const plugin = await installedCodexPlugin(context, codex);
    if (!plugin) return { host: this.host, state: "skipped", detail: `Codex 尚未安装 ${codexPluginId}。` };
    const previous = { host: this.host, previousVersion: plugin.version, version: plugin.version, scope: "user" };
    if (plugin.legacy) return { ...previous, state: "skipped", detail: legacyCodexDetail };
    const requiredShell = context.requestedVersion ?? pluginVersion;
    if (!context.forcePlugins && gte(plugin.version, requiredShell)) {
      return { ...previous, state: "up-to-date", detail: "薄壳版本已是最新（运行时由本机 pbot CLI 提供）。" };
    }

    let version: string;
    if (plugin.sourceType === "git") {
      const raw = await context.run(codex, ["plugin", "marketplace", "upgrade", codexMarketplace, "--json"], context.workspace);
      const result: unknown = JSON.parse(raw);
      if (!object(result) || !Array.isArray(result.errors)) throw new Error("无法读取 Codex 市场更新结果。");
      if (result.errors.length) throw new Error(`Codex 市场更新失败：${JSON.stringify(result.errors)}`);
      const updated = await installedCodexPlugin(context, codex);
      if (!updated || updated.legacy) throw new Error(`更新市场后未找到 ${codexPluginId}。`);
      version = updated.version;
    } else if (plugin.sourceType === "local" && plugin.path) {
      const manifest: unknown = JSON.parse(await readFile(join(plugin.path, ".codex-plugin/plugin.json"), "utf8"));
      if (!object(manifest) || typeof manifest.version !== "string" || !valid(manifest.version)) {
        throw new Error(`无法读取本地 Codex 插件的版本：${plugin.path}`);
      }
      if (!gte(manifest.version, requiredShell)) {
        return { ...previous, state: "skipped", detail: `本地市场提供 ${manifest.version}，最低要求为 ${requiredShell}。` };
      }
      if (!context.forcePlugins && gte(plugin.version, manifest.version)) {
        return { ...previous, state: "up-to-date", detail: "已达到本地市场版本。" };
      }
      if (!plugin.enabled) return { ...previous, state: "skipped", detail: "本地 Codex 插件已停用，已跳过更新。" };
      version = await addCodexPlugin(context, codex);
    } else {
      return { ...previous, state: "skipped", detail: "无法识别已登记的 Codex 市场来源。" };
    }
    return marketplaceUpdate(this.host, previous.scope, plugin.version, version, requiredShell, "重启 Codex 会话。若 hooks 有变化，请在 /hooks 中重新核对信任。");
  },
};
