import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { requireThat } from "../../../common/validation.js";
import { readWorkspaceConfig, workspaceDisabledMessage, workspaceFeatures } from "../../../services/workspace/workspace-config.js";
import { executeSearch } from "../../../tools/search/actions.js";
import { searchInput } from "../../../tools/search/contract.js";
import { printJson, requireNonNegativeInt, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand } from "../types.js";

const searchUsage = `用法：
  pbot search [关键词] [--scope all|docs|messages] [--mode auto|hybrid|bm25|exact] [--path <前缀>] [--host <来源>] [--session-id <ID>] [--from <时间>] [--to <时间>] [--offset N] [--limit N]
支持 --workspace <目录> 和 --json。默认工作区为当前目录。`;

function parseSearchArgs(args: string[]): Record<string, unknown> {
  const string = { type: "string" } as const;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      scope: string,
      mode: string,
      path: string,
      host: string,
      "session-id": string,
      from: string,
      to: string,
      offset: string,
      limit: string,
    },
  });
  requireThat(positionals.length <= 1, searchUsage);
  const input: Record<string, unknown> = {};
  if (positionals.length) input.query = positionals[0];
  for (const [key, value] of Object.entries(values)) {
    if (key === "offset" || key === "limit") {
      input[key] = requireNonNegativeInt(value, "--" + key);
    } else if (key === "session-id") {
      input.sessionId = value;
    } else if (key === "path") {
      input.pathPrefix = value;
    } else {
      input[key] = value;
    }
  }
  return input;
}

export const searchCommand: CliCommand = {
  name: "search",
  summary: "搜索工作区文档和跨宿主对话消息（自动适配 qmd、rg）",
  usage: searchUsage,
  updatePolicy: "workspace",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  beforeUpdate(_ctx, _root, configuration) {
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    requireThat(workspaceFeatures(configuration).search, "当前工作区已停用工作区搜索（features.search: false）。");
  },
  async run(ctx) {
    const root = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
    const configuration = await readWorkspaceConfig(root);
    requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
    const features = workspaceFeatures(configuration);
    requireThat(features.search, "当前工作区已停用工作区搜索（features.search: false）。");
    requireThat((await stat(root)).isDirectory(), "工作区必须是目录。");
    const parsed = searchInput(parseSearchArgs(ctx.args));
    const outcome = await withSignals(
      async controller => executeSearch(root, parsed, { includeMessages: features.messages }, controller.signal),
      () => console.error("搜索已取消。"),
    );
    if (!outcome.ok) return outcome.exitCode;
    printJson(outcome.value, ctx.json);
    return 0;
  },
};
