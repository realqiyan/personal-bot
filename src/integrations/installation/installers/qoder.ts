import { valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostInstaller } from "../../../model/installation.js";
import {
  ensureQoderScopedMarketplace,
  qoderMarketplace,
  qoderPluginId,
  uninstallAllQoderScopes,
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
    await ensureQoderScopedMarketplace(context, cli, scope);
    await uninstallAllQoderScopes(context, cli);
    const result: unknown = JSON.parse(await context.run(cli, ["plugin", "install", qoderPluginId, "--scope", scope, "--json"], context.workspace));
    if (!object(result) || result.ok !== true || result.pluginId !== qoderPluginId || typeof result.version !== "string" || !valid(result.version)) {
      throw new Error(`Qoder 未返回 ${qoderPluginId} 的安装版本。`);
    }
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
