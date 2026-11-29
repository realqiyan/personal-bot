import { object } from "../../../common/json.js";
import type { HostInstaller } from "../../../model/installation.js";
import { addCodexPlugin, codexMarketplace } from "../codex-plugin.js";

export const codexInstaller: HostInstaller = {
  host: "codex",
  async install(context) {
    const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
    if (!codex) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope: "user",
        detail: "未找到 Codex CLI（codex）。请先安装 Codex CLI 后重试。",
      };
    }
    const raw = await context.run(codex, ["plugin", "marketplace", "list", "--json"], context.workspace);
    const list: unknown = JSON.parse(raw);
    if (!object(list) || !Array.isArray(list.marketplaces)) throw new Error("无法读取 Codex 市场列表。");
    if (!list.marketplaces.some(item => object(item) && item.name === codexMarketplace)) {
      await context.run(codex, ["plugin", "marketplace", "add", "realqiyan/personal-bot"], context.workspace);
    }
    const version = await addCodexPlugin(context, codex);
    return {
      host: this.host,
      state: "installed",
      version,
      scope: "user",
      detail: `已从 ${codexMarketplace} 市场安装 Codex 插件（${version}）。`,
      nextStep: "在 Codex 的 /hooks 中核对并信任 Personal Bot hooks，然后执行 pbot plugin codex init 启用工作区。",
    };
  },
};
