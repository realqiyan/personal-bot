import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { inspectWorkspaceMessages, migrateWorkspaceMessages } from "../../services/messages/message-migrate.js";
import {
  clearWorkspaceSearchIndex,
  inspectWorkspaceSearchIndex,
  syncWorkspaceSearchIndex,
} from "../../services/search/semantic-index.js";
import { setupSearch } from "../../services/search/setup.js";
import { readWorkspaceConfig } from "../../services/workspace/workspace-config.js";
import { executeSearch, executeThread } from "../../tools/search/actions.js";
import { searchInput, threadInput } from "../../tools/search/contract.js";

const usage = '用法：/pbot message status | migrate [--dry-run] | search [关键词] | thread <ID> | {"query":…}';

export type ParsedMessageCommand =
  | { kind: "status" }
  | { kind: "migrate"; dryRun: boolean }
  | { kind: "search"; input: unknown }
  | { kind: "thread"; input: unknown };

function parseJsonObjectOrQuery(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (object(parsed)) return parsed;
    } catch { /* Treat non-JSON brace text as a literal search query. */ }
  }
  return { query: trimmed };
}

function parseJsonObjectOrThreadId(text: string): unknown {
  const trimmed = text.trim();
  requireThat(trimmed.length > 0, usage);
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (object(parsed)) return parsed;
    } catch { /* Treat non-JSON brace text as an ID. */ }
  }
  return { id: trimmed };
}

export function parseMessageCommand(input: string | readonly string[]): ParsedMessageCommand {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return { kind: "status" };
    if (trimmed.startsWith("{")) {
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); }
      catch { throw new Error(usage); }
      requireThat(object(parsed), usage);
      return { kind: "search", input: parsed };
    }
    if (trimmed === "search" || /^search\s+/u.test(trimmed)) {
      const rest = trimmed.slice("search".length).trim();
      return { kind: "search", input: parseJsonObjectOrQuery(rest) };
    }
    if (trimmed === "thread" || /^thread\s+/u.test(trimmed)) {
      const rest = trimmed.slice("thread".length).trim();
      return { kind: "thread", input: parseJsonObjectOrThreadId(rest) };
    }
    return parseMessageCommand(trimmed.split(/\s+/));
  }
  const tokens = input.filter(Boolean);
  if (!tokens.length) return { kind: "status" };
  const [sub, ...rest] = tokens;
  if (sub === "status") {
    requireThat(rest.length === 0, usage);
    return { kind: "status" };
  }
  if (sub === "migrate") {
    let dryRun = false;
    for (const token of rest) {
      if (token === "--dry-run") dryRun = true;
      else throw new Error(usage);
    }
    return { kind: "migrate", dryRun };
  }
  if (sub === "search") {
    return { kind: "search", input: parseJsonObjectOrQuery(rest.join(" ")) };
  }
  if (sub === "thread") {
    return { kind: "thread", input: parseJsonObjectOrThreadId(rest.join(" ")) };
  }
  throw new Error(usage);
}

interface CommandContext {
  root: string;
  features: { messages: boolean; search?: boolean };
}

export async function runMessageCommand(
  workspace: CommandContext,
  argument: string | ParsedMessageCommand,
  signal: AbortSignal,
) {
  const { root } = workspace;
  signal.throwIfAborted();
  requireThat(workspace.features.messages, "当前工作区已停用消息归档功能（features.messages: false）。");
  const command = typeof argument === "string" ? parseMessageCommand(argument) : argument;
  if (command.kind === "search" || command.kind === "thread") {
    requireThat(workspace.features.search !== false, "当前工作区已停用工作区搜索（features.search: false）。");
  }
  switch (command.kind) {
    case "status":
      return inspectWorkspaceMessages(root);
    case "migrate":
      return migrateWorkspaceMessages(root, { dryRun: command.dryRun });
    case "search":
      return executeSearch(root, { ...searchInput(command.input), scope: "messages" }, { includeMessages: true }, signal);
    case "thread":
      return executeThread(root, threadInput(command.input), signal);
  }
}

export async function runSearchCommand(
  workspace: CommandContext,
  argument: string,
  signal: AbortSignal,
) {
  const { root } = workspace;
  signal.throwIfAborted();
  const trimmed = argument.trim();
  if (trimmed === "index" || /^index\s+(?:--status|--clear|--rebuild)(?:\s+(?:--status|--clear|--rebuild))*$/u.test(trimmed)) {
    const flags = trimmed.split(/\s+/).slice(1);
    const status = flags.includes("--status");
    const clear = flags.includes("--clear");
    const rebuild = flags.includes("--rebuild");
    requireThat([status, clear, rebuild].filter(Boolean).length <= 1, "index 的 --status、--clear、--rebuild 不能同时使用。");
    if (status) return inspectWorkspaceSearchIndex(root);
    if (clear) return clearWorkspaceSearchIndex(root);
    requireThat(workspace.features.search !== false, "当前工作区已停用工作区搜索（features.search: false）。");
    return syncWorkspaceSearchIndex(root, { includeMessages: workspace.features.messages, rebuild, signal });
  }
  requireThat(workspace.features.search !== false, "当前工作区已停用工作区搜索（features.search: false）。");
  if (trimmed === "setup") return setupSearch(root, await readWorkspaceConfig(root));
  const rawInput = parseJsonObjectOrQuery(argument);
  return executeSearch(root, searchInput(rawInput), { includeMessages: workspace.features.messages }, signal);
}
