import type { HostInstallContext, HostInstaller, HostInstallResult } from "../../../model/installation.js";
import { piAgentDir, readPiVersion } from "../pi-package.js";

export const piInstaller: HostInstaller = {
  host: "pi",
  async install(context: HostInstallContext): Promise<HostInstallResult> {
    const pi = context.env.PBOT_PI_COMMAND || await context.findExecutable("pi");
    if (!pi) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope: "user",
        detail: "未找到 Pi CLI（pi）。请先安装 Pi 后重试。",
      };
    }
    await context.run(pi, ["install", "npm:personal-bot"], context.workspace);
    const version = await readPiVersion(piAgentDir(context.env));
    return {
      host: this.host,
      state: "installed",
      ...(version ? { version } : {}),
      scope: "user",
      detail: "已通过 pi install 安装用户级 personal-bot。",
      nextStep: "启动 Pi 并在目标工作区执行 /pbot init 启用 Personal Bot。",
    };
  },
};
