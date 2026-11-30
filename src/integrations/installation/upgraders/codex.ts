import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostUpgrader } from "../../../model/installation.js";
import { addCodexPlugin, codexMarketplace, codexPluginId, installedCodexPlugin } from "../codex-plugin.js";
import { checkInstalledVersion, marketplaceUpdate } from "../upgrade-version.js";

export const codexUpgrader: HostUpgrader = {
  host: "codex",
  async upgrade(context) {
    const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
    if (!codex) return { host: this.host, state: "skipped", detail: "未找到 Codex CLI（codex），已跳过。" };
    const plugin = await installedCodexPlugin(context, codex);
    if (!plugin) return { host: this.host, state: "skipped", detail: `Codex 尚未安装 ${codexPluginId}。` };
    const previous = { host: this.host, previousVersion: plugin.version, version: plugin.version, scope: "user" };
    const current = checkInstalledVersion(this.host, previous.scope, plugin.version, context.targetVersion, context.forcePlugins);
    if (current) return current;

    let version: string;
    if (plugin.sourceType === "git") {
      const raw = await context.run(codex, ["plugin", "marketplace", "upgrade", codexMarketplace, "--json"], context.workspace);
      const result: unknown = JSON.parse(raw);
      if (!object(result) || !Array.isArray(result.errors)) throw new Error("无法读取 Codex 市场更新结果。");
      if (result.errors.length) throw new Error(`Codex 市场更新失败：${JSON.stringify(result.errors)}`);
      const updated = await installedCodexPlugin(context, codex);
      if (!updated) throw new Error(`更新市场后未找到 ${codexPluginId}。`);
      version = updated.version;
    } else if (plugin.sourceType === "local" && plugin.path) {
      const manifest: unknown = JSON.parse(await readFile(join(plugin.path, ".codex-plugin/plugin.json"), "utf8"));
      if (!object(manifest) || typeof manifest.version !== "string" || !valid(manifest.version)) {
        throw new Error(`无法读取本地 Codex 插件的版本：${plugin.path}`);
      }
      if (manifest.version !== context.targetVersion) {
        return { ...previous, state: "failed", detail: `本地市场提供 ${manifest.version}，目标版本为 ${context.targetVersion}。` };
      }
      if (!plugin.enabled) return { ...previous, state: "skipped", detail: "本地 Codex 插件已停用，已跳过更新。" };
      version = await addCodexPlugin(context, codex);
    } else {
      return { ...previous, state: "skipped", detail: "无法识别已登记的 Codex 市场来源。" };
    }
    return marketplaceUpdate(this.host, previous.scope, plugin.version, version, context.targetVersion, "重启 Codex 会话。若 hooks 有变化，请在 /hooks 中重新核对信任。");
  },
};
