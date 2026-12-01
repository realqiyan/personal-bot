import type { HostUpgrader } from "../../../model/installation.js";
import {
  ensureQoderScopedMarketplace,
  listQoderPlugins,
  localQoderDetail,
  qoderMarketplace,
  qoderPluginId,
  uninstallAllQoderScopes,
} from "../qoder-plugin.js";
import { checkInstalledVersion, marketplaceUpdate } from "../upgrade-version.js";

export const qoderUpgrader: HostUpgrader = {
  host: "qoder",
  async upgrade(context) {
    const cli = context.env.PBOT_QODER_COMMAND || await context.findExecutable("qodercli") || await context.findExecutable("qoder");
    if (!cli) return { host: this.host, state: "skipped", detail: "未找到 Qoder CLI（qodercli），已跳过。" };

    const matches = await listQoderPlugins(context, cli);
    if (!matches.length) {
      return { host: this.host, state: "skipped", detail: `Qoder 尚未安装 ${qoderPluginId}。` };
    }
    const marketEntries = matches.filter(entry => entry.id === qoderPluginId);
    if (!marketEntries.length) {
      const local = matches[0]!;
      return { host: this.host, state: "skipped", version: local.version, scope: local.scope, detail: localQoderDetail(local.scope) };
    }
    const targetScope = context.options.scope ?? "project";
    const inTarget = marketEntries.find(entry => entry.scope === targetScope);
    const hasOtherScopes = matches.some(entry => !(entry.id === qoderPluginId && entry.scope === targetScope));
    const currentEntry = inTarget ?? marketEntries[0]!;
    const scopeAligned = Boolean(inTarget) && !hasOtherScopes;
    const current = checkInstalledVersion(this.host, targetScope, currentEntry.version, context.targetVersion, Boolean(context.forcePlugins) || !scopeAligned);
    if (current) return current;

    if (context.developmentPackage) {
      await context.run(cli, ["plugin", "marketplace", "add", context.developmentPackage, "--scope",
        targetScope === "project" ? "local" : targetScope], context.workspace);
    } else {
      await ensureQoderScopedMarketplace(context, cli, targetScope);
    }
    // Qoder keeps a snapshot even for a directory marketplace.
    await context.run(cli, ["plugin", "marketplace", "update", qoderMarketplace], context.workspace);
    if (!context.developmentPackage || !scopeAligned || context.forcePlugins) await uninstallAllQoderScopes(context, cli);
    await context.run(cli, ["plugin", "install", qoderPluginId, "--scope", targetScope, "--json"], context.workspace);
    const updated = (await listQoderPlugins(context, cli)).find(entry => entry.id === qoderPluginId && entry.scope === targetScope);
    if (!updated) throw new Error(`无法确认 ${qoderPluginId} 在 ${targetScope} 作用域的安装版本。`);
    const result = marketplaceUpdate(this.host, targetScope, currentEntry.version, updated.version, context.targetVersion,
      "重启 Qoder CLI 会话使新版本生效。", Boolean(context.developmentPackage && context.forcePlugins));
    if (!scopeAligned && result.state === "up-to-date") {
      return { ...result, state: "updated", detail: `已迁移到 ${targetScope} 作用域（${result.version}）。`, nextStep: "重启 Qoder CLI 会话使新版本生效。" };
    }
    return result;
  },
};
