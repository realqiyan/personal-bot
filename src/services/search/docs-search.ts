import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { parseYaml } from "../../common/yaml.js";
import type {
  DocSearchHit,
  SearchEngineName,
  SearchSourceAdapter,
  SearchSourceContext,
  SearchSourceOutput,
  WorkspaceSearchDocsGroup,
} from "../../model/search.js";
import { readWorkspaceSearchConfigSync } from "../workspace/workspace-config.js";
import { analyzeLexicalQuery, scoreTextMatch, type LexicalQuery } from "./lexical.js";
import { runCommandAsync } from "./subprocess.js";

const qmdTimeoutMs = 15_000;
const rgTimeoutMs = 10_000;
const maxBufferBytes = 8 * 1024 * 1024;
const maxNodeScanFileBytes = 1024 * 1024;
const maxNodeScanFiles = 2000;
const qmdIndexPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const rgUnsafeChars = /[\u0000-\u001f\u007f-\u00a0\u2028\u2029\ufeff]/;
const ignoredNodeDirs = new Set([".git", ".pbot", ".agents", "node_modules", ".venv", "venv", "__pycache__", "dist", "lib", "build", ".cache"]);
const ignoredNodeExts = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar", ".tgz", ".wasm", ".sqlite", ".db", ".lock", ".csv", ".svg"]);

export interface QmdCollectionInfo {
  name: string;
  absolutePath: string;
  relativePath: string;
}

interface ScoredDocHit extends DocSearchHit {
  rankScore: number;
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

function fileTimestamps(absPath: string): { createdAt?: string; updatedAt: string } {
  const stat = lstatSync(absPath, { throwIfNoEntry: false });
  if (!stat) return { updatedAt: new Date(0).toISOString() };
  const updatedAt = stat.mtime.toISOString();
  const createdAt = Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
    ? stat.birthtime.toISOString()
    : undefined;
  return { ...(createdAt ? { createdAt } : {}), updatedAt };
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

function prefixCoveredByCollections(collections: readonly QmdCollectionInfo[], prefix?: string): boolean {
  if (collections.some(col => col.relativePath === "")) return true;
  if (!prefix) return false;
  const bare = prefix.replace(/\/+$/, "");
  return collections.some(col => col.relativePath === bare || bare.startsWith(col.relativePath + "/"));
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
  collections: readonly QmdCollectionInfo[],
  prefix?: string,
): DocSearchHit[] | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); }
  catch { return undefined; }
  if (!Array.isArray(parsed)) return undefined;

  const matches: DocSearchHit[] = [];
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
    const times = fileTimestamps(join(realRoot, relPath));
    matches.push({
      path: relPath,
      title,
      ...(line !== undefined ? { line } : {}),
      snippet,
      ...times,
      ...(score !== undefined ? { score } : {}),
      ...(col ? { collection: col.name } : {}),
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
): Promise<{ ok: true; matches: DocSearchHit[] } | { ok: false; reason: string }> {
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
  const parsed = parseQmdJsonOutput(result.stdout, realRoot, collections, prefix);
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

function findBestHitLine(lines: readonly string[], matchedTokens: readonly string[]): number {
  if (!matchedTokens.length) return 1;
  let bestLine = 1;
  let bestCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase();
    let count = 0;
    for (const token of matchedTokens) {
      if (lower.includes(token)) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      bestLine = i + 1;
      if (count === matchedTokens.length) break;
    }
  }
  return bestLine;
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

function isExcludedPath(relPath: string, excludedPrefixes: readonly string[]): boolean {
  for (const prefix of excludedPrefixes) {
    if (relPath === prefix || relPath.startsWith(prefix + "/")) return true;
  }
  return false;
}

function scoreDocFile(
  realRoot: string,
  relPath: string,
  lexical: LexicalQuery,
): ScoredDocHit | undefined {
  const absPath = join(realRoot, relPath);
  const content = readBoundedTextFile(absPath);
  if (content === undefined) return undefined;
  const match = scoreTextMatch(content.toLowerCase(), lexical);
  if (!match.matched) return undefined;
  const lines = content.split(/\r?\n/);
  const hitLine = findBestHitLine(lines, match.matchedTokens);
  const times = fileTimestamps(absPath);
  return {
    path: relPath,
    title: extractTitle(content, relPath),
    line: hitLine,
    snippet: buildContextSnippet(lines, hitLine),
    ...times,
    ...(lexical.exact ? {} : { score: match.score }),
    rankScore: match.score,
  };
}

function sortScoredDocs(matches: ScoredDocHit[], exact: boolean): DocSearchHit[] {
  if (exact) {
    matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  } else {
    matches.sort((a, b) => b.rankScore - a.rankScore || b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  }
  return matches.map(({ rankScore: _rank, ...hit }) => hit);
}

async function searchDocsWithRg(
  realRoot: string,
  lexical: LexicalQuery,
  prefix?: string,
  excludedPrefixes: readonly string[] = [],
  signal?: AbortSignal,
): Promise<{ ok: true; matches: ScoredDocHit[] } | { ok: false }> {
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return { ok: true, matches: [] };
  if (!lexical.prefilterTerms.length) return { ok: true, matches: [] };
  const allSafe = lexical.prefilterTerms.every(term => !rgUnsafeChars.test(term) && JSON.stringify(term).slice(1, -1) === term);
  if (!allSafe) return { ok: false };

  const args = [
    "--ignore-case",
    "--fixed-strings",
    "--files-with-matches",
    "--glob", "!.pbot/**",
    "--glob", "!.git/**",
  ];
  for (const excluded of excludedPrefixes) {
    if (excluded) args.push("--glob", `!${excluded}/**`);
  }
  for (const term of lexical.prefilterTerms) {
    args.push(`--regexp=${term}`);
  }
  args.push("--", target.dir);

  const result = await runCommandAsync("rg", args, {
    cwd: realRoot,
    timeoutMs: rgTimeoutMs,
    maxBuffer: maxBufferBytes,
    ...(signal ? { signal } : {}),
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) return { ok: false };
  if (result.status === 1) return { ok: true, matches: [] };

  const matches: ScoredDocHit[] = [];
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const relPath = insideRoot(realRoot, trimmed);
    if (!relPath || relPath.startsWith(".pbot/") || relPath.startsWith(".git/")) continue;
    if (!matchesPrefix(relPath, prefix) || isExcludedPath(relPath, excludedPrefixes)) continue;
    const scored = scoreDocFile(realRoot, relPath, lexical);
    if (scored) matches.push(scored);
  }
  return { ok: true, matches };
}

function listDocsFilesNode(realRoot: string, dir: string, out: string[], excludedPrefixes: readonly string[] = []) {
  if (out.length >= maxNodeScanFiles) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (out.length >= maxNodeScanFiles) return;
    if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    const rel = relative(realRoot, full).replaceAll("\\", "/");
    if (isExcludedPath(rel, excludedPrefixes)) continue;
    if (entry.isDirectory()) {
      if (ignoredNodeDirs.has(entry.name)) continue;
      listDocsFilesNode(realRoot, full, out, excludedPrefixes);
    } else if (entry.isFile()) {
      const dot = entry.name.lastIndexOf(".");
      const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : "";
      if (ignoredNodeExts.has(ext)) continue;
      out.push(rel);
    }
  }
}

function searchDocsWithNode(
  realRoot: string,
  lexical: LexicalQuery,
  prefix?: string,
  excludedPrefixes: readonly string[] = [],
  signal?: AbortSignal,
): ScoredDocHit[] {
  signal?.throwIfAborted();
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return [];
  const files: string[] = [];
  const stat = lstatSync(target.dir, { throwIfNoEntry: false });
  if (stat?.isFile()) {
    const rel = insideRoot(realRoot, target.dir);
    if (rel && !isExcludedPath(rel, excludedPrefixes)) files.push(rel);
  } else if (stat?.isDirectory()) {
    listDocsFilesNode(realRoot, target.dir, files, excludedPrefixes);
  }
  files.sort();
  const matches: ScoredDocHit[] = [];
  for (const relPath of files) {
    signal?.throwIfAborted();
    if (!matchesPrefix(relPath, prefix)) continue;
    if (!lexical.terms.length) {
      const absPath = join(realRoot, relPath);
      const content = readBoundedTextFile(absPath);
      if (content === undefined) continue;
      const lines = content.split(/\r?\n/);
      matches.push({
        path: relPath,
        title: extractTitle(content, relPath),
        line: 1,
        snippet: lines.slice(0, 5).join("\n").trim().slice(0, 300),
        ...fileTimestamps(absPath),
        rankScore: 0,
      });
      continue;
    }
    const scored = scoreDocFile(realRoot, relPath, lexical);
    if (scored) matches.push(scored);
  }
  return matches;
}

async function listDocsFiles(
  realRoot: string,
  fetchLimit: number,
  prefix?: string,
  signal?: AbortSignal,
): Promise<{ matches: DocSearchHit[]; engine: "rg" | "node" }> {
  signal?.throwIfAborted();
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return { matches: [], engine: "node" };
  const result = await runCommandAsync("rg", ["--files", "--glob", "!.pbot/**", "--glob", "!.git/**", "--", target.dir], {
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
      .filter((rel): rel is string => Boolean(rel && !rel.startsWith(".pbot/") && !rel.startsWith(".git/") && matchesPrefix(rel, prefix)));

    // Sort all candidate paths by filesystem mtime before reading file contents so workspaces with >200 files still surface recent docs.
    const statRanked: { relPath: string; mtimeMs: number }[] = [];
    for (const relPath of relPaths) {
      signal?.throwIfAborted();
      const info = lstatSync(join(realRoot, relPath), { throwIfNoEntry: false });
      if (!info || !info.isFile() || info.isSymbolicLink() || info.size > maxNodeScanFileBytes) continue;
      statRanked.push({ relPath, mtimeMs: info.mtimeMs });
    }
    statRanked.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));

    const matches: DocSearchHit[] = [];
    for (const { relPath } of statRanked) {
      if (matches.length >= fetchLimit) break;
      signal?.throwIfAborted();
      const absPath = join(realRoot, relPath);
      const content = readBoundedTextFile(absPath);
      if (content === undefined) continue;
      const lines = content.split(/\r?\n/);
      matches.push({
        path: relPath,
        title: extractTitle(content, relPath),
        line: 1,
        snippet: lines.slice(0, 5).join("\n").trim().slice(0, 300),
        ...fileTimestamps(absPath),
      });
    }
    return { matches, engine: "rg" };
  }
  const nodeListed = searchDocsWithNode(realRoot, analyzeLexicalQuery("", false), prefix, [], signal);
  nodeListed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  return { matches: nodeListed.slice(0, fetchLimit).map(({ rankScore: _rank, ...hit }) => hit), engine: "node" };
}

/**
 * Merge qmd collection hits with unindexed root/outside-collection rg hits.
 * Keeps top qmd hits intact while surfacing strong root-level matches (e.g. workspace AGENTS.md).
 */
function mergeQmdAndOutsideHits(
  qmdMatches: readonly DocSearchHit[],
  outsideMatches: readonly ScoredDocHit[],
): DocSearchHit[] {
  if (!outsideMatches.length) return [...qmdMatches];
  const seen = new Set(qmdMatches.map(item => item.path));
  const extras = outsideMatches
    .filter(item => !seen.has(item.path))
    .sort((a, b) => b.rankScore - a.rankScore || b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  if (!extras.length) return [...qmdMatches];

  const merged: { hit: DocSearchHit; effectiveScore: number; order: number }[] = [];
  let order = 0;
  for (const hit of qmdMatches) {
    merged.push({
      hit,
      effectiveScore: hit.score ?? Math.max(0.05, 1 / (order + 1)),
      order: order++,
    });
  }
  for (const extra of extras) {
    const { rankScore, ...hit } = extra;
    // Map lexical rankScore (~0.4..2.0) into (0..0.85] so exact root matches surface near top without displacing score=1.0 qmd hits.
    const mapped = Math.min(0.85, Number((rankScore / 2.2).toFixed(4)));
    merged.push({
      hit: { ...hit, score: mapped },
      effectiveScore: mapped,
      order: order++,
    });
  }
  merged.sort((a, b) => b.effectiveScore - a.effectiveScore || a.order - b.order);
  return merged.map(entry => entry.hit);
}

async function fallbackFullLocalDocs(
  realRoot: string,
  lexical: LexicalQuery,
  prefix: string | undefined,
  qmdEngine: "qmd-query" | "qmd-search",
  signal?: AbortSignal,
): Promise<{ matches: DocSearchHit[]; engine: SearchEngineName }> {
  const rgFallback = await searchDocsWithRg(realRoot, lexical, prefix, [], signal);
  if (rgFallback.ok) {
    if (rgFallback.matches.length > 0) {
      return { matches: sortScoredDocs(rgFallback.matches, false), engine: "rg" };
    }
    return { matches: [], engine: qmdEngine };
  }
  const nodeFallback = searchDocsWithNode(realRoot, lexical, prefix, [], signal);
  if (nodeFallback.length > 0) {
    return { matches: sortScoredDocs(nodeFallback, false), engine: "node" };
  }
  return { matches: [], engine: qmdEngine };
}

async function searchDocsRaw(
  realRoot: string,
  query: string,
  exact: boolean,
  fetchLimit: number,
  prefix: string | undefined,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ matches: DocSearchHit[]; engine: SearchEngineName }> {
  signal?.throwIfAborted();
  const trimmed = query.trim();
  if (!trimmed) {
    return listDocsFiles(realRoot, fetchLimit, prefix, signal);
  }

  const lexical = analyzeLexicalQuery(trimmed, exact);
  const searchConfig = readWorkspaceSearchConfigSync(realRoot);
  const allowQmd = !exact && searchConfig.engine !== "rg";

  if (allowQmd) {
    const allCols = discoverWorkspaceQmdCollections(realRoot, searchConfig.qmdIndex);
    const cols = overlappingCollections(allCols, prefix);
    if (cols.length > 0) {
      const needOutsideSupplemental = !prefixCoveredByCollections(allCols, prefix);
      const excludedPrefixes = needOutsideSupplemental
        ? allCols.map(c => c.relativePath).filter(Boolean)
        : [];

      const outsidePromise = needOutsideSupplemental
        ? searchDocsWithRg(realRoot, lexical, prefix, excludedPrefixes, signal).then(res =>
          res.ok ? res.matches : searchDocsWithNode(realRoot, lexical, prefix, excludedPrefixes, signal),
        )
        : Promise.resolve<ScoredDocHit[]>([]);

      const [hybrid, outsideHits] = await Promise.all([
        runQmd(realRoot, "query", trimmed, cols, fetchLimit, searchConfig.qmdIndex, prefix, signal),
        outsidePromise,
      ]);

      if (hybrid.ok) {
        if (hybrid.matches.length > 0) {
          return {
            matches: mergeQmdAndOutsideHits(hybrid.matches, outsideHits),
            engine: "qmd-query",
          };
        }
        return fallbackFullLocalDocs(realRoot, lexical, prefix, "qmd-query", signal);
      }

      const bm25 = await runQmd(realRoot, "search", trimmed, cols, fetchLimit, searchConfig.qmdIndex, prefix, signal);
      if (bm25.ok) {
        warnings.push(`qmd query 不可用，已降级为 qmd search：${hybrid.reason}`);
        if (bm25.matches.length > 0) {
          return {
            matches: mergeQmdAndOutsideHits(bm25.matches, outsideHits),
            engine: "qmd-search",
          };
        }
        return fallbackFullLocalDocs(realRoot, lexical, prefix, "qmd-search", signal);
      }
      warnings.push(`qmd 不可用，已降级为本地搜索：${hybrid.reason}`);
    }
  }

  signal?.throwIfAborted();
  const rg = await searchDocsWithRg(realRoot, lexical, prefix, [], signal);
  if (rg.ok) return { matches: sortScoredDocs(rg.matches, exact), engine: "rg" };
  return { matches: sortScoredDocs(searchDocsWithNode(realRoot, lexical, prefix, [], signal), exact), engine: "node" };
}

export const docsSearchSource: SearchSourceAdapter<"docs", WorkspaceSearchDocsGroup> = {
  key: "docs",
  async search(context: SearchSourceContext): Promise<SearchSourceOutput<WorkspaceSearchDocsGroup>> {
    const warnings: string[] = [];
    const fetchLimit = Math.min(500, Math.max(24, context.limit * 3));
    const { matches, engine } = await searchDocsRaw(
      context.realRoot,
      context.query,
      context.exact,
      fetchLimit,
      context.pathPrefix,
      warnings,
      context.signal,
    );
    const items = matches.slice(0, context.limit);
    return {
      group: {
        total: matches.length,
        truncated: matches.length > items.length,
        items,
      },
      engine,
      warnings,
    };
  },
};
