import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type {
  DocSearchHit,
  SearchEngineName,
  SearchSourceAdapter,
  SearchSourceContext,
  SearchSourceOutput,
  VectorDocCandidate,
  WorkspaceSearchDocsGroup,
} from "../../model/search.js";
import { analyzeLexicalQuery, scoreTextMatch, type LexicalQuery } from "./lexical.js";
import { runCommandAsync } from "./subprocess.js";

const rgTimeoutMs = 10_000;
const maxBufferBytes = 8 * 1024 * 1024;
const maxNodeScanFileBytes = 1024 * 1024;
const maxNodeScanFiles = 2000;
const rrfK = 60;
const rgUnsafeChars = /[\u0000-\u001f\u007f-\u00a0\u2028\u2029\ufeff]/;
const ignoredNodeDirs = new Set([".git", ".pbot", ".agents", "node_modules", ".venv", "venv", "__pycache__", "dist", "lib", "build", ".cache"]);
const ignoredNodeExts = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar", ".tgz", ".wasm", ".sqlite", ".db", ".lock", ".csv", ".svg"]);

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

export function extractDocTitle(content: string, relPath: string): string {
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

function buildContextSnippet(lines: readonly string[], lineNumber: number, before = 1, after = 4): string {
  const start = Math.max(0, lineNumber - 1 - before);
  const end = Math.min(lines.length, lineNumber - 1 + after);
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

export function readBoundedDocFile(absPath: string): string | undefined {
  const info = lstatSync(absPath, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > maxNodeScanFileBytes) return undefined;
  let content: string;
  try { content = readFileSync(absPath, "utf8"); }
  catch { return undefined; }
  if (content.includes("\0")) return undefined;
  return content;
}

function hasIgnoredExt(relPath: string): boolean {
  const name = basename(relPath);
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  return ignoredNodeExts.has(ext);
}

function scoreDocFile(
  realRoot: string,
  relPath: string,
  lexical: LexicalQuery,
): ScoredDocHit | undefined {
  const absPath = join(realRoot, relPath);
  const content = readBoundedDocFile(absPath);
  if (content === undefined) return undefined;
  const match = scoreTextMatch(content.toLowerCase(), lexical);
  if (!match.matched) return undefined;
  const lines = content.split(/\r?\n/);
  const hitLine = findBestHitLine(lines, match.matchedTokens);
  const times = fileTimestamps(absPath);
  return {
    path: relPath,
    title: extractDocTitle(content, relPath),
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
    if (!matchesPrefix(relPath, prefix) || hasIgnoredExt(relPath)) continue;
    const scored = scoreDocFile(realRoot, relPath, lexical);
    if (scored) matches.push(scored);
  }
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
    const rel = relative(realRoot, full).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      if (ignoredNodeDirs.has(entry.name)) continue;
      listDocsFilesNode(realRoot, full, out);
    } else if (entry.isFile()) {
      if (hasIgnoredExt(rel)) continue;
      out.push(rel);
    }
  }
}

/** Enumerate workspace document relative paths via `rg --files` (respecting `.gitignore`) with Node fallback. */
export async function listWorkspaceDocRelPaths(
  realRoot: string,
  prefix?: string,
  signal?: AbortSignal,
): Promise<{ paths: string[]; engine: "rg" | "node" }> {
  signal?.throwIfAborted();
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return { paths: [], engine: "node" };

  const result = await runCommandAsync("rg", ["--files", "--glob", "!.pbot/**", "--glob", "!.git/**", "--", target.dir], {
    cwd: realRoot,
    timeoutMs: rgTimeoutMs,
    maxBuffer: maxBufferBytes,
    ...(signal ? { signal } : {}),
  });
  if (!result.error && (result.status === 0 || result.status === 1)) {
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const raw of result.stdout.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const rel = insideRoot(realRoot, trimmed);
      if (!rel || rel.startsWith(".pbot/") || rel.startsWith(".git/")) continue;
      if (!matchesPrefix(rel, prefix) || hasIgnoredExt(rel) || seen.has(rel)) continue;
      seen.add(rel);
      paths.push(rel);
    }
    return { paths, engine: "rg" };
  }

  const files: string[] = [];
  const stat = lstatSync(target.dir, { throwIfNoEntry: false });
  if (stat?.isFile() && !stat.isSymbolicLink()) {
    const rel = insideRoot(realRoot, target.dir);
    if (rel && !hasIgnoredExt(rel)) files.push(rel);
  } else if (stat?.isDirectory() && !stat.isSymbolicLink()) {
    listDocsFilesNode(realRoot, target.dir, files);
  }
  files.sort();
  return {
    paths: files.filter(rel => matchesPrefix(rel, prefix)),
    engine: "node",
  };
}

function searchDocsWithNode(
  realRoot: string,
  lexical: LexicalQuery,
  prefix?: string,
  signal?: AbortSignal,
): ScoredDocHit[] {
  signal?.throwIfAborted();
  const target = resolveSearchDir(realRoot, prefix);
  if (!target) return [];
  const files: string[] = [];
  const stat = lstatSync(target.dir, { throwIfNoEntry: false });
  if (stat?.isFile() && !stat.isSymbolicLink()) {
    const rel = insideRoot(realRoot, target.dir);
    if (rel && !hasIgnoredExt(rel)) files.push(rel);
  } else if (stat?.isDirectory() && !stat.isSymbolicLink()) {
    listDocsFilesNode(realRoot, target.dir, files);
  }
  files.sort();
  const matches: ScoredDocHit[] = [];
  for (const relPath of files) {
    signal?.throwIfAborted();
    if (!matchesPrefix(relPath, prefix)) continue;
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
  const { paths, engine } = await listWorkspaceDocRelPaths(realRoot, prefix, signal);
  const statRanked: { relPath: string; mtimeMs: number }[] = [];
  for (const relPath of paths) {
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
    const content = readBoundedDocFile(absPath);
    if (content === undefined) continue;
    const lines = content.split(/\r?\n/);
    matches.push({
      path: relPath,
      title: extractDocTitle(content, relPath),
      line: 1,
      snippet: lines.slice(0, 5).join("\n").trim().slice(0, 300),
      ...fileTimestamps(absPath),
    });
  }
  return { matches, engine };
}

function buildVectorDocHit(realRoot: string, candidate: VectorDocCandidate): DocSearchHit | undefined {
  const safeRel = insideRoot(realRoot, candidate.path);
  if (!safeRel || safeRel.startsWith(".pbot/") || safeRel.startsWith(".git/")) return undefined;
  const absPath = join(realRoot, safeRel);
  const content = readBoundedDocFile(absPath);
  if (content === undefined) return undefined;
  const lines = content.split(/\r?\n/);
  const line = Math.max(1, Math.min(lines.length, candidate.line));
  return {
    path: safeRel,
    title: extractDocTitle(content, safeRel),
    line,
    snippet: buildContextSnippet(lines, line, 0, 7),
    ...fileTimestamps(absPath),
  };
}

/** Fuse lexical and vector document candidates using Reciprocal Rank Fusion (RRF). */
function fuseLexicalAndVectorDocs(
  realRoot: string,
  lexicalMatches: readonly ScoredDocHit[],
  vectorCandidates: readonly VectorDocCandidate[],
  prefix?: string,
): { matches: DocSearchHit[]; usedVector: boolean } {
  const filteredVector = vectorCandidates.filter(c =>
    !c.path.startsWith(".pbot/") && !c.path.startsWith(".git/") && matchesPrefix(c.path, prefix),
  );
  if (!filteredVector.length) {
    return { matches: sortScoredDocs([...lexicalMatches], false), usedVector: false };
  }

  const sortedLex = [...lexicalMatches]
    .sort((a, b) => b.rankScore - a.rankScore || b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  const sortedVec = [...filteredVector]
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  const fused = new Map<string, { hit: DocSearchHit; rrf: number }>();

  for (let i = 0; i < sortedLex.length; i++) {
    const { rankScore: _rank, ...hit } = sortedLex[i]!;
    fused.set(hit.path, { hit, rrf: 1.1 / (rrfK + i + 1) });
  }

  let validVectorCount = 0;
  for (let i = 0; i < sortedVec.length; i++) {
    const candidate = sortedVec[i]!;
    const existing = fused.get(candidate.path);
    const vecContrib = 1.0 / (rrfK + i + 1);
    if (existing) {
      validVectorCount++;
      existing.rrf += vecContrib;
      continue;
    }
    const built = buildVectorDocHit(realRoot, candidate);
    if (!built) continue;
    validVectorCount++;
    fused.set(candidate.path, { hit: built, rrf: vecContrib });
  }

  if (validVectorCount === 0) {
    return { matches: sortScoredDocs([...lexicalMatches], false), usedVector: false };
  }

  const ranked = [...fused.values()]
    .map(({ hit, rrf }) => ({
      hit: { ...hit, score: Number((rrf * 30).toFixed(4)) },
      rrf,
    }))
    .sort((a, b) => b.rrf - a.rrf || b.hit.updatedAt.localeCompare(a.hit.updatedAt) || a.hit.path.localeCompare(b.hit.path));

  return { matches: ranked.map(entry => entry.hit), usedVector: true };
}

async function searchDocsRaw(
  realRoot: string,
  query: string,
  exact: boolean,
  fetchLimit: number,
  prefix: string | undefined,
  vectorCandidates: readonly VectorDocCandidate[] | undefined,
  signal?: AbortSignal,
): Promise<{ matches: DocSearchHit[]; engine: SearchEngineName }> {
  signal?.throwIfAborted();
  const trimmed = query.trim();
  if (!trimmed) {
    return listDocsFiles(realRoot, fetchLimit, prefix, signal);
  }

  const lexical = analyzeLexicalQuery(trimmed, exact);
  const rg = await searchDocsWithRg(realRoot, lexical, prefix, signal);
  const lexicalEngine: "rg" | "node" = rg.ok ? "rg" : "node";
  const lexicalMatches = rg.ok ? rg.matches : searchDocsWithNode(realRoot, lexical, prefix, signal);

  if (!exact && vectorCandidates && vectorCandidates.length > 0) {
    const fused = fuseLexicalAndVectorDocs(realRoot, lexicalMatches, vectorCandidates, prefix);
    if (fused.usedVector) {
      return {
        matches: fused.matches,
        engine: lexicalMatches.length > 0 ? "hybrid" : "vector",
      };
    }
  }

  return {
    matches: sortScoredDocs(lexicalMatches, exact),
    engine: lexicalEngine,
  };
}

export const docsSearchSource: SearchSourceAdapter<"docs", WorkspaceSearchDocsGroup> = {
  key: "docs",
  async search(context: SearchSourceContext): Promise<SearchSourceOutput<WorkspaceSearchDocsGroup>> {
    const fetchLimit = Math.min(500, Math.max(24, context.limit * 3));
    const { matches, engine } = await searchDocsRaw(
      context.realRoot,
      context.query,
      context.exact,
      fetchLimit,
      context.pathPrefix,
      context.semantic?.docs,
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
      warnings: [],
    };
  },
};
