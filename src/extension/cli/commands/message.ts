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
  pbot message search [关键词] [--mode auto|exact] [--host <来源>] [--session-id <ID>] [--from <时间>] [--to <时间>] [--offset N] [--limit N]
所有消息命令支持 --workspace <目录> 和 --json。默认工作区为当前目录。`;

function parseMessageAction(args: string[]): ParsedMessageCommand {
  const [action, ...rest] = args;
  if (action !== "search") return parseMessageCommand(args);
  const string = { type: "string" } as const;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      mode: string,
      host: string,
      "session-id": string,
      from: string,
      to: string,
      offset: string,
      limit: string,
    },
  });
  requireThat(positionals.length <= 1, messageUsage);
  if (values.mode !== undefined) {
    requireThat(values.mode === "auto" || values.mode === "exact", "pbot message search 仅支持 --mode auto 或 exact。");
  }
  const input: Record<string, unknown> = { scope: "messages" };
  if (positionals.length) input.query = positionals[0];
  for (const [key, value] of Object.entries(values)) {
    if (key === "offset" || key === "limit") {
      input[key] = requireNonNegativeInt(value, "--" + key);
    } else {
      input[key === "session-id" ? "sessionId" : key] = value;
    }
  }
  return { kind: "search", input };
}

export const messageCommand: CliCommand = {
  name: "message",
  summary: "管理与检索跨宿主工作区对话消息（.pbot/messages/）",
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
    requireThat(workspaceFeatures(configuration).messages, "当前工作区已停用消息归档功能（features.messages: false）。");
    requireThat((await stat(root)).isDirectory(), "工作区必须是目录。");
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
