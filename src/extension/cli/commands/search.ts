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
  --scope all|docs|messages  查两者、只查文档或只查对话；省略时按筛选条件自动选择。
  --path <路径>              限定文档相对路径前缀，如 projects/。
  --host <宿主>              限定对话来源宿主，如 codex、pi。
  --from <时间> --to <时间>  对话起止时间（含），可单独使用；纯日期仅到 UTC 00:00，含当天请写完整时间。
  --exact                    仅在本地按字面子串匹配，忽略大小写。
  --limit N                  每组最多 N 条（1–${searchGroupLimits.max}），默认 ${searchGroupLimits.docsDefault} 篇文档、${searchGroupLimits.conversationsDefault} 场会话。
  --session-offset N         对话翻页偏移，保留原条件并填上次的 nextSessionOffset。

省略关键词时默认浏览最近会话（加 --scope docs 浏览近期文档）。
搜索 index、setup 等与子命令同名的词时，把选项写在前面（如 pbot search --exact index）。
对话回读见 pbot message --help。
  pbot search "invalid_grant" --path projects/ --exact
  pbot search "发布计划" --to 2026-12-19T10:45:00+08:00
  pbot search --exact index

语义检索配置（pbot search setup）
  默认预览配置（不修改文件），首次默认使用本机 Ollama（可用 ollama list 查看模型）。
  --url <地址>               OpenAI 兼容 embeddings 服务地址。
  --model <名称>             嵌入模型名称。
  --api-key-env <变量名>     凭据环境变量名（配置只保存变量名，不存明文）。
  --manual                   仅手动更新索引（默认在会话启动时后台刷新）。
  --apply                    测试连通后写入 .pbot/config.json。

语义索引管理（pbot search index）
  无选项时创建或增量更新索引；索引缓存保存在本机缓存目录，不写入工作区。
  --status                   查看索引状态和当前检索模式。
  --rebuild                  忽略缓存重新构建索引。
  --clear                    删除本工作区的索引缓存。
  建索引会将文档和对话片段发给配置的嵌入服务；启用语义检索后，非 --exact 搜索也会发送查询。

通用选项：--workspace <目录>（默认当前目录），--json（输出 JSON）。`;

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
      async controller => executeSearch(root, parsed, controller.signal),
      () => console.error("搜索已取消。"),
    );
    if (!outcome.ok) return outcome.exitCode;
    printJson(outcome.value, ctx.json);
    return 0;
  },
};
