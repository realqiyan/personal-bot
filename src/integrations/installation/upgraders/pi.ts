import { pathToFileURL } from "node:url";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";
import { inspectPiPackages, readPiVersion } from "../pi-package.js";
import { checkInstalledVersion } from "../upgrade-version.js";

export const piUpgrader: HostUpgrader = {
  host: "pi",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const targetScope = context.options.scope === "user" ? "user" : "local";
    const packages = await inspectPiPackages(context.workspace, context.env);
    const target = targetScope === "local" ? packages.local : packages.user;
    const other = targetScope === "local" ? packages.user : packages.local;
    const hasOther = Boolean((other.version || other.npmConfigured) && !other.customSource);

    if (target.customSource || (!target.version && !target.npmConfigured && other.customSource)) {
      const custom = target.customSource ? target : other;
      return {
        host: this.host,
        state: "skipped",
        scope: custom.scope,
        ...(custom.version ? { version: custom.version } : {}),
        detail: "Pi 配置中的 personal-bot 使用非 npm 自定义来源，已保留当前配置。",
      };
    }
    const current = target.version ?? other.version;
    if (!current) {
      return {
        host: this.host,
        state: "skipped",
        scope: targetScope,
        detail: "Pi 未安装 personal-bot，已跳过。",
      };
    }
    const scopeAligned = Boolean(target.version) && !hasOther;
    const checked = checkInstalledVersion(this.host, targetScope, current, context.targetVersion,
      !scopeAligned || Boolean(context.developmentPackage && context.forcePlugins));
    if (checked) return checked;

    const pi = context.env.PBOT_PI_COMMAND || await context.findExecutable("pi");
    if (!pi) {
      return {
        host: this.host,
        state: "failed",
        previousVersion: current,
        version: current,
        scope: targetScope,
        detail: `已安装 ${current}，需要 Pi CLI（pi）才能升级到 ${context.targetVersion}。`,
      };
    }
    const scopeArgs = targetScope === "local" ? ["--local"] : [];
    if (context.developmentPackage) {
      // Pi replaces the npm source by package name and preserves resource filters in settings.
      const source = "npm:personal-bot@" + pathToFileURL(context.developmentPackage).href;
      await context.run(pi, ["install", ...scopeArgs, source], context.workspace);
    }
    for (const entry of context.developmentPackage ? [other] : [packages.user, packages.local]) {
      if ((entry.version || entry.npmConfigured) && !entry.customSource) {
        await context.run(pi, ["remove", ...(entry.scope === "local" ? ["--local"] : []), "npm:personal-bot"], context.workspace);
      }
    }
    if (!context.developmentPackage) {
      await context.run(pi, ["install", ...scopeArgs, `npm:personal-bot@${context.targetVersion}`], context.workspace);
    }
    const installed = await readPiVersion(target.directory);
    if (installed !== context.targetVersion) {
      return {
        host: this.host,
        state: "failed",
        previousVersion: current,
        scope: targetScope,
        ...(installed ? { version: installed } : {}),
        detail: `Pi 安装目录中的实际版本为 ${installed ?? "未安装"}，目标版本为 ${context.targetVersion}。`,
      };
    }
    return {
      host: this.host,
      state: "updated",
      previousVersion: current,
      version: installed,
      scope: targetScope,
      detail: `已通过 pi install${targetScope === "local" ? " --local" : ""} 更新 personal-bot 到 ${installed}。`,
      nextStep: "在 Pi 中执行 /reload 或重启 Pi 使新版本生效。",
    };
  },
};
