import { readFileSync } from "node:fs";
import { join } from "node:path";
import { requireThat } from "../../common/validation.js";
import { messagePageLimits } from "../../model/message.js";
import type { MessageArchive, MessageHost, MessageQuery } from "../../model/message.js";
import type { LocatedMessageArchive } from "../../storage/message-files.js";
import { workspaceMessageFiles } from "./workspace-messages.js";
import { formatExchangeText, messageSessionSpan, messageSessionTitle, orderedMessageExchanges } from "./message-index.js";

export interface MessageNodeBrief {
  host: MessageHost;
  id: string;
  kind: "session" | "exchange";
  path: string;
  line?: number;
  sessionId: string;
  name: string;
  preview: string;
  from: string;
  to: string;
  ready: boolean;
  completed: boolean;
}

export interface MessageSearchMatch extends MessageNodeBrief {
  parents: string[];
  snippet: string;
}

export interface MessageSearchResult {
  matches: MessageSearchMatch[];
  total: number;
  nextOffset: number | null;
  warnings: string[];
}

export interface MessageReadNode extends MessageNodeBrief {
  text: string;
  inputs?: string[];
  assistant?: string;
  totalLength: number;
  nextOffset: number | null;
  parents: MessageNodeBrief[];
  children: MessageNodeBrief[];
  nextChildrenOffset: number | null;
  source: {
    host: MessageHost;
    sessionId: string;
    entryIds: string[];
  };
  warnings: string[];
}

const page = <T>(values: readonly T[], offset: number, limit: number) => ({
  values: values.slice(offset, offset + limit),
  nextOffset: offset + limit < values.length ? offset + limit : null,
});

const previewText = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 100);
const workspaceMessagePath = (relPath: string) => `.pbot/messages/${relPath}`;

export function parseExchangeNodeId(id: string): { archiveId: string } | undefined {
  const index = id.indexOf(":0:");
  if (index <= 0) return undefined;
  return { archiveId: id.slice(0, index) };
}

function sessionBrief(archive: MessageArchive, relPath: string): MessageNodeBrief {
  const ordered = orderedMessageExchanges(archive);
  const span = messageSessionSpan(ordered);
  const name = messageSessionTitle(archive);
  const firstText = ordered[0] ? formatExchangeText(ordered[0]) : "";
  return {
    host: archive.host,
    id: archive.id,
    kind: "session",
    path: workspaceMessagePath(relPath),
    line: 1,
    sessionId: archive.sessionId,
    name,
    preview: previewText(name || firstText),
    from: span.from,
    to: span.to,
    ready: true,
    completed: span.completed,
  };
}

function exchangeBrief(archive: MessageArchive, relPath: string, exchange: MessageArchive["exchanges"][number], title: string, line?: number): MessageNodeBrief {
  return {
    host: archive.host,
    id: exchange.id,
    kind: "exchange",
    path: workspaceMessagePath(relPath),
    ...(line !== undefined ? { line } : {}),
    sessionId: archive.sessionId,
    name: title,
    preview: previewText(formatExchangeText(exchange)),
    from: exchange.from,
    to: exchange.to,
    ready: true,
    completed: exchange.completed,
  };
}

function sliceSnippet(text: string, tokens: readonly string[]): string {
  if (!tokens.length) return text.slice(0, 400);
  const lower = text.toLowerCase();
  let best = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  const start = best >= 0 ? Math.max(0, best - 80) : 0;
  return text.slice(start, start + 400);
}

export function inTimeRange(from: string, to: string, after: number, before: number): boolean {
  const fromMs = from ? Date.parse(from) : NaN;
  const toMs = to ? Date.parse(to) : NaN;
  const startMs = Number.isNaN(fromMs) ? toMs : fromMs;
  const endMs = Number.isNaN(toMs) ? fromMs : toMs;
  if (after !== -Infinity && (Number.isNaN(endMs) || endMs < after)) return false;
  if (before !== Infinity && (Number.isNaN(startMs) || startMs > before)) return false;
  return true;
}

function tokenizeQuery(query: string, exact: boolean): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  if (exact) return [trimmed];
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return parts.length ? [...new Set(parts)] : [trimmed];
}

function longestToken(tokens: readonly string[]): string {
  let best = tokens[0] ?? "";
  for (const token of tokens) {
    if (token.length > best.length) best = token;
  }
  return best;
}

/** Find 1-based line numbers for each exchange id (and optionally a matching token inside it) in a message YAML file. */
export function buildExchangeLineLookup(absolutePath: string): { lines: string[]; byExchangeId: Map<string, { start: number; end: number }> } | undefined {
  let content: string;
  try { content = readFileSync(absolutePath, "utf8"); }
  catch { return undefined; }
  const lines = content.split(/\r?\n/);
  const starts: { id: string; line: number }[] = [];
  let inExchanges = false;
  let exchangesEnd = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inExchanges) {
      if (line === "exchanges:") inExchanges = true;
      continue;
    }
    if (line.length > 0 && !line.startsWith(" ")) {
      exchangesEnd = i;
      break;
    }
    const match = /^  - id:\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(line);
    if (match) {
      const id = match[1] ?? match[2] ?? match[3]!;
      starts.push({ id, line: i + 1 });
    }
  }
  const byExchangeId = new Map<string, { start: number; end: number }>();
  for (let i = 0; i < starts.length; i++) {
    const current = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]!.line - 1 : exchangesEnd;
    byExchangeId.set(current.id, { start: current.line, end });
  }
  return { lines, byExchangeId };
}

export function locateMatchLine(
  lookup: ReturnType<typeof buildExchangeLineLookup>,
  exchangeId: string,
  tokens: readonly string[],
): number | undefined {
  if (!lookup) return undefined;
  const span = lookup.byExchangeId.get(exchangeId);
  if (!span) return undefined;
  if (!tokens.length) return span.start;
  for (let lineNo = span.start; lineNo <= span.end; lineNo++) {
    const lower = (lookup.lines[lineNo - 1] ?? "").toLowerCase();
    if (tokens.some(token => lower.includes(token))) return lineNo;
  }
  return span.start;
}

interface ArchiveSearchItem {
  kind: "session" | "exchange";
  path: string;
  line?: number;
  host: MessageHost;
  id: string;
  sessionId: string;
  name: string;
  from: string;
  to: string;
  completed: boolean;
  snippet: string;
  engine: "rg" | "node";
}

interface MessageSearchOptions {
  query?: string;
  exact?: boolean;
  host?: MessageHost;
  sessionId?: string;
  from?: string;
  to?: string;
}

interface MessageArchiveSearchOutput {
  matches: ArchiveSearchItem[];
  engine: "rg" | "node";
  warnings: string[];
}

/** Search or list workspace `.pbot/messages/` YAML files for dsh Web UI pagination. */
function searchWorkspaceMessageArchives(root: string, options: MessageSearchOptions = {}): MessageArchiveSearchOutput {
  const { host, sessionId, from, to, exact = false } = options;
  const tokens = tokenizeQuery(options.query ?? "", exact);
  const after = from === undefined ? -Infinity : Date.parse(from);
  const before = to === undefined ? Infinity : Date.parse(to);
  requireThat(!Number.isNaN(after) && !Number.isNaN(before) && after <= before, "时间范围无效：请使用 ISO 日期或时间，且 from 不晚于 to。");

  const files = workspaceMessageFiles(root);
  const warnings: string[] = [];
  const legacyNotice = files.migrationNotice();
  if (legacyNotice) warnings.push(legacyNotice);
  const matches: ArchiveSearchItem[] = [];
  let engine: "rg" | "node" = "node";

  if (!tokens.length) {
    const archives = files.listWithPaths(host);
    warnings.push(...files.warnings);
    for (const { archive, relPath } of archives) {
      if (sessionId && archive.sessionId !== sessionId) continue;
      const ordered = orderedMessageExchanges(archive);
      const span = messageSessionSpan(ordered);
      if (!inTimeRange(span.from, span.to, after, before)) continue;
      const title = messageSessionTitle(archive);
      const firstText = ordered[0] ? formatExchangeText(ordered[0]) : "";
      matches.push({
        kind: "session",
        path: workspaceMessagePath(relPath),
        line: 1,
        host: archive.host,
        id: archive.id,
        sessionId: archive.sessionId,
        name: title,
        from: span.from,
        to: span.to,
        completed: span.completed,
        snippet: sliceSnippet(firstText || title, []),
        engine: "node",
      });
    }
  } else {
    const candidate = files.searchCandidateWithPaths(longestToken(tokens));
    engine = candidate.engine;
    warnings.push(...files.warnings);
    for (const { archive, relPath } of candidate.items) {
      if (host && archive.host !== host) continue;
      if (sessionId && archive.sessionId !== sessionId) continue;
      const ordered = orderedMessageExchanges(archive);
      const title = messageSessionTitle(archive);
      let lineLookup: ReturnType<typeof buildExchangeLineLookup> | undefined;
      for (const item of ordered) {
        if (!inTimeRange(item.from, item.to, after, before)) continue;
        const combined = formatExchangeText(item);
        const searchable = `${title}\n${combined}`.toLowerCase();
        if (!tokens.every(token => searchable.includes(token))) continue;
        lineLookup ??= buildExchangeLineLookup(join(files.directory, relPath));
        const line = locateMatchLine(lineLookup, item.id, tokens);
        matches.push({
          kind: "exchange",
          path: workspaceMessagePath(relPath),
          ...(line !== undefined ? { line } : {}),
          host: archive.host,
          id: item.id,
          sessionId: archive.sessionId,
          name: title,
          from: item.from,
          to: item.to,
          completed: item.completed,
          snippet: sliceSnippet(combined, tokens),
          engine,
        });
      }
    }
  }

  matches.sort((a, b) => b.to.localeCompare(a.to) || a.id.localeCompare(b.id));
  return { matches, engine, warnings: [...new Set(warnings)] };
}

/** Paginated message search (used by dsh Web UI and internal callers). */
export function searchWorkspaceMessages(root: string, query: MessageQuery = {}): MessageSearchResult {
  const rawOffset = query.offset ?? 0;
  const rawLimit = query.limit ?? messagePageLimits.search.default;
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? Math.min(rawOffset, 10_000_000) : 0;
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1
    ? Math.min(rawLimit, messagePageLimits.search.max)
    : messagePageLimits.search.default;
  const result = searchWorkspaceMessageArchives(root, {
    ...(query.query !== undefined ? { query: query.query } : {}),
    ...(query.host !== undefined ? { host: query.host } : {}),
    ...(query.sessionId !== undefined ? { sessionId: query.sessionId } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
  });
  const paged = page(result.matches, offset, limit);
  return {
    matches: paged.values.map(item => ({
      host: item.host,
      id: item.id,
      kind: item.kind,
      path: item.path,
      ...(item.line !== undefined ? { line: item.line } : {}),
      sessionId: item.sessionId,
      name: item.name,
      preview: previewText(item.snippet || item.name),
      from: item.from,
      to: item.to,
      ready: true,
      completed: item.completed,
      parents: item.kind === "exchange" ? [parseExchangeNodeId(item.id)?.archiveId ?? ""].filter(Boolean) : [],
      snippet: item.snippet,
    })),
    total: result.matches.length,
    nextOffset: paged.nextOffset,
    warnings: result.warnings,
  };
}

function sliceText(text: string, offset: number, limit: number) {
  requireThat(offset <= text.length, "读取位置超出正文。");
  let start = offset;
  if (start && /[\uDC00-\uDFFF]/.test(text[start] ?? "")) start--;
  let end = Math.min(text.length, start + limit);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end += end - start === 1 ? 1 : -1;
  return {
    text: text.slice(start, end),
    totalLength: text.length,
    nextOffset: end < text.length ? end : null,
  };
}

/** Read a message session root or individual exchange (used by dsh Web UI). */
export function readWorkspaceMessages(
  root: string,
  id: string,
  offset = 0,
  limit: number = messagePageLimits.read.default,
  childrenOffset = 0,
  host?: MessageHost,
): MessageReadNode {
  const files = workspaceMessageFiles(root);
  const baseWarnings: string[] = [];
  const legacyNotice = files.migrationNotice();
  if (legacyNotice) baseWarnings.push(legacyNotice);

  // 1. Exchange: <archiveId>:0:<end>
  const parsedExchange = parseExchangeNodeId(id);
  if (parsedExchange) {
    const located: LocatedMessageArchive | undefined = files.readWithPath(parsedExchange.archiveId);
    requireThat(located && (!host || located.archive.host === host), "消息节点不存在，请重新搜索。");
    const { archive, relPath } = located;
    const exchange = archive.exchanges.find(item => item.id === id);
    requireThat(exchange, "消息节点不存在，请重新搜索。");
    const title = messageSessionTitle(archive);
    const lookup = buildExchangeLineLookup(join(files.directory, relPath));
    const line = locateMatchLine(lookup, exchange.id, []);
    const formatted = formatExchangeText(exchange);
    const sliced = sliceText(formatted, offset, limit);
    return {
      ...exchangeBrief(archive, relPath, exchange, title, line),
      ...sliced,
      inputs: [...exchange.inputs],
      ...(exchange.assistant !== undefined ? { assistant: exchange.assistant } : {}),
      parents: [sessionBrief(archive, relPath)],
      children: [],
      nextChildrenOffset: null,
      source: {
        host: archive.host,
        sessionId: archive.sessionId,
        entryIds: exchange.entryIds,
      },
      warnings: [...new Set([...baseWarnings, ...files.warnings])],
    };
  }

  // 2. Session root: <archiveId>
  const located = files.readWithPath(id);
  requireThat(located && (!host || located.archive.host === host), "消息节点不存在，请重新搜索。");
  const { archive, relPath } = located;
  const ordered = orderedMessageExchanges(archive);
  const title = messageSessionTitle(archive);
  const lookup = buildExchangeLineLookup(join(files.directory, relPath));
  const allChildren: MessageNodeBrief[] = ordered.map(item =>
    exchangeBrief(archive, relPath, item, title, locateMatchLine(lookup, item.id, [])),
  );
  const pagedChildren = page(allChildren, childrenOffset, 20);
  const body = ordered.map(formatExchangeText).join("\n\n---\n\n");
  const fullText = title ? (body ? `${title}\n\n${body}` : title) : body;
  const sliced = sliceText(fullText, offset, limit);
  return {
    ...sessionBrief(archive, relPath),
    ...sliced,
    parents: [],
    children: pagedChildren.values,
    nextChildrenOffset: pagedChildren.nextOffset,
    source: {
      host: archive.host,
      sessionId: archive.sessionId,
      entryIds: ordered.flatMap(item => item.entryIds),
    },
    warnings: [...new Set([...baseWarnings, ...files.warnings])],
  };
}
