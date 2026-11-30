import type { HostInstallContext, HostInstaller, HostInstallResult } from "../../../model/installation.js";
import { claudeMarketplace, uninstallOtherClaudeScopes } from "../claude-plugin.js";

export const claudeInstaller: HostInstaller = {
  host: "claude",
  async install(context: HostInstallContext): Promise<HostInstallResult> {
    const scope = context.options.scope ?? "project";
    const claude = context.env.PBOT_CLAUDE_COMMAND || await context.findExecutable("claude");
    if (!claude) {
      return {
        host: this.host,
        state: context.explicit ? "failed" : "skipped",
        scope,
        detail: "未找到 Claude Code CLI（claude）。请先安装 Claude Code 后重试。",
      };
    }
    await uninstallOtherClaudeScopes(context, claude, scope);
    await context.run(
      claude,
      ["plugin", "install", "personal-bot", "--marketplace", claudeMarketplace, "--scope", scope, "--yes"],
      context.workspace,
    );
    return {
      host: this.host,
      state: "installed",
      scope,
      detail: `已通过 claude plugin install（${scope} 作用域）从 ${claudeMarketplace} 安装 personal-bot。`,
      nextStep: "在目标工作区执行 pbot init 启用 Personal Bot。",
    };
  },
};
