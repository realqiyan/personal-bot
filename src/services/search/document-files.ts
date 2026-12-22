import { isUtf8 } from "node:buffer";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, join } from "node:path";
import { rgFileArgs, rgFilePaths } from "../../common/ripgrep.js";
import type { ResolvedWorkspaceSearchConfig } from "../../model/workspace-config.js";
import { readWorkspaceSearchConfigSync } from "../workspace/workspace-config.js";
import { runCommandAsync } from "./subprocess.js";

const excludedDirs = new Set(["node_modules", "venv", "__pycache__", "dist", "build", "lib", "coverage"]);
const maxFileBytes = 1024 * 1024;
const rgGlobMeta = /[*?[\]{}!]/;

type DocumentScopeConfig = Pick<ResolvedWorkspaceSearchConfig, "extensions" | "include" | "exclude">;

function matchesPathPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/");
}

export function documentScope(root: string, prefix?: string, config: DocumentScopeConfig = readWorkspaceSearchConfigSync(root)) {
  const types = new Set(config.extensions);
  const include = config.include;
  const exclude = config.exclude;
  const isExcluded = (path: string) => exclude.some(entry => matchesPathPrefix(path, entry));
  const isIncluded = (path: string) => include === undefined || include.some(entry => matchesPathPrefix(path, entry));
  const canDescend = (dir: string) =>
    !isExcluded(dir) &&
    (include === undefined || include.some(entry => matchesPathPrefix(dir, entry) || entry.startsWith(dir + "/")));

  function accepts(path: string): boolean {
    if (prefix && !matchesPathPrefix(path, prefix)) return false;
    if (!isIncluded(path) || isExcluded(path)) return false;
    if (!types.has(extname(path).slice(1).toLowerCase()) || /[\\\0]/.test(path)) return false;
    const parts = path.split("/");
    if (parts.some((part, i) => !part || part.startsWith(".") || (i < parts.length - 1 && excludedDirs.has(part)))) return false;
    // Apply the same boundary to cached paths and direct file prefixes as to discovery.
    const full = join(root, path);
    try { return realpathSync(full) === full; } catch { return false; }
  }
  return { types, include, exclude, isExcluded, canDescend, accepts };
}

export function readBoundedDocFile(absPath: string, options: { indexing?: boolean } = {}): string | undefined {
  try {
    const info = lstatSync(absPath);
    if (!info.isFile() || info.size > maxFileBytes) return undefined;
    const bytes = readFileSync(absPath);
    if (bytes.includes(0) || !isUtf8(bytes)) return undefined;
    return bytes.toString("utf8");
  } catch (error) {
    if (options.indexing && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Both engines start at the bound root. A user-supplied prefix only narrows the result. */
export async function listWorkspaceDocRelPaths(
  root: string, prefix?: string, signal?: AbortSignal,
  { terms = [], indexing = false }: { terms?: readonly string[]; indexing?: boolean } = {},
): Promise<{ paths: string[]; engine: "rg" | "node" }> {
  signal?.throwIfAborted();
  const { types, include, exclude, isExcluded, canDescend, accepts } = documentScope(root, prefix);
  if (!types.size || include?.length === 0) return { paths: [], engine: "node" };
  if (terms.every(term => !/[\0\r\n]/.test(term))) {
    const targets = include === undefined
      ? ["."]
      : include
        .filter(entry => {
          if (isExcluded(entry)) return false;
          const full = join(root, entry);
          try {
            const info = lstatSync(full, { throwIfNoEntry: false });
            return !!info && !info.isSymbolicLink() && realpathSync(full) === full;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (indexing && code !== "ENOENT" && code !== "ENOTDIR") throw error;
            return false;
          }
        })
        .map(entry => "./" + entry);
    if (!targets.length) return { paths: [], engine: "node" };
    const args = [...rgFileArgs(terms), "--max-filesize", String(maxFileBytes)];
    for (const ext of types) args.push("--iglob", "*." + ext);
    for (const dir of excludedDirs) args.push("--glob", "!" + dir + "/");
    for (const entry of exclude) {
      if (!rgGlobMeta.test(entry)) args.push("--glob", "!/" + entry, "--glob", "!/" + entry + "/**");
    }
    args.push("--glob", "!.*");
    const result = await runCommandAsync("rg", [...args, "--", ...targets], {
      cwd: root, timeoutMs: 10_000, maxBuffer: 8 * 1024 * 1024, ...(signal ? { signal } : {}),
    });
    if (!result.error && (result.status === 0 || result.status === 1)) {
      const paths = [...new Set(rgFilePaths(result.stdout).map(path => path.replace(/^\.\//, "")).filter(accepts))];
      return { paths: paths.sort(), engine: "rg" };
    }
  }

  const paths: string[] = [];
  function visit(dir: string) {
    signal?.throwIfAborted();
    let entries;
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }); }
    catch (error) {
      if (indexing && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = dir ? dir + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (!excludedDirs.has(entry.name) && canDescend(path)) visit(path);
      } else if (entry.isFile() && accepts(path)) paths.push(path);
    }
  }
  visit("");
  return { paths: paths.sort(), engine: "node" };
}
