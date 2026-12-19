import { inspectWorkspaceMessages } from "../../../services/messages/message-migrate.js";
import { searchStatus } from "../../../services/search/setup.js";
import { publicWorkspaceConfig, workspaceDisabledMessage } from "../../../services/workspace/workspace-config.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { packageVersion } from "../../../common/version.js";
import { initializeWorkspace } from "../../../services/workspace/workspace-preparation.js";
import type { Confirmations } from "../../../ui/pi/confirmation.js";
import type { Lifecycle } from "./lifecycle.js";
import { runMessageCommand, runSearchCommand } from "../../messages/command.js";
import { runWorkerCommand } from "../../mcp/workers.js";

function formatMessageStatusLine(root: string, recording: boolean): string[] {
  const status = inspectWorkspaceMessages(root);
  const legacy = status.legacyCount ? `（待迁移 ${status.legacyCount}）` : "";
  return [
    `消息    ${recording ? "记录中" : "记录已关闭"} · 对话归档 ${status.count}${legacy}`,
    ...status.warnings,
  ];
}

export function registerCommand(pi: ExtensionAPI, lifecycle: Lifecycle, confirmations: Confirmations) {
  pi.registerCommand("pbot", {
    description: "初始化或检查工作区，搜索文档与消息、迁移归档、管理委派的助手。",
    getArgumentCompletions: prefix => {
      if (/\s/.test(prefix)) return null;
      return ["init", "status", "search", "message", "worker"]
        .filter(command => command.startsWith(prefix)).map(command => ({ value: command, label: command }));
    },
    handler: async (args, ctx) => {
      const [, command, argument = ""] = args.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
      confirmations.resume();
      if (command === "init" && !argument) {
        await ctx.waitForIdle();
        const start = !lifecycle.active;
        await initializeWorkspace(lifecycle.root ?? ctx.cwd);
        const note = start ? "工作区已初始化并启用，正在加载 Personal Bot。" : "资料目录已准备。如果本次新建了根目录的 AGENTS.md，请执行 /reload 加载。";
        ctx.ui.notify(note + " 用 /pbot status 查看搜索模式和配置入口。", "info");
        if (start) await ctx.reload();
        return;
      }
      if (!lifecycle.active) {
        const configuration = lifecycle.configuration;
        const status = {
          workspaceRoot: lifecycle.root ?? ctx.cwd,
          release: packageVersion,
          enabled: false,
          state: configuration?.error || configuration?.enabled ? "error" : "disabled",
          nextStep: configuration?.error ?? "/pbot init",
          configuration: configuration && publicWorkspaceConfig(configuration),
        };
        ctx.ui.notify(command === "status" ? JSON.stringify(status, null, 2)
          : configuration ? workspaceDisabledMessage(configuration) : "pbot 工作区实例不可用。", configuration?.error ? "error" : "info");
        return;
      }
      const instance = lifecycle.get();
      if (command === "status" && !argument) {
        const search = instance.features.search ? searchStatus(instance.root) : undefined;
        if (ctx.mode !== "tui") {
          ctx.ui.notify(JSON.stringify({
            workspaceRoot: instance.root,
            release: packageVersion,
            enabled: true,
            state: "running",
            configuration: lifecycle.configuration && publicWorkspaceConfig(lifecycle.configuration),
            search,
            messages: inspectWorkspaceMessages(instance.root),
          }, null, 2), "info");
          return;
        }
        ctx.ui.notify([
          `工作区  ${instance.root}`,
          `状态    已启动 · 版本 ${packageVersion}`,
          ...formatMessageStatusLine(instance.root, instance.features.messages),
          "搜索    " + (search?.summary ?? "已停用"),
        ].join("\n"), "info");
        return;
      }
      if (command === "search") {
        try {
          const result = await runSearchCommand(instance, argument, instance.signal());
          ctx.ui.notify(JSON.stringify(result, null, 2), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (command === "message") {
        try {
          const result = await runMessageCommand(instance, argument, instance.signal());
          ctx.ui.notify(JSON.stringify(result, null, 2), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (command === "worker") {
        try {
          const result = await runWorkerCommand(instance, argument, instance.signal(ctx.signal));
          ctx.ui.notify(JSON.stringify(result, null, 2), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      ctx.ui.notify(
        "用法：/pbot init | status | search [关键词|JSON|setup|index [--status|--rebuild|--clear]] | message [status|migrate [--dry-run]|search [关键词|JSON]|thread <ID|JSON>] | worker [overview|status [ID]|backends|models [backend]|close <ID>|<discover|create|send|reply|result|close> <JSON>]",
        "info",
      );
    },
  });
}
