import { gte } from "semver";
import { pluginVersion } from "../../../common/version.js";
import type { HostUpgrader } from "../../../model/installation.js";
import { marketplaceUpdate } from "../marketplace-update.js";
import { findQoderPlugin, localQoderDetail, qoderMarketplace, qoderPluginId } from "../qoder-plugin.js";

export const qoderUpgrader: HostUpgrader = {
  host: "qoder",
  async upgrade(context) {
    const cli = context.env.PBOT_QODER_COMMAND || await context.findExecutable("qodercli") || await context.findExecutable("qoder");
    if (!cli) return { host: this.host, state: "skipped", detail: "未找到 Qoder CLI（qodercli），已跳过。" };

    const installed = await findQoderPlugin(context, cli);
    if (!installed) {
      return { host: this.host, state: "skipped", detail: `Qoder 尚未安装 ${qoderPluginId}。` };
    }
    const { version, scope } = installed;
    if (installed.id !== qoderPluginId) {
      return { host: this.host, state: "skipped", version, scope, detail: localQoderDetail(scope) };
    }
    const requiredShell = context.requestedVersion ?? pluginVersion;
    if (!context.forcePlugins && gte(version, requiredShell)) {
      return {
        host: this.host,
        state: "up-to-date",
        scope,
        previousVersion: version,
        version,
        detail: "薄壳版本已是最新（运行时由本机 pbot CLI 提供）。",
      };
    }
    await context.run(cli, ["plugin", "marketplace", "update", qoderMarketplace], context.workspace);
    await context.run(cli, ["plugin", "update", qoderPluginId, "--scope", scope], context.workspace);
    const updated = await findQoderPlugin(context, cli);
    if (updated?.id !== installed.id || updated.scope !== scope) throw new Error(`无法确认 ${qoderPluginId} 在 ${scope} 作用域的安装版本。`);
    return marketplaceUpdate(this.host, scope, version, updated.version, requiredShell, "重启 Qoder CLI 会话使新版本生效。");
  },
};
