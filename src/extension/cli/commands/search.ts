import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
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

const searchUsage = `用法：
  pbot search [关键词] [--scope all|docs|messages] [--exact] [--path <前缀>] [--host <来源>] [--from <时间>] [--to <时间>] [--session-offset N] [--limit N]
  pbot search index [--status|--clear|--rebuild]
支持 --workspace <目录> 和 --json。默认工作区为当前目录。`;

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
  summary: "搜索工作区文档和跨宿主对话消息，或维护语义向量索引",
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
