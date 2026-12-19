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
import { setupSearch, type SearchSetupOptions } from "../../../services/search/setup.js";
import { executeSearch } from "../../../tools/search/actions.js";
import { searchInput } from "../../../tools/search/contract.js";
import { printJson, requireNonNegativeInt, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand } from "../types.js";

const searchUsage = `用法
  pbot search [关键词或问题] [选项]
  pbot search setup [--url <地址>] [--model <名称>] [--api-key-env <变量名>] [--manual] [--apply]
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
  pbot search setup 预览配置，首次默认使用本机 Ollama。运行 ollama list 查看模型。
  --apply 用固定文本试连，成功后写入 .pbot/config.json，默认在会话启动时后台刷新。
  --manual 只手动更新。pbot search index 立即创建或增量更新索引。
  搜索 setup 这个词可用 pbot search --exact setup。
  建索引会将文档和对话片段发给配置的服务。启用语义检索后，搜索也会发送查询。
  --status 查看状态，--rebuild 重新构建，--clear 删除本工作区的索引缓存。

--workspace <目录> 指定工作区（默认当前目录），--json 输出单行 JSON。`;

const searchOnlyFlags = new Set(["--scope", "--exact", "--path", "--host", "--from", "--to", "--session-offset", "--limit"]);

type ParsedSearchCli =
  | { kind: "setup"; options: SearchSetupOptions }
  | { kind: "search"; input: Record<string, unknown> }
  | { kind: "index"; mode: "status" }
  | { kind: "index"; mode: "clear" }
  | { kind: "index"; mode: "sync"; rebuild: boolean };

function isSubcommand(args: readonly string[], name: "index" | "setup"): boolean {
  if (args[0] !== name) return false;
  return !args.slice(1).some(arg => searchOnlyFlags.has(arg.split("=")[0]!));
}

function parseSearchCliArgs(args: string[]): ParsedSearchCli {
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;

  if (isSubcommand(args, "setup")) {
    const { values } = parseArgs({
      args: args.slice(1),
      options: { url: string, model: string, "api-key-env": string, manual: boolean, apply: boolean },
    });
    const { "api-key-env": keyEnv, ...rest } = values;
    return { kind: "setup", options: { ...rest, ...(keyEnv !== undefined ? { keyEnv } : {}) } };
  }

  if (isSubcommand(args, "index")) {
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
    const allowWhenSearchDisabled = isSubcommand(ctx.args, "index") && (ctx.args.includes("--status") || ctx.args.includes("--clear"));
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

    if (command.kind === "setup") {
      const result = await setupSearch(root, configuration, command.options);
      if (ctx.json) printJson(result, true);
      else console.log([
        result.applied ? "语义检索配置已保存" : "语义检索配置预览（尚未写入）",
        "工作区  " + result.workspace, "服务    " + result.url, "模型    " + result.model,
        "刷新    " + (result.refreshOnStart ? "启动会话时后台增量更新" : "手动更新"),
        ...(result.credentials ? ["密钥    " + result.credentials] : []),
        result.data,
        ...(result.applied ? [result.nextStep] : [
          "本机 Ollama 可用 ollama list 查看模型，用 --model 选择其他模型。",
          "确认后试连并保存，若只手动更新可加 --manual：",
          "  pbot search " + ctx.args.map(arg => /^[a-zA-Z0-9_./:@=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'").join(" ")
            + (ctx.workspace ? " --workspace '" + root.replaceAll("'", "'\\''") + "'" : "") + " --apply",
        ]),
      ].join("\n"));
      return 0;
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
