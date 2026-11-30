import { join } from "node:path";
import type { HostInstallContext, HostInstaller, HostInstallResult } from "../../../model/installation.js";
import {
  antigravitySharedPluginsDir,
  ensureProjectAntigravityConfig,
  readAntigravityManifestVersion,
  removeProjectAntigravityConfig,
  stageAntigravitySharedBundle,
  uninstallUserAntigravityPlugin,
  validateProjectAntigravityConfig,
} from "../antigravity-plugin.js";

export const antigravityInstaller: HostInstaller = {
  host: "antigravity",
  async install(context: HostInstallContext): Promise<HostInstallResult> {
    const scope = context.options.scope === "user" ? "user" : "project";
    const agy = context.env.PBOT_AGY_COMMAND || await context.findExecutable("agy");
    if (!agy) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope,
        detail: "未找到 Antigravity CLI（agy）。请先安装 agy 后重试。",
      };
    }
    const pluginDir = join(context.packageRoot, "lib", "antigravity-plugin");
    const bundledVersion = await readAntigravityManifestVersion(pluginDir);
    if (!bundledVersion) {
      return {
        host: this.host,
        state: "failed",
        scope,
        detail: `缺少 Antigravity 插件构建产物：${pluginDir}。请先运行 npm run build。`,
      };
    }
    if (scope === "user") {
      await context.run(agy, ["plugin", "install", pluginDir], context.workspace);
      await removeProjectAntigravityConfig(context.workspace, context.env);
      return {
        host: this.host,
        state: "installed",
        version: bundledVersion,
        scope: "user",
        detail: `已通过 agy plugin install 安装用户级 Antigravity 插件（${bundledVersion}）。`,
        nextStep: "在 Antigravity 目标工作区执行 pbot init 启用 Personal Bot。",
      };
    }
    // Validate and prepare the project installation before removing any existing user-scope plugin.
    await validateProjectAntigravityConfig(context.workspace);
    await stageAntigravitySharedBundle(pluginDir, context.env);
    await ensureProjectAntigravityConfig(context.workspace, context.env);
    await uninstallUserAntigravityPlugin(context, agy);
    return {
      host: this.host,
      state: "installed",
      version: bundledVersion,
      scope: "project",
      detail: `已将 Antigravity 插件（${bundledVersion}）安装到共享目录 ${antigravitySharedPluginsDir(context.env)}，并在 .agents/plugins.json 中启用。`,
      nextStep: "在目标工作区执行 pbot init 启用 Personal Bot。",
    };
  },
};
