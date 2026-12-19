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
import { excerpt, sourceOffset } from "./excerpt.js";
import { analyzeLexicalQuery, documentSnippetChars, lexicalRankWeight, scoreTextMatch, type LexicalQuery } from "./lexical.js";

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

function lineOffset(text: string, line: number) {
  let start = 0;
  for (let i = 1; i < line; i++) {
    const end = text.indexOf("\n", start);
    if (end < 0) break;
    start = end + 1;
  }
  return start;
}

/** Keep the original line and literal matches, even inside a link destination. */
function documentPreview(content: string, title: string, offset: number, width: number, exact: boolean) {
  const line = content.slice(0, offset).split("\n").length;
  const start = offset ? content.lastIndexOf("\n", offset - 1) + 1 : 0;
  const lineEnd = content.indexOf("\n", offset + width);
  const end = lineEnd < 0 ? content.length : lineEnd;
  if (exact) return { line, snippet: excerpt(content.slice(start, end), documentSnippetChars, offset - start, width).text };

  const heading = content.slice(start, end).trim() === "# " + title;
  if (heading || !width) {
    // Browse and vector hits can start on a heading or on a blank line.
    const body = content.slice(heading ? end : offset).trimStart().split("\n", 1)[0]!;
    return { line, snippet: linePreview(body) };
  }

  return { line, snippet: linePreview(content.slice(start, end), offset - start, width) };
}

function linePreview(text: string, offset = 0, width = 0) {
  // Process whole links so a hit inside the label still loses the URL.
  // Keep the original text if the hit spans markup or the destination.
  let anchor = offset;
  const clean = text.replace(/\[([^\[\]\n]+)\]\([^)\n]+\)/gu, (link: string, label: string, start: number) => {
    if (start + link.length <= offset) anchor -= link.length - label.length;
    else if (start < offset + width) {
      if (start >= offset || offset + width > start + 1 + label.length) return link;
      anchor--;
    }
    return label;
  });
  const before = clean.slice(0, anchor).replace(/\s+/gu, " ");
  const match = clean.slice(anchor, anchor + width);
  const after = clean.slice(anchor + width).replace(/\s+/gu, " ");
  return excerpt(before + match + after, documentSnippetChars, before.length, width).text.trim();
}

function scoreDocFile(
  realRoot: string,
  relPath: string,
  lexical: LexicalQuery,
  vectorLine: number | undefined,
): ScoredDocHit | undefined {
  const absPath = join(realRoot, relPath);
  const content = readBoundedDocFile(absPath);
  if (content === undefined) return undefined;
  const lower = content.toLowerCase();
  const match = scoreTextMatch(lower, lexical, vectorLine ? lineOffset(lower, vectorLine) : 0);
  if (!match.matched || !match.span) return undefined;
  const title = extractDocTitle(content, relPath);
  const titleMatch = scoreTextMatch(title.toLowerCase(), lexical);
  const rankScore = match.score + 0.25 * titleMatch.score;
  const offset = sourceOffset(content, lower, match.span.offset);
  const end = sourceOffset(content, lower, match.span.offset + match.span.width);
  const times = fileTimestamps(absPath);
  return {
    path: relPath,
    title,
    ...documentPreview(content, title, offset, end - offset, lexical.exact),
    ...times,
    ...(lexical.exact ? {} : { score: rankScore }),
    rankScore,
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
    const title = extractDocTitle(content, relPath);
    matches.push({
      path: relPath,
      title,
      ...documentPreview(content, title, 0, 0, false),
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
  const title = extractDocTitle(content, safeRel);
  const offset = lineOffset(content, candidate.line);
  return {
    path: safeRel,
    title,
    ...documentPreview(content, title, offset, 0, false),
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

  let rank = 1;
  for (let i = 0; i < sortedLex.length; i++) {
    const { rankScore, ...hit } = sortedLex[i]!;
    if (rankScore !== sortedLex[i - 1]?.rankScore) rank = i + 1;
    fused.set(hit.path, { hit, rrf: lexicalRankWeight(rankScore) / (rrfK + rank) });
  }

  let validVectorCount = 0;
  for (let i = 0; i < sortedVec.length; i++) {
    const candidate = sortedVec[i]!;
    const existing = fused.get(candidate.path);
    if (candidate.score !== sortedVec[i - 1]?.score) rank = i + 1;
    const vecContrib = 1 / (rrfK + rank);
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
  const vectorLines = new Map(vectorCandidates?.map(hit => [hit.path, hit.line]));
  const lexicalMatches: ScoredDocHit[] = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    const scored = scoreDocFile(realRoot, path, lexical, vectorLines.get(path));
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
