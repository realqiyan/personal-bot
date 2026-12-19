import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { documentScope, listWorkspaceDocRelPaths, readBoundedDocFile } from "./document-files.js";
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

const rrfK = 60;

interface ScoredDocHit extends DocSearchHit {
  rankScore: number;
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

/** Titles are display metadata. Only the source file contains the full heading. */
export function documentTitlePreview(title: string): string {
  return title.length <= 160 ? title : title.slice(0, 159).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function extractDocTitle(content: string, relPath: string): string {
  return documentTitlePreview(readDocTitle(content, relPath));
}

function readDocTitle(content: string, relPath: string): string {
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

/** Use the actual match offset even when a phrase crosses a line boundary. */
function matchLocation(content: string, lower: string, query: LexicalQuery, tokens: readonly string[]) {
  let offset = lower.indexOf(query.lower);
  let length = query.lower.length;
  if (offset < 0) {
    let bestCount = 0, lineStart = 0;
    for (const line of lower.split("\n")) {
      let first = Infinity, count = 0, width = 0;
      for (const token of tokens) {
        const index = line.indexOf(token);
        if (index < 0) continue;
        count++;
        if (index < first) { first = index; width = token.length; }
      }
      if (count > bestCount) {
        offset = lineStart + first;
        length = width;
        bestCount = count;
        if (count === tokens.length) break;
      }
      lineStart += line.length + 1;
    }
  }
  // A lowercase mapping can expand a Unicode character. Map back to source
  // offsets only when the lengths differ.
  if (content.length !== lower.length) {
    let source = 0, folded = 0;
    for (const character of content) {
      folded += character.toLowerCase().length;
      if (folded > offset) break;
      source += character.length;
    }
    offset = source;
  }
  const line = content.slice(0, offset).split("\n").length;
  const before = Math.min(100, Math.max(0, 500 - length));
  const start = Math.max(0, offset - before);
  return { line, snippet: content.slice(start, start + 500).trim() };
}

function scoreDocFile(
  realRoot: string,
  relPath: string,
  lexical: LexicalQuery,
): ScoredDocHit | undefined {
  const absPath = join(realRoot, relPath);
  const content = readBoundedDocFile(absPath);
  if (content === undefined) return undefined;
  const lower = content.toLowerCase();
  const match = scoreTextMatch(lower, lexical);
  if (!match.matched) return undefined;
  const times = fileTimestamps(absPath);
  return {
    path: relPath,
    title: extractDocTitle(content, relPath),
    ...matchLocation(content, lower, lexical, match.matchedTokens),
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

async function listDocsFiles(
  realRoot: string,
  limit: number,
  prefix?: string,
  signal?: AbortSignal,
): Promise<{ matches: DocSearchHit[]; total: number; engine: "rg" | "node" }> {
  const { paths, engine } = await listWorkspaceDocRelPaths(realRoot, prefix, signal);
  const statRanked: { relPath: string; mtimeMs: number }[] = [];
  for (const relPath of paths) {
    signal?.throwIfAborted();
    const info = lstatSync(join(realRoot, relPath), { throwIfNoEntry: false });
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
    statRanked.push({ relPath, mtimeMs: info.mtimeMs });
  }
  statRanked.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));

  let total = 0;
  const matches: DocSearchHit[] = [];
  for (const { relPath } of statRanked) {
    signal?.throwIfAborted();
    const absPath = join(realRoot, relPath);
    const content = readBoundedDocFile(absPath);
    if (content === undefined) continue;
    total++;
    if (total > limit) continue;
    const lines = content.split(/\r?\n/, 5);
    matches.push({
      path: relPath,
      title: extractDocTitle(content, relPath),
      line: 1,
      snippet: lines.join("\n").trim().slice(0, 300),
      ...fileTimestamps(absPath),
    });
  }
  return { matches, total, engine };
}

function buildVectorDocHit(realRoot: string, candidate: VectorDocCandidate): DocSearchHit | undefined {
  const safeRel = candidate.path;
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
  const scope = documentScope(realRoot, prefix);
  const filteredVector = vectorCandidates.filter(c => scope.accepts(c.path));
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
  limit: number,
  prefix: string | undefined,
  vectorCandidates: readonly VectorDocCandidate[] | undefined,
  signal?: AbortSignal,
): Promise<{ matches: DocSearchHit[]; total?: number; engine: SearchEngineName }> {
  signal?.throwIfAborted();
  const trimmed = query.trim();
  if (!trimmed) {
    return listDocsFiles(realRoot, limit, prefix, signal);
  }

  const lexical = analyzeLexicalQuery(trimmed, exact);
  const { paths, engine: lexicalEngine } = await listWorkspaceDocRelPaths(realRoot, prefix, signal, { terms: lexical.prefilterTerms });
  const lexicalMatches: ScoredDocHit[] = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    const scored = scoreDocFile(realRoot, path, lexical);
    if (scored) lexicalMatches.push(scored);
  }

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
    const { matches, engine, total = matches.length } = await searchDocsRaw(
      context.realRoot,
      context.query,
      context.exact,
      context.limit,
      context.pathPrefix,
      context.semantic?.docs,
      context.signal,
    );
    const items = matches.slice(0, context.limit);
    return {
      group: {
        total,
        truncated: total > items.length,
        items,
      },
      engine,
      warnings: [],
    };
  },
};
