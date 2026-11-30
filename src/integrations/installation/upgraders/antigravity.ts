import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";
import {
  antigravitySharedPluginDir,
  antigravitySharedPluginsDir,
  ensureProjectAntigravityConfig,
  findUserAntigravityPlugin,
  hasAnyProjectAntigravityConfig,
  hasProjectAntigravityConfig,
  parseAntigravityPluginList,
  readAntigravityManifestVersion,
  removeProjectAntigravityConfig,
  stageAntigravitySharedBundle,
  uninstallUserAntigravityPlugin,
  validateProjectAntigravityConfig,
} from "../antigravity-plugin.js";
import { installNpmPlugin } from "../npm-plugin.js";
import { checkInstalledVersion } from "../upgrade-version.js";

export { parseAntigravityPluginList };

export const antigravityUpgrader: HostUpgrader = {
  host: "antigravity",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const scope = context.options.scope === "user" ? "user" : "project";
    const agy = context.env.PBOT_AGY_COMMAND || await context.findExecutable("agy");
    if (!agy) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未找到 Antigravity CLI（agy），已跳过。",
      };
    }
    let userEntry;
    try {
      userEntry = await findUserAntigravityPlugin(context, agy);
    } catch (error) {
      return {
        host: this.host,
        state: "failed",
        detail: `查询 Antigravity 插件列表失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const projectConfigured = await hasProjectAntigravityConfig(context.workspace, context.env);
    const anyProjectConfigured = projectConfigured || await hasAnyProjectAntigravityConfig(context.workspace, context.env);
    const sharedVersion = anyProjectConfigured
      ? await readAntigravityManifestVersion(antigravitySharedPluginDir(context.env))
      : undefined;
    if (!anyProjectConfigured && !userEntry) {
      return {
        host: this.host,
        state: "skipped",
        detail: "未在当前工作区或用户级找到 Antigravity personal-bot 插件，已跳过。",
      };
    }

    const installedVersion = scope === "project" ? (sharedVersion ?? userEntry?.version) : (userEntry?.version ?? sharedVersion);
    const scopeAligned = scope === "project" ? (projectConfigured && !userEntry) : (Boolean(userEntry) && !anyProjectConfigured);
    const current = checkInstalledVersion(this.host, scope, installedVersion, context.targetVersion, Boolean(context.forcePlugins) || !scopeAligned);
    if (current) return current;

    const previous = { host: this.host, scope, ...(installedVersion ? { previousVersion: installedVersion } : {}) };
    await validateProjectAntigravityConfig(context.workspace);
    if (scope === "project") {
      await installNpmPlugin(context, context.targetVersion, "antigravity-plugin", "plugin.json", async dir => {
        if (userEntry) await uninstallUserAntigravityPlugin(context, agy);
        if (anyProjectConfigured) await removeProjectAntigravityConfig(context.workspace, context.env);
        await stageAntigravitySharedBundle(dir, context.env);
        await ensureProjectAntigravityConfig(context.workspace, context.env);
        return "";
      });
      const version = await readAntigravityManifestVersion(antigravitySharedPluginDir(context.env));
      if (version !== context.targetVersion) {
        return {
          ...previous, state: "failed", ...(version ? { version } : {}),
          detail: `Antigravity 共享目录中的实际版本为 ${version ?? "未知"}，目标版本为 ${context.targetVersion}。`,
        };
      }
      return {
        ...previous, state: "updated", version,
        detail: `已更新 Antigravity 共享插件（${antigravitySharedPluginsDir(context.env)}）到 ${version}，并在 .agents/plugins.json 中启用。`,
        nextStep: "重启 Antigravity 会话使新版本生效。",
      };
    }

    await installNpmPlugin(context, context.targetVersion, "antigravity-plugin", "plugin.json", async dir => {
      if (userEntry) await uninstallUserAntigravityPlugin(context, agy);
      if (anyProjectConfigured) await removeProjectAntigravityConfig(context.workspace, context.env);
      return context.run(agy, ["plugin", "install", dir], context.workspace);
    });
    const version = (await findUserAntigravityPlugin(context, agy))?.version;
    if (version !== context.targetVersion) {
      return {
        ...previous, state: "failed", ...(version ? { version } : {}),
        detail: `Antigravity 的实际安装版本为 ${version ?? "未知"}，目标版本为 ${context.targetVersion}。`,
      };
    }
    return {
      ...previous, state: "updated", version,
      detail: `已通过 agy plugin install 更新用户级插件到 ${version}。`,
      nextStep: "重启 Antigravity 会话使新版本生效。",
    };
  },
};
