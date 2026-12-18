import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverWorkspaceQmdCollections, sanitizeQmdLine, searchWorkspace } from "../../dist/services/search/workspace-search.js";

test("sanitizeQmdLine strips typed prefixes, flattens newlines, and balances unmatched quotes", () => {
  assert.equal(sanitizeQmdLine("lex: foo\nbar"), "foo bar");
  assert.equal(sanitizeQmdLine('vec: "exact phrase"'), '"exact phrase"');
  assert.equal(sanitizeQmdLine('unbalanced "quote here'), "unbalanced quote here");
});

test("discoverWorkspaceQmdCollections isolates collections strictly inside the bound workspace root", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-qmd-iso-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const wsA = join(base, "ws-a");
  const wsB = join(base, "ws-b");
  const xdgConfig = join(base, "xdg-config");
  await Promise.all([
    mkdir(join(wsA, "knowledge"), { recursive: true }),
    mkdir(join(wsB, "knowledge"), { recursive: true }),
    mkdir(join(xdgConfig, "qmd"), { recursive: true }),
  ]);
  await writeFile(join(xdgConfig, "qmd/index.yml"), [
    "collections:",
    "  a_docs:",
    `    path: ${join(wsA, "knowledge")}`,
    '    pattern: "**/*.md"',
    "  b_docs:",
    `    path: ${join(wsB, "knowledge")}`,
    '    pattern: "**/*.md"',
  ].join("\n") + "\n");

  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
  });

  const colsA = discoverWorkspaceQmdCollections(wsA);
  assert.deepEqual(colsA.map(c => [c.name, c.relativePath]), [["a_docs", "knowledge"]]);
  const colsB = discoverWorkspaceQmdCollections(wsB);
  assert.deepEqual(colsB.map(c => [c.name, c.relativePath]), [["b_docs", "knowledge"]]);

  // A parent-directory collection covering wsA is also discovered with relativePath "".
  await writeFile(join(xdgConfig, "qmd/parent.yml"), [
    "collections:",
    "  parent_all:",
    `    path: ${base}`,
    '    pattern: "**/*.md"',
  ].join("\n") + "\n");
  const parentCols = discoverWorkspaceQmdCollections(wsA, "parent");
  assert.deepEqual(parentCols.map(c => [c.name, c.relativePath]), [["parent_all", ""]]);
});

test("workspace_search integrates with real qmd collections and falls back cleanly when embeddings or qmd are unavailable", async t => {
  const probe = spawnSync("qmd", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return t.skip("qmd CLI is not installed");

  const base = await realpath(await mkdtemp(join(tmpdir(), "pbot-qmd-real-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const ws = join(base, "workspace");
  const foreign = join(base, "foreign");
  const xdgConfig = join(base, "xdg-config");
  const xdgCache = join(base, "xdg-cache");
  await Promise.all([
    mkdir(join(ws, ".pbot"), { recursive: true }),
    mkdir(join(ws, "knowledge"), { recursive: true }),
    mkdir(join(ws, "projects"), { recursive: true }),
    mkdir(join(foreign, "knowledge"), { recursive: true }),
    mkdir(xdgConfig, { recursive: true }),
    mkdir(xdgCache, { recursive: true }),
  ]);
  await writeFile(join(ws, ".pbot/config.json"), JSON.stringify({ enabled: true }));
  await writeFile(join(ws, "knowledge/options.md"), "# 期权手册\n\n卖出看跌期权行权处理：QMD_WORKSPACE_MATCH。\n");
  await writeFile(join(ws, "AGENTS.md"), "# Root Guide\n\nROOT_ONLY_FALLBACK_TOKEN\n");
  await writeFile(join(foreign, "knowledge/secret.md"), "# Foreign\n\nQMD_WORKSPACE_MATCH FOREIGN_LEAK_TOKEN\n");

  const env = { ...process.env, XDG_CONFIG_HOME: xdgConfig, XDG_CACHE_HOME: xdgCache };
  const addWs = spawnSync("qmd", ["collection", "add", join(ws, "knowledge"), "--name", "ws_knowledge", "--mask", "**/*.md"], { cwd: ws, env, encoding: "utf8" });
  assert.equal(addWs.status, 0, addWs.stderr);
  const addForeign = spawnSync("qmd", ["collection", "add", join(foreign, "knowledge"), "--name", "foreign_knowledge", "--mask", "**/*.md"], { cwd: ws, env, encoding: "utf8" });
  assert.equal(addForeign.status, 0, addForeign.stderr);

  const prevXdgConfig = process.env.XDG_CONFIG_HOME;
  const prevXdgCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_CACHE_HOME = xdgCache;
  t.after(() => {
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdgCache;
  });

  // BM25 mode hits workspace collection via qmd-search and never leaks foreign collection results.
  const bm25 = await searchWorkspace(ws, { query: "QMD_WORKSPACE_MATCH", scope: "docs", mode: "bm25" });
  assert.equal(bm25.engines.docs, "qmd-search");
  assert.equal(bm25.total, 1);
  assert.equal(bm25.matches[0].path, "knowledge/options.md");

  // Auto mode falls through to rg when qmd collections have 0 hits (e.g. root AGENTS.md outside collections).
  const rootHit = await searchWorkspace(ws, { query: "ROOT_ONLY_FALLBACK_TOKEN", scope: "docs", mode: "auto" });
  assert.equal(rootHit.total, 1);
  assert.equal(rootHit.matches[0].path, "AGENTS.md");
  assert.equal(rootHit.engines.docs, "rg");

  // Auto mode falls through to node scan when qmd collections have 0 hits and rg is unavailable on PATH.
  const qmdPath = spawnSync("which", ["qmd"], { encoding: "utf8" }).stdout.trim();
  if (qmdPath) {
    const noRgBin = join(base, "bin-no-rg");
    await mkdir(noRgBin, { recursive: true });
    await symlink(await realpath(qmdPath), join(noRgBin, "qmd"));
    await symlink(process.execPath, join(noRgBin, "node"));
    const prevPath = process.env.PATH;
    process.env.PATH = noRgBin;
    try {
      const nodeHit = await searchWorkspace(ws, { query: "ROOT_ONLY_FALLBACK_TOKEN", scope: "docs", mode: "auto" });
      assert.equal(nodeHit.total, 1);
      assert.equal(nodeHit.matches[0].path, "AGENTS.md");
      assert.equal(nodeHit.engines.docs, "node");
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  }

  // Exact mode uses rg directly.
  const exact = await searchWorkspace(ws, { query: "QMD_WORKSPACE_MATCH", scope: "docs", mode: "exact" });
  assert.equal(exact.engines.docs, "rg");
  assert.equal(exact.total, 1);
  assert.equal(exact.matches[0].path, "knowledge/options.md");
});
