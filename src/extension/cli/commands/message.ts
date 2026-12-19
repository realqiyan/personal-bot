import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { threadLimits } from "../../../model/search.js";
import { jsonRows, object } from "../../../common/json.js";
import { requireThat } from "../../../common/validation.js";
import { parseMessageCommand, type ParsedMessageCommand } from "../../messages/command.js";
import { readWorkspaceConfig, workspaceDisabledMessage, workspaceFeatures } from "../../../services/workspace/workspace-config.js";
import { printJson, requireNonNegativeInt, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand } from "../types.js";

const messageUsage = `用法
  pbot message status
  pbot message migrate [--dry-run]
  pbot message search [关键词或问题] [--exact] [--full] [--host <宿主>] [--from <时间>] [--to <时间>]
                      [--session-offset N] [--limit N]
  pbot message thread <会话或轮次 ID | read 或 next 的 JSON> [选项]

归档管理
  status                     查看已归档会话数与待迁移的旧记录。
  migrate [--dry-run]        将旧版 .pbot/history/raw/ 归档迁移到 .pbot/messages/（保留源文件；--dry-run 仅预览）。

查找对话
  pbot message search 只查历史对话；筛选与翻页选项同 pbot search --help。

回读一条分支（pbot message thread）
  分页      --from-turn N 指定起始轮次（会话 ID 默认从第 1 轮开始，轮次 ID 分页须传此项）。
            --limit N 每页上限（1–${threadLimits.maxTurns}），默认问答 ${threadLimits.defaultTurns} 轮、仅用户输入 ${threadLimits.defaultUserOnlyTurns} 轮。
  看前后文  用命中轮次 ID，配合 --before N 和 --after N，默认前 ${threadLimits.defaultBefore} 轮、后 ${threadLimits.defaultAfter} 轮。
  --view turns|user_only     看问答（默认）或只看用户输入。
  --branch N                 选择分支（从 1 起），默认选最近活跃的匹配分支。
  --from <时间> --to <时间>  限定时间范围（含），轮次在该范围内从 1 起算；纯日期仅到 UTC 00:00，含当天请写完整时间。
  --expected-turn-id <ID>    按 read 或 next 续读时原样传入，手动跳页时省略。

可直接粘贴单引号包裹的 read 或 next 对象。只看用户输入时加 --view user_only。
示例（将 ID 换成搜索结果中的值）
  pbot message thread pi-19-example --view user_only --from-turn 4 --limit 5
  pbot message thread pi-19-example:0:e7 --before 2 --after 3

通用选项：--workspace <目录>（默认当前目录），--json（输出 JSON）。`;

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
        full: boolean,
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
        "expected-turn-id": string,
        limit: string,
      },
    });
    requireThat(positionals.length === 1, messageUsage);
    const value = positionals[0]!;
    const input: unknown = value.trimStart().startsWith("{") ? JSON.parse(value) : { id: value };
    requireThat(object(input), messageUsage);
    for (const [key, value] of Object.entries(values)) {
      if (key === "branch" || key === "before" || key === "after" || key === "limit") {
        input[key] = requireNonNegativeInt(value, "--" + key);
      } else if (key === "expected-turn-id") {
        input.expectedTurnId = value;
      } else if (key === "from-turn") {
        input.fromTurn = requireNonNegativeInt(value, "--from-turn");
      } else {
        input[key] = value;
      }
    }
    return { kind: "thread", input };
  }

  try {
    return parseMessageCommand(args);
  } catch {
    throw new Error(messageUsage);
  }
}

export const messageCommand: CliCommand = {
  name: "message",
  summary: "查找和回读历史对话，管理消息归档",
  usage: messageUsage,
  updatePolicy: "workspace",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  beforeUpdate(ctx, _root, configuration) {
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    const { kind } = parseMessageAction(ctx.args);
    if (kind === "search" || kind === "thread") {
      requireThat(workspaceFeatures(configuration).search, "当前工作区已停用工作区搜索（features.search: false）。");
    }
  },
  async run(ctx) {
    const root = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
    const configuration = await readWorkspaceConfig(root);
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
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
    if (command.kind === "search" && !ctx.json) console.log(jsonRows(result));
    else printJson(result, ctx.json);
    if ("errors" in result && (result.errors.length || result.skipped.length)) return 1;
    return 0;
  },
};
