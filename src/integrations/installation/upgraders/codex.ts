import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostUpgrader } from "../../../model/installation.js";
import {
  addCodexPlugin,
  codexMarketplace,
  codexPluginId,
  codexProjectConfigPath,
  codexUserConfigPath,
  installedCodexPlugin,
  readCodexPluginEnabled,
  removeCodexPluginSection,
  setCodexPluginEnabled,
} from "../codex-plugin.js";
import { checkInstalledVersion, marketplaceUpdate } from "../upgrade-version.js";

export const codexUpgrader: HostUpgrader = {
  host: "codex",
  async upgrade(context) {
    const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
    if (!codex) return { host: this.host, state: "skipped", detail: "未找到 Codex CLI（codex），已跳过。" };
    const plugin = await installedCodexPlugin(context, codex);
    if (!plugin) return { host: this.host, state: "skipped", detail: `Codex 尚未安装 ${codexPluginId}。` };

    const projectConfig = codexProjectConfigPath(context.workspace);
    const userConfig = codexUserConfigPath(context.env);
    const projectEnabled = (await readCodexPluginEnabled(projectConfig)) === true;
    const userEnabledFile = await readCodexPluginEnabled(userConfig);
    const userEnabled = userEnabledFile !== undefined ? userEnabledFile : plugin.enabled;
    if (!projectEnabled && !userEnabled && !context.options.scope) {
      return { host: this.host, state: "skipped", detail: `当前工作区未启用 ${codexPluginId}（仅存在已停用的全局缓存），已跳过。` };
    }
    const targetScope = context.options.scope === "user" ? "user" : "project";
    const scopeAligned = targetScope === "project" ? (!userEnabled && projectEnabled) : (userEnabled && !projectEnabled);
    const previous = { host: this.host, previousVersion: plugin.version, version: plugin.version, scope: targetScope };
    const current = checkInstalledVersion(this.host, targetScope, plugin.version, context.targetVersion, Boolean(context.forcePlugins) || !scopeAligned);
    if (current) return current;

    let version = plugin.version;
    if (plugin.version !== context.targetVersion || context.forcePlugins) {
      if (context.developmentPackage) {
        await addCodexPlugin(context, codex, context.developmentPackage);
        const updated = await installedCodexPlugin(context, codex);
        if (!updated) throw new Error(`无法确认已安装的 ${codexPluginId}。`);
        version = updated.version;
      } else if (plugin.sourceType === "git") {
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
        version = await addCodexPlugin(context, codex);
      } else {
        return { ...previous, state: "skipped", detail: "无法识别已登记的 Codex 市场来源。" };
      }
    }

    if (targetScope === "project") {
      await setCodexPluginEnabled(userConfig, false);
      await setCodexPluginEnabled(projectConfig, true);
    } else {
      await removeCodexPluginSection(projectConfig);
      await setCodexPluginEnabled(userConfig, true);
    }

    const nextStep = "重启 Codex 会话。若 hooks 有变化，请在 /hooks 中重新核对信任。";
    const result = marketplaceUpdate(this.host, targetScope, plugin.version, version, context.targetVersion, nextStep,
      Boolean(context.developmentPackage && context.forcePlugins));
    if (!scopeAligned && result.state === "up-to-date") {
      return { ...result, state: "updated", detail: `已对齐到 ${targetScope} 作用域（${result.version}）。`, nextStep };
    }
    return result;
  },
};
