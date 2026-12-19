import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { searchGroupLimits } from "../../../model/search.js";
import { jsonRows } from "../../../common/json.js";
import { requireThat } from "../../../common/validation.js";
import {
  clearWorkspaceSearchIndex,
  inspectWorkspaceSearchIndex,
  syncWorkspaceSearchIndex,
} from "../../../services/search/semantic-index.js";
import { readWorkspaceConfig, workspaceDisabledMessage, workspaceFeatures, workspaceSearchConfig } from "../../../services/workspace/workspace-config.js";
import { setupSearch, type SearchSetupOptions } from "../../../services/search/setup.js";
import { executeSearch } from "../../../tools/search/actions.js";
import { searchInput } from "../../../tools/search/contract.js";
import { printJson, requireNonNegativeInt, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand, CliContext } from "../types.js";

const searchUsage = `用法
  pbot search [关键词或问题] [选项]
  pbot search setup [--url <地址>] [--model <名称>] [--api-key-env <变量名>] [--manual] [--apply]
  pbot search index [--status | --rebuild [--yes] | --clear]

查找文档和历史对话
  --scope all|docs|messages  查两者、只查文档或只查对话；省略时按筛选条件自动选择。
  --path <路径>              限定文档相对路径前缀，如 projects/。
  --host <宿主>              限定对话来源宿主，如 codex、pi。
  --from <时间> --to <时间>  对话起止时间（含），可单独使用；纯日期仅到 UTC 00:00，含当天请写完整时间。
  --full                     附完整定位信息、时间和评分。
  --exact                    仅在本地按字面子串匹配，忽略大小写。
  --limit N                  每组最多 N 条（1–${searchGroupLimits.max}），默认 ${searchGroupLimits.docsDefault} 篇文档、${searchGroupLimits.conversationsDefault} 场会话。
  --session-offset N         对话翻页偏移，保留原条件并填上次的 nextSessionOffset。

省略关键词时默认浏览最近会话（加 --scope docs 浏览近期文档）。
搜索 index、setup 等与子命令同名的词时，用 -- 隔开（如 pbot search -- index）。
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
  无选项时创建或增量更新索引，自动复用中断前保存的分块。缓存保存在本机工作区外。
  --status                   查看索引状态、构建进度和当前检索模式。
  --rebuild                  确认后忽略缓存重新构建索引。
  --yes                      确认全量重建，仅与 --rebuild 一起使用。
  --clear                    删除本工作区的索引缓存。
  建索引会将文档和对话片段发给配置的嵌入服务；启用语义检索后，非 --exact 搜索也会发送查询。

通用选项：--workspace <目录>（默认当前目录），--json（输出 JSON）。`;

type ParsedSearchCli =
  | { kind: "setup"; options: SearchSetupOptions }
  | { kind: "search"; input: Record<string, unknown> }
  | { kind: "index"; mode: "status" }
  | { kind: "index"; mode: "clear" }
  | { kind: "index"; mode: "sync"; rebuild: boolean; confirmed: boolean };

async function confirmRebuild(root: string, url: string, model: string): Promise<boolean> {
  requireThat(process.stdin.isTTY, "非交互环境请用 --rebuild --yes 确认全量重建。");
  const input = createInterface({ input: process.stdin, output: process.stderr });
  const prompt = `即将全量重建 ${root} 的索引，文档和对话片段将重新发送到 ${url}（${model}）。继续吗？[y/N] `;
  try {
    return await new Promise<boolean>(resolve => {
      input.once("SIGINT", () => input.close());
      input.once("close", () => resolve(false));
      input.question(prompt, answer => resolve(/^(y|yes)$/i.test(answer.trim())));
    });
  } finally {
    input.close();
  }
}

function parseSearchCliArgs({ args, firstArgument }: CliContext): ParsedSearchCli {
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;

  if (firstArgument === "setup") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: { url: string, model: string, "api-key-env": string, manual: boolean, apply: boolean },
    });
    const { "api-key-env": keyEnv, ...rest } = values;
    return { kind: "setup", options: { ...rest, ...(keyEnv !== undefined ? { keyEnv } : {}) } };
  }

  if (firstArgument === "index") {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: false,
      options: {
        status: boolean,
        clear: boolean,
        rebuild: boolean,
        yes: boolean,
      },
    });
    requireThat(positionals.length === 0, searchUsage);
    const modeCount = [values.status, values.clear, values.rebuild].filter(Boolean).length;
    requireThat(modeCount <= 1, "pbot search index 的 --status、--clear、--rebuild 不能同时使用。");
    requireThat(!values.yes || values.rebuild, "--yes 仅可与 --rebuild 一起使用。");
    if (values.status) return { kind: "index", mode: "status" };
    if (values.clear) return { kind: "index", mode: "clear" };
    return { kind: "index", mode: "sync", rebuild: values.rebuild === true, confirmed: values.yes === true };
  }

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      scope: string,
      exact: boolean,
      full: boolean,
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

function requiresSearch(command: ParsedSearchCli): boolean {
  return command.kind !== "index" || command.mode === "sync";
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
    if (requiresSearch(parseSearchCliArgs(ctx))) {
      requireThat(workspaceFeatures(configuration).search, "当前工作区已停用工作区搜索（features.search: false）。");
    }
  },
  async run(ctx) {
    const root = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
    const configuration = await readWorkspaceConfig(root);
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    const features = workspaceFeatures(configuration);
    requireThat((await stat(root)).isDirectory(), "工作区必须是目录。");
    const command = parseSearchCliArgs(ctx);
    if (requiresSearch(command)) {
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
      const confirmedSearch = command.rebuild && !command.confirmed ? workspaceSearchConfig(configuration) : undefined;
      if (confirmedSearch) {
        const { embedding } = confirmedSearch;
        requireThat(embedding, "尚未配置语义检索。运行 pbot search setup 查看配置方案。");
        requireThat(await confirmRebuild(root, embedding.url, embedding.model), "已取消重建。");
      }
      const outcome = await withSignals(
        async controller => syncWorkspaceSearchIndex(root, {
          rebuild: command.rebuild,
          ...(confirmedSearch ? { confirmedSearch } : {}),
          signal: controller.signal,
          onProgress({ completedChunks, totalChunks, resumedChunks, embeddedChunks, elapsedMs, estimatedRemainingMs }) {
            if (ctx.json) return;
            const percent = (100 * completedChunks / totalChunks).toFixed(1);
            const rate = elapsedMs && embeddedChunks ? ` · ${(1000 * embeddedChunks / elapsedMs).toFixed(2)} 块/秒` : "";
            const eta = estimatedRemainingMs ? ` · 预计剩余 ${Math.ceil(estimatedRemainingMs / 1000)} 秒` : "";
            const resumed = resumedChunks ? ` · 断点恢复 ${resumedChunks} 块` : "";
            console.error(`索引进度 ${completedChunks}/${totalChunks} (${percent}%)${resumed}${rate}${eta}`);
          },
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
    console.log(ctx.json ? JSON.stringify(outcome.value) : jsonRows(outcome.value));
    return 0;
  },
};
