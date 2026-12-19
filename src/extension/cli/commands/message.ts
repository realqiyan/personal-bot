import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { requireThat } from "../../../common/validation.js";
import { parseMessageCommand, type ParsedMessageCommand } from "../../messages/command.js";
import { readWorkspaceConfig, workspaceDisabledMessage, workspaceFeatures } from "../../../services/workspace/workspace-config.js";
import { printJson, requireNonNegativeInt, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand } from "../types.js";

const messageUsage = `用法：
  pbot message status
  pbot message migrate [--dry-run]
  pbot message search [关键词] [--exact] [--host <来源>] [--from <时间>] [--to <时间>] [--session-offset N] [--limit N]
  pbot message thread <ID> [--from <时间>] [--to <时间>] [--view turns|user_only] [--branch N] [--before N] [--after N] [--from-turn N] [--limit N]
所有消息命令支持 --workspace <目录> 和 --json。默认工作区为当前目录。`;

function parseMessageAction(args: string[]): ParsedMessageCommand {
  const [action, ...rest] = args;
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;

  if (action === "search") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        exact: boolean,
        host: string,
        from: string,
        to: string,
        "session-offset": string,
        limit: string,
      },
    });
    requireThat(positionals.length <= 1, messageUsage);
    const input: Record<string, unknown> = { scope: "messages" };
    if (positionals.length) input.query = positionals[0];
    for (const [key, value] of Object.entries(values)) {
      if (key === "session-offset") {
        input.sessionOffset = requireNonNegativeInt(value, "--session-offset");
      } else if (key === "limit") {
        input.limit = requireNonNegativeInt(value, "--limit");
      } else if (key === "exact") {
        if (value) input.exact = true;
      } else {
        input[key] = value;
      }
    }
    return { kind: "search", input };
  }

  if (action === "thread") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        from: string,
        to: string,
        view: string,
        branch: string,
        before: string,
        after: string,
        "from-turn": string,
        limit: string,
      },
    });
    requireThat(positionals.length === 1, messageUsage);
    const input: Record<string, unknown> = { id: positionals[0] };
    for (const [key, value] of Object.entries(values)) {
      if (key === "branch" || key === "before" || key === "after" || key === "limit") {
        input[key] = requireNonNegativeInt(value, "--" + key);
      } else if (key === "from-turn") {
        input.fromTurn = requireNonNegativeInt(value, "--from-turn");
      } else {
        input[key] = value;
      }
    }
    return { kind: "thread", input };
  }

  return parseMessageCommand(args);
}

export const messageCommand: CliCommand = {
  name: "message",
  summary: "管理、检索与按分支回读跨宿主工作区对话消息（.pbot/messages/）",
  usage: messageUsage,
  updatePolicy: "workspace",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  beforeUpdate(_ctx, _root, configuration) {
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    requireThat(workspaceFeatures(configuration).messages, "当前工作区已停用消息归档功能（features.messages: false）。");
  },
  async run(ctx) {
    const root = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
    const configuration = await readWorkspaceConfig(root);
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    requireThat((await stat(root)).isDirectory(), "工作区必须是目录。");
    requireThat(workspaceFeatures(configuration).messages, "当前工作区已停用消息归档功能（features.messages: false）。");
    const command = parseMessageAction(ctx.args);
    const outcome = await withSignals(
      async controller => {
        const { runMessageCommand } = await import("../../messages/command.js");
        return runMessageCommand({ root, features: workspaceFeatures(configuration) }, command, controller.signal);
      },
      () => console.error("消息操作已取消。"),
    );
    if (!outcome.ok) return outcome.exitCode;
    const result = outcome.value;
    printJson(result, ctx.json);
    if ("errors" in result && (result.errors.length || result.skipped.length)) return 1;
    return 0;
  },
};
