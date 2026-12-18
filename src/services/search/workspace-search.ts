import { spawn } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { parseYaml } from "../../common/yaml.js";
import {
  searchModes,
  searchPageLimits,
  searchScopes,
  type WorkspaceDocMatch,
  type WorkspaceMessageMatch,
  type WorkspaceSearchEngine,
  type WorkspaceSearchMatch,
  type WorkspaceSearchMode,
  type WorkspaceSearchQuery,
  type WorkspaceSearchResult,
  type WorkspaceSearchScope,
} from "../../model/search.js";
import { searchWorkspaceMessageArchives } from "../messages/message-query.js";
import { readWorkspaceSearchConfigSync } from "../workspace/workspace-config.js";

const qmdTimeoutMs = 15_000;
const rgTimeoutMs = 10_000;
const killGraceMs = 1_000;
const maxBufferBytes = 8 * 1024 * 1024;
const maxNodeScanFileBytes = 1024 * 1024;
const maxNodeScanFiles = 2000;
const qmdIndexPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ignoredNodeDirs = new Set([".git", ".pbot", ".agents", "node_modules", ".venv", "venv", "__pycache__", "dist", "lib", "build", ".cache"]);
const ignoredNodeExts = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar", ".tgz", ".wasm", ".sqlite", ".db", ".lock", ".csv", ".svg"]);

interface QmdCollectionInfo {
  name: string;
  absolutePath: string;
  relativePath: string;
}

interface CommandRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function runCommandAsync(
  command: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; maxBuffer: number; signal?: AbortSignal },
): Promise<CommandRunResult> {
  const { cwd, timeoutMs, maxBuffer, signal } = options;
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("搜索已取消。"));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const terminate = () => {
      if (child.killed || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill("SIGTERM"); } catch { /* Process may have exited. */ }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* Process may have exited. */ }
          }
        }, killGraceMs);
        killTimer.unref();
      }
    };

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    child.once("exit", clearKillTimer);
    child.once("error", clearKillTimer);

    const onAbort = () => {
      terminate();
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(signal?.reason instanceof Error ? signal.reason : new Error("搜索已取消。"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        overflowed = true;
        terminate();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        overflowed = true;
        terminate();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on("error", error => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ status: null, stdout: "", stderr: "", error: error.message });
    });

    child.on("close", code => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        resolvePromise({ status: null, stdout, stderr, error: `${command} 执行超时（${timeoutMs}ms）。` });
        return;
      }
      if (overflowed) {
        resolvePromise({ status: null, stdout, stderr, error: `${command} 输出超过上限。` });
        return;
      }
      resolvePromise({ status: code, stdout, stderr });
    });
  });
}

function normalizePrefix(prefix?: string): string | undefined {
  if (!prefix) return undefined;
  const cleaned = prefix.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleaned) return undefined;
  requireThat(!cleaned.split("/").includes(".."), "pathPrefix 不能包含 ..。");
  return cleaned;
}

function insideRoot(realRoot: string, candidate: string): string | undefined {
  const resolved = resolve(realRoot, candidate);
  let target = resolved;
  try { target = realpathSync(resolved); }
  catch { /* Fallback to lexical check if file vanished mid-query. */ }
  if (target === realRoot) return "";
  if (!target.startsWith(realRoot + sep)) return undefined;
  return relative(realRoot, target).replaceAll("\\", "/");
}

function matchesPrefix(relPath: string, prefix?: string): boolean {
  if (!prefix) return true;
  if (prefix.endsWith("/")) return relPath.startsWith(prefix);
  return relPath === prefix || relPath.startsWith(prefix + "/");
}

function validatedQmdIndex(indexName?: string): string | undefined {
  const trimmed = indexName?.trim();
  if (!trimmed) return undefined;
  requireThat(qmdIndexPattern.test(trimmed), "search.qmdIndex 仅允许字母、数字、下划线或连字符，且不能以符号开头。");
  return trimmed;
}

function qmdConfigPath(indexName?: string): string {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const name = validatedQmdIndex(indexName) ?? "index";
  return join(configHome, "qmd", `${name}.yml`);
}

/** Discover qmd collections whose configured path covers or resides within this workspace root. */
export function discoverWorkspaceQmdCollections(realRoot: string, indexName?: string): QmdCollectionInfo[] {
  let configPath: string;
  try { configPath = qmdConfigPath(indexName); }
  catch { return []; }
  let content: string;
  try { content = readFileSync(configPath, "utf8"); }
  catch { return []; }
  let parsed: unknown;
  try { parsed = parseYaml(content); }
  catch { return []; }
  if (!object(parsed) || !object(parsed.collections)) return [];

  const results: QmdCollectionInfo[] = [];
  for (const [name, entry] of Object.entries(parsed.collections)) {
    if (!object(entry) || typeof entry.path !== "string" || !entry.path.trim()) continue;
    let absPath: string;
    try { absPath = realpathSync(entry.path); }
    catch { continue; }
    const withTrailingSep = (dir: string) => (dir.endsWith(sep) ? dir : dir + sep);
    const coversWorkspace = absPath === realRoot || realRoot.startsWith(withTrailingSep(absPath));
    const insideWorkspace = absPath.startsWith(withTrailingSep(realRoot));
    if (!coversWorkspace && !insideWorkspace) continue;
    const relPath = coversWorkspace ? "" : relative(realRoot, absPath).replaceAll("\\", "/");
    results.push({ name, absolutePath: absPath, relativePath: relPath });
  }
  return results;
}

function overlappingCollections(collections: readonly QmdCollectionInfo[], prefix?: string): QmdCollectionInfo[] {
  if (!prefix) return [...collections];
  const bare = prefix.replace(/\/+$/, "");
  return collections.filter(col =>
    col.relativePath === "" ||
    col.relativePath === bare ||
    col.relativePath.startsWith(bare + "/") ||
    bare.startsWith(col.relativePath + "/"),
  );
}

/** Sanitize user query for qmd typed query lines (`lex:` / `vec:`), avoiding syntax rejections. */
export function sanitizeQmdLine(query: string): string {
  let cleaned = query
    .replace(/[\r\n\t]+/g, " ")
    .replace(/^(?:lex|vec|hyde|intent|expand)\s*:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const quoteCount = (cleaned.match(/"/g) ?? []).length;
  if (quoteCount % 2 !== 0) cleaned = cleaned.replaceAll('"', " ").replace(/\s+/g, " ").trim();
  return cleaned;
}

function cleanQmdSnippet(snippet: string): string {
  const lines = snippet.split(/\r?\n/);
  if (lines[0]?.startsWith("@@ ")) lines.shift();
  return lines.join("\n").trim().slice(0, 600);
}

function parseQmdJsonOutput(
  stdout: string,
  realRoot: string,
  engine: "qmd-query" | "qmd-search",
  collections: readonly QmdCollectionInfo[],
  prefix?: string,
): WorkspaceDocMatch[] | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); }
  catch { return undefined; }
  if (!Array.isArray(parsed)) return undefined;

  const matches: WorkspaceDocMatch[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!object(item) || typeof item.file !== "string") continue;
    if (item.file.startsWith("qmd://")) continue;
    const relPath = insideRoot(realRoot, item.file);
    if (!relPath || relPath.startsWith(".pbot/") || !matchesPrefix(relPath, prefix)) continue;
    if (seen.has(relPath)) continue;
    seen.add(relPath);
    const col = collections.find(c => c.relativePath === "" || relPath === c.relativePath || relPath.startsWith(c.relativePath + "/"));
    const line = typeof item.line === "number" && Number.isInteger(item.line) && item.line > 0 ? item.line : undefined;
    const score = typeof item.score === "number" && Number.isFinite(item.score) ? item.score : undefined;
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : basename(relPath);
    const snippet = typeof item.snippet === "string" ? cleanQmdSnippet(item.snippet) : "";
    matches.push({
      kind: "doc",
      path: relPath,
      title,
      ...(line !== undefined ? { line } : {}),
      snippet,
      ...(score !== undefined ? { score } : {}),
      ...(col ? { collection: col.name } : {}),
      engine,
    });
  }
  return matches;
}

async function runQmd(
  realRoot: string,
  subcommand: "query" | "search",
  query: string,
  collections: readonly QmdCollectionInfo[],
  fetchLimit: number,
  indexName?: string,
  prefix?: string,
  signal?: AbortSignal,
): Promise<{ ok: true; matches: WorkspaceDocMatch[] } | { ok: false; reason: string }> {
  const clean = sanitizeQmdLine(query);
  if (!clean) return { ok: true, matches: [] };
  const safeIndex = validatedQmdIndex(indexName);
  const args: string[] = [];
  if (safeIndex) args.push("--index", safeIndex);
  if (subcommand === "query") {
    args.push("query", `lex: ${clean}\nvec: ${clean}`, "--no-rerank");
  } else {
    args.push("search", clean);
  }
  args.push("--full-path", "--format", "json", "-n", String(fetchLimit));
  for (const col of collections) args.push("-c", col.name);

  const result = await runCommandAsync("qmd", args, {
    cwd: realRoot,
    timeoutMs: qmdTimeoutMs,
    maxBuffer: maxBufferBytes,
    ...(signal ? { signal } : {}),
  });
  if (result.error) {
    return { ok: false, reason: result.error };
  }
  if (result.status !== 0) {
    return { ok: false, reason: (result.stderr || `qmd exited with code ${result.status}`).trim().slice(0, 200) };
  }
  const parsed = parseQmdJsonOutput(result.stdout, realRoot, subcommand === "query" ? "qmd-query" : "qmd-search", collections, prefix);
  if (!parsed) return { ok: false, reason: "qmd 返回了无法解析的 JSON 输出。" };
  return { ok: true, matches: parsed };
}

function extractTitle(content: string, relPath: string): string {
  const lines = content.split(/\r?\n/, 30);
  let i = 0;
  if (lines[0]?.trim() === "---") {
    i = 1;
    while (i < lines.length && lines[i]?.trim() !== "---") {
      const m = /^title:\s*(?:"([^"]+)"|'([^']+)'|(.+))\s*$/.exec(lines[i]!);
      if (m) {
        const value = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (value) return value;
      }
      i++;
    }
    i++;
  }
  for (; i < lines.length; i++) {
    const heading = /^#\s+(.+)$/.exec(lines[i]!.trim());
    if (heading) return heading[1]!.trim();
  }
  return basename(relPath);
}

function buildContextSnippet(lines: readonly string[], lineNumber: number): string {
  const start = Math.max(0, lineNumber - 2);
  const end = Math.min(lines.length, lineNumber + 3);
  return lines.slice(start, end).join("\n").trim().slice(0, 500);
}

function tokenize(query: string, exact: boolean): string[] {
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

function resolveSearchDir(realRoot: string, prefix?: string): { dir: string; prefix?: string } | undefined {
  if (!prefix) return { dir: realRoot };
  const bare = prefix.replace(/\/+$/, "");
  const candidate = resolve(realRoot, bare);
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  if (stat?.isDirectory() && !stat.isSymbolicLink()) {
    const inside = insideRoot(realRoot, candidate);
    if (inside === undefined) return undefined;
    return { dir: candidate, prefix };
  }
  if (stat?.isFile() && !stat.isSymbolicLink()) {
    const inside = insideRoot(realRoot, candidate);
    if (inside === undefined) return undefined;
    return { dir: candidate, prefix };
  }
  return { dir: realRoot, prefix };
}

function readBoundedTextFile(absPath: string): string | undefined {
  const info = lstatSync(absPath, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > maxNodeScanFileBytes) return undefined;
  let content: string;
  try { content = readFileSync(absPath, "utf8"); }
  catch { return undefined; }
  if (content.includes("\0")) return undefined;
  return content;
}

async function searchDocsWithRg(
  realRoot: string,
  query: string,
  exact: boolean,
  prefix?: string,
  signal?: AbortSignal,
): Promise<{ ok: true; matches: WorkspaceDocMatch[] } | { ok: false }> {
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return { ok: true, matches: [] };
  const tokens = tokenize(query, exact);
  if (!tokens.length) return { ok: true, matches: [] };

  const primary = longestToken(tokens);
  const args = [
    "--ignore-case",
    "--fixed-strings",
    "--files-with-matches",
    "--glob", "!.pbot/**",
    "--glob", "!.git/**",
    "--",
    primary,
    target.dir,
  ];
  const result = await runCommandAsync("rg", args, {
    cwd: realRoot,
    timeoutMs: rgTimeoutMs,
    maxBuffer: maxBufferBytes,
    ...(signal ? { signal } : {}),
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) return { ok: false };
  if (result.status === 1) return { ok: true, matches: [] };

  const matches: WorkspaceDocMatch[] = [];
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const relPath = insideRoot(realRoot, trimmed);
    if (!relPath || relPath.startsWith(".pbot/") || relPath.startsWith(".git/") || !matchesPrefix(relPath, prefix)) continue;
    const content = readBoundedTextFile(join(realRoot, relPath));
    if (content === undefined) continue;
    const lower = content.toLowerCase();
    if (!tokens.every(token => lower.includes(token))) continue;
    const lines = content.split(/\r?\n/);
    let hitLine = 1;
    for (let i = 0; i < lines.length; i++) {
      const lineLower = lines[i]!.toLowerCase();
      if (tokens.some(token => lineLower.includes(token))) {
        hitLine = i + 1;
        break;
      }
    }
    matches.push({
      kind: "doc",
      path: relPath,
      title: extractTitle(content, relPath),
      line: hitLine,
      snippet: buildContextSnippet(lines, hitLine),
      engine: "rg",
    });
  }
  matches.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, matches };
}

function listDocsFilesNode(realRoot: string, dir: string, out: string[]) {
  if (out.length >= maxNodeScanFiles) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (out.length >= maxNodeScanFiles) return;
    if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoredNodeDirs.has(entry.name)) continue;
      listDocsFilesNode(realRoot, full, out);
    } else if (entry.isFile()) {
      const dot = entry.name.lastIndexOf(".");
      const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : "";
      if (ignoredNodeExts.has(ext)) continue;
      const rel = relative(realRoot, full).replaceAll("\\", "/");
      out.push(rel);
    }
  }
}

function searchDocsWithNode(realRoot: string, query: string, exact: boolean, prefix?: string): WorkspaceDocMatch[] {
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return [];
  const tokens = tokenize(query, exact);
  const files: string[] = [];
  const stat = lstatSync(target.dir, { throwIfNoEntry: false });
  if (stat?.isFile()) {
    const rel = insideRoot(realRoot, target.dir);
    if (rel) files.push(rel);
  } else if (stat?.isDirectory()) {
    listDocsFilesNode(realRoot, target.dir, files);
  }
  files.sort();
  const matches: WorkspaceDocMatch[] = [];
  for (const relPath of files) {
    if (!matchesPrefix(relPath, prefix)) continue;
    const content = readBoundedTextFile(join(realRoot, relPath));
    if (content === undefined) continue;
    if (!tokens.length) {
      const lines = content.split(/\r?\n/);
      matches.push({
        kind: "doc",
        path: relPath,
        title: extractTitle(content, relPath),
        line: 1,
        snippet: lines.slice(0, 5).join("\n").trim().slice(0, 400),
        engine: "node",
      });
      continue;
    }
    const lower = content.toLowerCase();
    if (!tokens.every(token => lower.includes(token))) continue;
    const lines = content.split(/\r?\n/);
    let hitLine = 1;
    for (let i = 0; i < lines.length; i++) {
      const lineLower = lines[i]!.toLowerCase();
      if (tokens.some(token => lineLower.includes(token))) {
        hitLine = i + 1;
        break;
      }
    }
    matches.push({
      kind: "doc",
      path: relPath,
      title: extractTitle(content, relPath),
      line: hitLine,
      snippet: buildContextSnippet(lines, hitLine),
      engine: "node",
    });
  }
  return matches;
}

async function listDocsFiles(
  realRoot: string,
  prefix?: string,
  signal?: AbortSignal,
): Promise<{ matches: WorkspaceDocMatch[]; engine: "rg" | "node" }> {
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return { matches: [], engine: "node" };
  const result = await runCommandAsync("rg", ["--files", "--glob", "!.pbot/**", "--glob", "!.git/**", target.dir], {
    cwd: realRoot,
    timeoutMs: rgTimeoutMs,
    maxBuffer: maxBufferBytes,
    ...(signal ? { signal } : {}),
  });
  if (!result.error && (result.status === 0 || result.status === 1)) {
    const relPaths = result.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(file => insideRoot(realRoot, file))
      .filter((rel): rel is string => Boolean(rel && !rel.startsWith(".pbot/") && !rel.startsWith(".git/") && matchesPrefix(rel, prefix)))
      .sort()
      .slice(0, 200);
    const matches: WorkspaceDocMatch[] = [];
    for (const relPath of relPaths) {
      const content = readBoundedTextFile(join(realRoot, relPath));
      if (content === undefined) continue;
      const lines = content.split(/\r?\n/);
      matches.push({
        kind: "doc",
        path: relPath,
        title: extractTitle(content, relPath),
        line: 1,
        snippet: lines.slice(0, 5).join("\n").trim().slice(0, 300),
        engine: "rg",
      });
    }
    return { matches, engine: "rg" };
  }
  return { matches: searchDocsWithNode(realRoot, "", false, prefix), engine: "node" };
}

async function searchWorkspaceDocs(
  realRoot: string,
  query: string,
  mode: WorkspaceSearchMode,
  fetchLimit: number,
  prefix: string | undefined,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ matches: WorkspaceDocMatch[]; engine: WorkspaceSearchEngine }> {
  signal?.throwIfAborted();
  const trimmed = query.trim();
  if (!trimmed) {
    return listDocsFiles(realRoot, prefix, signal);
  }

  const searchConfig = readWorkspaceSearchConfigSync(realRoot);
  const exact = mode === "exact";
  const allowQmd = !exact && searchConfig.engine !== "rg";

  if (allowQmd) {
    const allCols = discoverWorkspaceQmdCollections(realRoot, searchConfig.qmdIndex);
    const cols = overlappingCollections(allCols, prefix);
    if (cols.length > 0) {
      if (mode === "bm25") {
        const bm25 = await runQmd(realRoot, "search", trimmed, cols, fetchLimit, searchConfig.qmdIndex, prefix, signal);
        if (bm25.ok) return { matches: bm25.matches, engine: "qmd-search" };
        warnings.push(`qmd search 不可用，已降级为本地搜索：${bm25.reason}`);
      } else {
        // Default ("auto" and "hybrid"): structured `qmd query` (lex + vec, --no-rerank), falling back to `qmd search`.
        const hybrid = await runQmd(realRoot, "query", trimmed, cols, fetchLimit, searchConfig.qmdIndex, prefix, signal);
        if (hybrid.ok) {
          if (hybrid.matches.length > 0 || mode === "hybrid") {
            return { matches: hybrid.matches, engine: "qmd-query" };
          }
          // In auto mode, 0 qmd hits fall through to rg (or node if rg is unavailable) so files outside qmd collections are still found.
          const rgFallback = await searchDocsWithRg(realRoot, trimmed, false, prefix, signal);
          if (rgFallback.ok) {
            if (rgFallback.matches.length > 0) return { matches: rgFallback.matches, engine: "rg" };
            return { matches: [], engine: "qmd-query" };
          }
          const nodeFallback = searchDocsWithNode(realRoot, trimmed, false, prefix);
          if (nodeFallback.length > 0) return { matches: nodeFallback, engine: "node" };
          return { matches: [], engine: "qmd-query" };
        }
        const bm25 = await runQmd(realRoot, "search", trimmed, cols, fetchLimit, searchConfig.qmdIndex, prefix, signal);
        if (bm25.ok) {
          warnings.push(`qmd query 不可用，已降级为 qmd search：${hybrid.reason}`);
          return { matches: bm25.matches, engine: "qmd-search" };
        }
        warnings.push(`qmd 不可用，已降级为本地搜索：${hybrid.reason}`);
      }
    } else if (mode === "hybrid" || mode === "bm25") {
      warnings.push("当前工作区未配置 qmd 集合，已降级为本地搜索。");
    }
  }

  signal?.throwIfAborted();
  const rg = await searchDocsWithRg(realRoot, trimmed, exact, prefix, signal);
  if (rg.ok) return { matches: rg.matches, engine: "rg" };
  return { matches: searchDocsWithNode(realRoot, trimmed, exact, prefix), engine: "node" };
}

/** Deterministic 2:1 interleave of docs and message hits so page 1 surfaces both workspace knowledge and recent conversations. */
function interleaveMatches(docs: readonly WorkspaceDocMatch[], messages: readonly WorkspaceMessageMatch[]): WorkspaceSearchMatch[] {
  if (!docs.length) return [...messages];
  if (!messages.length) return [...docs];
  const combined: WorkspaceSearchMatch[] = [];
  let di = 0, mi = 0;
  while (di < docs.length || mi < messages.length) {
    for (let k = 0; k < 2 && di < docs.length; k++) combined.push(docs[di++]!);
    if (mi < messages.length) combined.push(messages[mi++]!);
  }
  return combined;
}

export interface SearchWorkspaceOptions {
  /** Whether `.pbot/messages/` is enabled for this workspace (matches `features.messages`). */
  includeMessages?: boolean;
  /** Optional cancellation signal forwarded to external search subprocesses (`qmd`, `rg`). */
  signal?: AbortSignal;
}

/**
 * Unified workspace search across workspace documents (auto-adapting qmd query -> qmd search -> rg -> node)
 * and archived conversation message YAML files under `.pbot/messages/` (rg -> node).
 */
export async function searchWorkspace(
  root: string,
  query: WorkspaceSearchQuery = {},
  options: SearchWorkspaceOptions = {},
): Promise<WorkspaceSearchResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const includeMessages = options.includeMessages !== false;
  const mode: WorkspaceSearchMode = query.mode ?? "auto";
  requireThat((searchModes as readonly string[]).includes(mode), `无效的搜索模式：${mode}`);
  const offset = query.offset ?? 0;
  const limit = query.limit ?? searchPageLimits.default;
  requireThat(Number.isInteger(offset) && offset >= 0, "offset 必须是非负整数。");
  requireThat(Number.isInteger(limit) && limit >= 1 && limit <= searchPageLimits.max, `limit 必须是 1–${searchPageLimits.max} 的整数。`);

  const prefix = normalizePrefix(query.pathPrefix);
  const hasMessageFilter = Boolean(query.host || query.sessionId || query.from || query.to);
  const scope: WorkspaceSearchScope = query.scope ?? (
    prefix && !hasMessageFilter ? "docs" : hasMessageFilter && !prefix ? "messages" : "all"
  );
  requireThat((searchScopes as readonly string[]).includes(scope), `无效的搜索范围：${scope}`);

  const realRoot = realpathSync(root);
  const warnings: string[] = [];
  const engines: WorkspaceSearchResult["engines"] = {};
  const trimmedQuery = (query.query ?? "").trim();

  const wantDocs = scope === "docs" || (scope === "all" && (Boolean(trimmedQuery) || Boolean(prefix) || !includeMessages));
  const wantMessages = (scope === "messages" || scope === "all") && includeMessages;

  if (scope === "messages" && !includeMessages) {
    warnings.push("当前工作区已停用消息归档功能（features.messages: false）。");
  }

  let docMatches: WorkspaceDocMatch[] = [];
  let messageMatches: WorkspaceMessageMatch[] = [];

  if (wantDocs) {
    const fetchLimit = Math.min(500, Math.max(20, offset + limit * 2));
    const docs = await searchWorkspaceDocs(realRoot, trimmedQuery, mode, fetchLimit, prefix, warnings, signal);
    docMatches = docs.matches;
    engines.docs = docs.engine;
  }

  signal?.throwIfAborted();
  if (wantMessages) {
    const messages = searchWorkspaceMessageArchives(realRoot, {
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      mode,
      ...(query.host ? { host: query.host } : {}),
      ...(query.sessionId ? { sessionId: query.sessionId } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
    });
    messageMatches = messages.matches;
    engines.messages = messages.engine;
    warnings.push(...messages.warnings);
  }

  const combined = scope === "docs"
    ? docMatches
    : scope === "messages"
      ? messageMatches
      : interleaveMatches(docMatches, messageMatches);

  const paged = combined.slice(offset, offset + limit);
  const nextOffset = offset + limit < combined.length ? offset + limit : null;

  return {
    matches: paged,
    total: combined.length,
    nextOffset,
    engines,
    warnings: [...new Set(warnings)],
  };
}
