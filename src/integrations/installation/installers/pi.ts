import { join } from "node:path";
import type { HostInstallContext, HostInstaller, HostInstallResult } from "../../../model/installation.js";
import { inspectPiPackages, piAgentDir, readPiVersion } from "../pi-package.js";

export const piInstaller: HostInstaller = {
  host: "pi",
  async install(context: HostInstallContext): Promise<HostInstallResult> {
    const targetScope = context.options.scope === "user" ? "user" : "local";
    const pi = context.env.PBOT_PI_COMMAND || await context.findExecutable("pi");
    if (!pi) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope: targetScope,
        detail: "未找到 Pi CLI（pi）。请先安装 Pi 后重试。",
      };
    }
    const packages = await inspectPiPackages(context.workspace, context.env);
    const other = targetScope === "local" ? packages.user : packages.local;
    if ((other.version || other.npmConfigured) && !other.customSource) {
      await context.run(pi, ["remove", ...(other.scope === "local" ? ["--local"] : []), "npm:personal-bot"], context.workspace);
    }
    await context.run(pi, ["install", ...(targetScope === "local" ? ["--local"] : []), "npm:personal-bot"], context.workspace);
    const targetDir = targetScope === "local" ? join(context.workspace, ".pi") : piAgentDir(context.env);
    const version = await readPiVersion(targetDir);
    return {
      host: this.host,
      state: "installed",
      ...(version ? { version } : {}),
      scope: targetScope,
      detail: targetScope === "local"
        ? "已通过 pi install --local 安装项目级 personal-bot（.pi/settings.json）。"
        : "已通过 pi install 安装用户级 personal-bot。",
      nextStep: "启动 Pi 并在目标工作区执行 /pbot init 或 pbot init 启用 Personal Bot。",
    };
  },
};
