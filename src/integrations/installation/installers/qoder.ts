import { valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostInstaller } from "../../../model/installation.js";
import {
  hasQoderScopedMarketplace,
  qoderMarketplace,
  qoderPluginId,
  resolveQoderMarketplaceSource,
  uninstallOtherQoderScopes,
} from "../qoder-plugin.js";

export const qoderInstaller: HostInstaller = {
  host: "qoder",
  async install(context) {
    const scope = context.options.scope ?? "project";
    const cli = context.env.PBOT_QODER_COMMAND || await context.findExecutable("qodercli") || await context.findExecutable("qoder");
    if (!cli) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope,
        detail: "未找到 Qoder CLI（qodercli）。请先安装 Qoder CLI 后重试。",
      };
    }
    const raw = await context.run(cli, ["plugin", "marketplace", "list", "--json"], context.workspace);
    const markets: unknown = JSON.parse(raw);
    if (!Array.isArray(markets)) throw new Error("无法读取 Qoder 市场列表。");
    const hasGlobalMarket = markets.some(item => object(item) && item.name === qoderMarketplace);
    const needsScopedMarket = (scope === "project" || scope === "local")
      ? !(await hasQoderScopedMarketplace(context.workspace, scope))
      : !hasGlobalMarket;
    if (needsScopedMarket) {
      const source = resolveQoderMarketplaceSource(markets);
      await context.run(cli, ["plugin", "marketplace", "add", source, "--scope", scope], context.workspace);
    }
    const result: unknown = JSON.parse(await context.run(cli, ["plugin", "install", qoderPluginId, "--scope", scope, "--json"], context.workspace));
    if (!object(result) || result.ok !== true || result.pluginId !== qoderPluginId || typeof result.version !== "string" || !valid(result.version)) {
      throw new Error(`Qoder 未返回 ${qoderPluginId} 的安装版本。`);
    }
    await uninstallOtherQoderScopes(context, cli, scope);
    return {
      host: this.host,
      state: "installed",
      scope,
      version: result.version,
      detail: `已从 ${qoderMarketplace} 市场安装 ${scope} 作用域的 ${qoderPluginId}。`,
      nextStep: "在目标工作区运行 pbot init 启用 Personal Bot。",
    };
  },
};
