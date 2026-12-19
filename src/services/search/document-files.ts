import { isUtf8 } from "node:buffer";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, join } from "node:path";
import { readWorkspaceSearchConfigSync } from "../workspace/workspace-config.js";
import { runCommandAsync } from "./subprocess.js";

const excludedDirs = new Set(["node_modules", "venv", "__pycache__", "dist", "build", "lib", "coverage"]);
const maxFileBytes = 1024 * 1024;

export function documentScope(root: string, prefix?: string, extensions = readWorkspaceSearchConfigSync(root).extensions) {
  const types = new Set(extensions);
  function accepts(path: string): boolean {
    if (prefix && path !== prefix && !path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/")) return false;
    if (!types.has(extname(path).slice(1).toLowerCase()) || /[\\\0]/.test(path)) return false;
    const parts = path.split("/");
    if (parts.some((part, i) => !part || part.startsWith(".") || (i < parts.length - 1 && excludedDirs.has(part)))) return false;
    // Apply the same boundary to cached paths and direct file prefixes as to discovery.
    const full = join(root, path);
    try { return realpathSync(full) === full; } catch { return false; }
  }
  return { types, accepts };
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
  const { types, accepts } = documentScope(root, prefix);
  if (!types.size) return { paths: [], engine: "node" };
  if (terms.every(term => !/[\0\r\n]/.test(term))) {
    const args = ["--no-config", "--no-ignore", "--no-follow", "--null", "--max-filesize", String(maxFileBytes)];
    for (const ext of types) args.push("--iglob", "*." + ext);
    for (const dir of excludedDirs) args.push("--glob", "!" + dir + "/");
    args.push("--glob", "!.*");
    if (terms.length) {
      args.push("--ignore-case", "--fixed-strings", "--files-with-matches");
      for (const term of terms) args.push("--regexp=" + term);
    } else args.push("--files");
    const result = await runCommandAsync("rg", [...args, "--", "."], {
      cwd: root, timeoutMs: 10_000, maxBuffer: 8 * 1024 * 1024, ...(signal ? { signal } : {}),
    });
    if (!result.error && (result.status === 0 || result.status === 1)) {
      const paths = result.stdout.split("\0").map(path => path.replace(/^\.\//, "")).filter(accepts);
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
        if (!excludedDirs.has(entry.name)) visit(path);
      } else if (entry.isFile() && accepts(path)) paths.push(path);
    }
  }
  visit("");
  return { paths: paths.sort(), engine: "node" };
}
