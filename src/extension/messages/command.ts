import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { inspectWorkspaceMessages, migrateWorkspaceMessages } from "../../services/messages/message-migrate.js";
import {
  clearWorkspaceMessageIndex,
  inspectWorkspaceMessageIndex,
  syncWorkspaceMessageIndex,
} from "../../services/search/message-qmd-backend.js";
import { executeSearch, executeThread } from "../../tools/search/actions.js";
import { searchInput, threadInput } from "../../tools/search/contract.js";

const usage = '用法：/pbot message status | migrate [--dry-run] | search [关键词] | thread <ID> | index [--status|--clear|--rebuild] [--no-embed] | {"query":…}';

export type ParsedMessageCommand =
  | { kind: "status" }
  | { kind: "migrate"; dryRun: boolean }
  | { kind: "search"; input: unknown }
  | { kind: "thread"; input: unknown }
  | { kind: "index"; mode: "status" }
  | { kind: "index"; mode: "clear" }
  | { kind: "index"; mode: "sync"; rebuild: boolean; embed: boolean };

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
  if (sub === "index") {
    let status = false;
    let clear = false;
    let rebuild = false;
    let noEmbed = false;
    for (const token of rest) {
      if (token === "--status") status = true;
      else if (token === "--clear") clear = true;
      else if (token === "--rebuild") rebuild = true;
      else if (token === "--no-embed") noEmbed = true;
      else throw new Error(usage);
    }
    requireThat([status, clear, rebuild].filter(Boolean).length <= 1, "index 的 --status、--clear、--rebuild 不能同时使用。");
    if (status || clear) requireThat(!noEmbed, "index 的 --no-embed 不能与 --status 或 --clear 同时使用。");
    if (status) return { kind: "index", mode: "status" };
    if (clear) return { kind: "index", mode: "clear" };
    return { kind: "index", mode: "sync", rebuild, embed: !noEmbed };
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
  const command = typeof argument === "string" ? parseMessageCommand(argument) : argument;
  const allowWhenMessagesDisabled = command.kind === "index" && (command.mode === "status" || command.mode === "clear");
  if (!allowWhenMessagesDisabled) {
    requireThat(workspace.features.messages, "当前工作区已停用消息归档功能（features.messages: false）。");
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
    case "index": {
      if (command.mode === "status") return inspectWorkspaceMessageIndex(root);
      if (command.mode === "clear") return clearWorkspaceMessageIndex(root);
      requireThat(workspace.features.search !== false, "当前工作区已停用工作区搜索（features.search: false）。");
      return syncWorkspaceMessageIndex(root, { rebuild: command.rebuild, embed: command.embed, signal });
    }
  }
}

export async function runSearchCommand(
  workspace: CommandContext,
  argument: string,
  signal: AbortSignal,
) {
  const { root } = workspace;
  signal.throwIfAborted();
  requireThat(workspace.features.search !== false, "当前工作区已停用工作区搜索（features.search: false）。");
  const rawInput = parseJsonObjectOrQuery(argument);
  return executeSearch(root, searchInput(rawInput), { includeMessages: workspace.features.messages }, signal);
}
