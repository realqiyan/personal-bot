import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { searchGroupLimits } from "../../../model/search.js";
import { requireThat } from "../../../common/validation.js";
import {
  clearWorkspaceSearchIndex,
  inspectWorkspaceSearchIndex,
  syncWorkspaceSearchIndex,
} from "../../../services/search/semantic-index.js";
import { readWorkspaceConfig, workspaceDisabledMessage, workspaceFeatures } from "../../../services/workspace/workspace-config.js";
import { executeSearch } from "../../../tools/search/actions.js";
import { searchInput } from "../../../tools/search/contract.js";
import { printJson, requireNonNegativeInt, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand } from "../types.js";

const searchUsage = `用法
  pbot search [关键词或问题] [选项]
  pbot search index [--status | --rebuild | --clear]

查找文档和历史对话
  --scope all|docs|messages  查两者、只查文档或只查对话。默认随筛选条件收窄。
  --path <路径>              限定文档的相对路径，如 projects/。
  --host <宿主>              限定对话来源，如 codex 或 pi。
  --from <时间> --to <时间>  对话起止时间，含边界，可单独使用。纯日期按 UTC 零点计。
  --exact                    在本地按字面子串匹配，忽略大小写。
  --limit N                  每组最多 N 条（1–${searchGroupLimits.max}），默认 ${searchGroupLimits.docsDefault} 篇文档、${searchGroupLimits.conversationsDefault} 场会话。
  --session-offset N         翻到下一批会话，保留查询条件，N 填 nextSessionOffset。

省略关键词时，用 --scope docs 浏览近期文档，--scope messages 浏览最近会话。
文档按路径查看，对话回读见 pbot help message。
  pbot search "invalid_grant" --path projects/ --exact
  pbot search "发布计划" --to 2026-12-19T10:45:00+08:00
  pbot search --exact index

语义索引
  在 .pbot/config.json 的 search.embedding 中设置 url 和 model，按需设置 apiKey。
  用 pbot search index 创建或更新索引，search.engine 使用默认值 auto。
  建索引会将文档和对话片段发给配置的服务。启用语义检索后，搜索也会发送查询。
  --status 查看状态，--rebuild 重新构建，--clear 删除本工作区的索引缓存。

--workspace <目录> 指定工作区（默认当前目录），--json 输出单行 JSON。`;

const searchOnlyFlags = new Set(["--scope", "--exact", "--path", "--host", "--from", "--to", "--session-offset", "--limit"]);

type ParsedSearchCli =
  | { kind: "search"; input: Record<string, unknown> }
  | { kind: "index"; mode: "status" }
  | { kind: "index"; mode: "clear" }
  | { kind: "index"; mode: "sync"; rebuild: boolean };

function isIndexSubcommand(args: readonly string[]): boolean {
  if (args[0] !== "index") return false;
  return !args.slice(1).some(arg => searchOnlyFlags.has(arg.split("=")[0]!));
}

function parseSearchCliArgs(args: string[]): ParsedSearchCli {
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;

  if (isIndexSubcommand(args)) {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: false,
      options: {
        status: boolean,
        clear: boolean,
        rebuild: boolean,
      },
    });
    requireThat(positionals.length === 0, searchUsage);
    const modeCount = [values.status, values.clear, values.rebuild].filter(Boolean).length;
    requireThat(modeCount <= 1, "pbot search index 的 --status、--clear、--rebuild 不能同时使用。");
    if (values.status) return { kind: "index", mode: "status" };
    if (values.clear) return { kind: "index", mode: "clear" };
    return { kind: "index", mode: "sync", rebuild: values.rebuild === true };
  }

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      scope: string,
      exact: boolean,
      path: string,
      host: string,
      from: string,
      to: string,
      "session-offset": string,
      limit: string,
    },
  });
  requireThat(positionals.length <= 1, searchUsage);
  const input: Record<string, unknown> = {};
  if (positionals.length) input.query = positionals[0];
  for (const [key, value] of Object.entries(values)) {
    if (key === "session-offset") {
      input.sessionOffset = requireNonNegativeInt(value, "--session-offset");
    } else if (key === "limit") {
      input.limit = requireNonNegativeInt(value, "--limit");
    } else if (key === "path") {
      input.pathPrefix = value;
    } else if (key === "exact") {
      if (value) input.exact = true;
    } else {
      input[key] = value;
    }
  }
  return { kind: "search", input };
}

export const searchCommand: CliCommand = {
  name: "search",
  summary: "查找工作区文档和历史对话，管理语义索引",
  usage: searchUsage,
  updatePolicy: "workspace",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  beforeUpdate(ctx, _root, configuration) {
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    const allowWhenSearchDisabled = isIndexSubcommand(ctx.args) && (ctx.args.includes("--status") || ctx.args.includes("--clear"));
    if (!allowWhenSearchDisabled) {
      requireThat(workspaceFeatures(configuration).search, "当前工作区已停用工作区搜索（features.search: false）。");
    }
  },
  async run(ctx) {
    const root = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
    const configuration = await readWorkspaceConfig(root);
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    const features = workspaceFeatures(configuration);
    requireThat((await stat(root)).isDirectory(), "工作区必须是目录。");
    const command = parseSearchCliArgs(ctx.args);
    const allowWhenSearchDisabled = command.kind === "index" && (command.mode === "status" || command.mode === "clear");
    if (!allowWhenSearchDisabled) {
      requireThat(features.search, "当前工作区已停用工作区搜索（features.search: false）。");
    }

    if (command.kind === "index") {
      if (command.mode === "status") {
        printJson(inspectWorkspaceSearchIndex(root), ctx.json);
        return 0;
      }
      if (command.mode === "clear") {
        printJson(await clearWorkspaceSearchIndex(root), ctx.json);
        return 0;
      }
      const outcome = await withSignals(
        async controller => syncWorkspaceSearchIndex(root, {
          includeMessages: features.messages,
          rebuild: command.rebuild,
          signal: controller.signal,
        }),
        () => console.error("索引更新已取消。"),
      );
      if (!outcome.ok) return outcome.exitCode;
      printJson(outcome.value, ctx.json);
      return 0;
    }

    const parsed = searchInput(command.input);
    const outcome = await withSignals(
      async controller => executeSearch(root, parsed, { includeMessages: features.messages }, controller.signal),
      () => console.error("搜索已取消。"),
    );
    if (!outcome.ok) return outcome.exitCode;
    printJson(outcome.value, ctx.json);
    return 0;
  },
};
