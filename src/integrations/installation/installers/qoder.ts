import { valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostInstaller } from "../../../model/installation.js";
import { qoderMarketplace, qoderPluginId, qoderRepository } from "../qoder-plugin.js";

export const qoderInstaller: HostInstaller = {
  host: "qoder",
  async install(context) {
    const cli = context.env.PBOT_QODER_COMMAND || await context.findExecutable("qodercli") || await context.findExecutable("qoder");
    if (!cli) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope: "user",
        detail: "未找到 Qoder CLI（qodercli）。请先安装 Qoder CLI 后重试。",
      };
    }
    const raw = await context.run(cli, ["plugin", "marketplace", "list", "--json"], context.workspace);
    const markets: unknown = JSON.parse(raw);
    if (!Array.isArray(markets)) throw new Error("无法读取 Qoder 市场列表。");
    if (!markets.some(item => object(item) && item.name === qoderMarketplace)) {
      await context.run(cli, ["plugin", "marketplace", "add", qoderRepository, "--scope", "user"], context.workspace);
    }
    const result: unknown = JSON.parse(await context.run(cli, ["plugin", "install", qoderPluginId, "--scope", "user", "--json"], context.workspace));
    if (!object(result) || result.ok !== true || result.pluginId !== qoderPluginId || typeof result.version !== "string" || !valid(result.version)) {
      throw new Error(`Qoder 未返回 ${qoderPluginId} 的安装版本。`);
    }
    return {
      host: this.host,
      state: "installed",
      scope: "user",
      version: result.version,
      detail: `已从 ${qoderMarketplace} 市场安装用户级 ${qoderPluginId}。`,
      nextStep: "在目标工作区运行 pbot init 启用 Personal Bot。",
    };
  },
};
