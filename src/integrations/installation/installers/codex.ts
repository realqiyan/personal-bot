import { object } from "../../../common/json.js";
import type { HostInstaller } from "../../../model/installation.js";
import {
  addCodexPlugin,
  codexMarketplace,
  codexProjectConfigPath,
  codexUserConfigPath,
  readCodexList,
  removeCodexPluginSection,
  setCodexPluginEnabled,
} from "../codex-plugin.js";

export const codexInstaller: HostInstaller = {
  host: "codex",
  async install(context) {
    const scope = context.options.scope === "user" ? "user" : "project";
    const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
    if (!codex) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope,
        detail: "未找到 Codex CLI（codex）。请先安装 Codex CLI 后重试。",
      };
    }
    const list = await readCodexList(context, codex, "marketplaces");
    if (!object(list) || !Array.isArray(list.marketplaces)) throw new Error("无法读取 Codex 市场列表。");
    if (!list.marketplaces.some(item => object(item) && item.name === codexMarketplace)) {
      await context.run(codex, ["plugin", "marketplace", "add", "realqiyan/personal-bot"], context.workspace);
    }
    const version = await addCodexPlugin(context, codex);
    if (scope === "project") {
      await setCodexPluginEnabled(codexUserConfigPath(context.env), false);
      await setCodexPluginEnabled(codexProjectConfigPath(context.workspace), true);
      return {
        host: this.host,
        state: "installed",
        version,
        scope: "project",
        detail: `已从 ${codexMarketplace} 市场安装 Codex 插件（${version}），已关闭用户级默认启用并在 .codex/config.toml 中启用。`,
        nextStep: "确认目标工作区在 Codex 中为 trusted，在 /hooks 中核对信任，然后执行 pbot init 启用工作区。",
      };
    }
    await removeCodexPluginSection(codexProjectConfigPath(context.workspace));
    await setCodexPluginEnabled(codexUserConfigPath(context.env), true);
    return {
      host: this.host,
      state: "installed",
      version,
      scope: "user",
      detail: `已从 ${codexMarketplace} 市场安装用户级 Codex 插件（${version}）。`,
      nextStep: "在 Codex 的 /hooks 中核对并信任 Personal Bot hooks，然后执行 pbot init 启用工作区。",
    };
  },
};
