import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";
import { installedPiPackage, readPiVersion } from "../pi-package.js";
import { checkInstalledVersion } from "../upgrade-version.js";

export const piUpgrader: HostUpgrader = {
  host: "pi",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const { directory, scope, version: current, customSource } = await installedPiPackage(context.workspace, context.env);
    if (customSource) {
      return {
        host: this.host,
        state: "skipped",
        scope,
        detail: "Pi 配置中的 personal-bot 使用非 npm 自定义来源，已保留当前配置。",
      };
    }
    if (!current) {
      return {
        host: this.host,
        state: "skipped",
        scope,
        detail: "Pi 未安装 personal-bot，已跳过。",
      };
    }
    const checked = checkInstalledVersion(this.host, scope, current, context.targetVersion);
    if (checked) return checked;
    const pi = context.env.PBOT_PI_COMMAND || await context.findExecutable("pi");
    if (!pi) {
      return {
        host: this.host,
        state: "failed",
        previousVersion: current,
        version: current,
        scope,
        detail: `已安装 ${current}，需要 Pi CLI（pi）才能升级到 ${context.targetVersion}。`,
      };
    }
    await context.run(pi, ["install", ...(scope === "local" ? ["--local"] : []), `npm:personal-bot@${context.targetVersion}`], context.workspace);
    const installed = await readPiVersion(directory);
    if (installed !== context.targetVersion) {
      return {
        host: this.host,
        state: "failed",
        previousVersion: current,
        scope,
        ...(installed ? { version: installed } : {}),
        detail: `Pi 安装目录中的实际版本为 ${installed ?? "未安装"}，目标版本为 ${context.targetVersion}。`,
      };
    }
    return {
      host: this.host,
      state: "updated",
      previousVersion: current,
      version: installed,
      scope,
      detail: `已通过 pi install 更新 personal-bot 到 ${installed}。`,
      nextStep: "在 Pi 中执行 /reload 或重启 Pi 使新版本生效。",
    };
  },
};
