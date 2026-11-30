import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { valid } from "semver";
import { object } from "../../common/json.js";
import type { HostInstallContext } from "../../model/installation.js";

export const antigravityPluginName = "personal-bot";
export const antigravitySharedRelativePath = "~/.pbot/antigravity/plugins";

export interface AntigravityPluginEntry {
  name: string;
  version?: string;
}

type AntigravityContext = Pick<HostInstallContext, "run" | "workspace" | "env">;

export function antigravitySharedPluginsDir(env: NodeJS.ProcessEnv): string {
  return join(env.HOME || homedir(), ".pbot", "antigravity", "plugins");
}

export function antigravitySharedPluginDir(env: NodeJS.ProcessEnv): string {
  return join(antigravitySharedPluginsDir(env), antigravityPluginName);
}

export function antigravityProjectConfigPath(workspace: string): string {
  return join(workspace, ".agents", "plugins.json");
}

export async function readAntigravityManifestVersion(pluginDir: string): Promise<string | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(join(pluginDir, "plugin.json"), "utf8"));
    return object(data) && typeof data.version === "string" && valid(data.version) ? data.version : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function parseAntigravityPluginList(raw: string): AntigravityPluginEntry[] {
  const parsed: unknown = JSON.parse(raw);
  const items = Array.isArray(parsed)
    ? parsed
    : object(parsed) && Array.isArray(parsed.plugins)
      ? parsed.plugins
      : [];
  const entries: AntigravityPluginEntry[] = [];
  for (const item of items) {
    if (!object(item) || typeof item.name !== "string") continue;
    entries.push({
      name: item.name,
      ...(typeof item.version === "string" ? { version: item.version } : {}),
    });
  }
  return entries;
}

function isSharedEntry(entry: unknown, env: NodeJS.ProcessEnv): boolean {
  if (!object(entry) || typeof entry.path !== "string") return false;
  const sharedDir = antigravitySharedPluginsDir(env);
  return entry.path === antigravitySharedRelativePath || entry.path === sharedDir;
}

async function readPluginsJson(workspace: string): Promise<Record<string, unknown> | undefined> {
  const path = antigravityProjectConfigPath(workspace);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!object(parsed)) throw new Error(`Antigravity 插件配置必须是 JSON 对象：${path}`);
  if (parsed.entries !== undefined && !Array.isArray(parsed.entries)) {
    throw new Error(`Antigravity 插件配置的 entries 必须是数组：${path}`);
  }
  return parsed;
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temp = join(dirname(filePath), `.pbot-tmp-${randomUUID()}`);
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function hasProjectAntigravityConfig(workspace: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const data = await readPluginsJson(workspace);
  if (!data || !Array.isArray(data.entries)) return false;
  const sharedDir = antigravitySharedPluginsDir(env);
  return data.entries.some(entry => object(entry) && entry.path === sharedDir);
}

export async function hasAnyProjectAntigravityConfig(workspace: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const data = await readPluginsJson(workspace);
  if (!data || !Array.isArray(data.entries)) return false;
  return data.entries.some(entry => isSharedEntry(entry, env));
}

export async function validateProjectAntigravityConfig(workspace: string): Promise<void> {
  await readPluginsJson(workspace);
}

export async function ensureProjectAntigravityConfig(workspace: string, env: NodeJS.ProcessEnv): Promise<void> {
  const data = (await readPluginsJson(workspace)) ?? {};
  const existing = Array.isArray(data.entries) ? data.entries.filter(entry => !isSharedEntry(entry, env)) : [];
  const next = {
    ...data,
    entries: [
      ...existing,
      { path: antigravitySharedPluginsDir(env), include_only: [antigravityPluginName] },
    ],
  };
  await writeTextAtomic(antigravityProjectConfigPath(workspace), JSON.stringify(next, null, 2) + "\n");
}

export async function removeProjectAntigravityConfig(workspace: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const data = await readPluginsJson(workspace);
  if (!data || !Array.isArray(data.entries)) return false;
  const remaining = data.entries.filter(entry => !isSharedEntry(entry, env));
  if (remaining.length === data.entries.length) return false;
  const next: Record<string, unknown> = { ...data };
  if (remaining.length) next.entries = remaining;
  else delete next.entries;
  const path = antigravityProjectConfigPath(workspace);
  if (!Object.keys(next).length) {
    await rm(path, { force: true });
  } else {
    await writeTextAtomic(path, JSON.stringify(next, null, 2) + "\n");
  }
  return true;
}

/** Atomically refresh the shared local Antigravity plugin bundle outside ~/.gemini/config/plugins. */
export async function stageAntigravitySharedBundle(sourceDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const sharedParent = antigravitySharedPluginsDir(env);
  const targetDir = join(sharedParent, antigravityPluginName);
  await mkdir(sharedParent, { recursive: true });
  const stageDir = join(sharedParent, `.${antigravityPluginName}-stage-${randomUUID()}`);
  const backupDir = join(sharedParent, `.${antigravityPluginName}-old-${randomUUID()}`);
  let backedUp = false;
  try {
    await cp(sourceDir, stageDir, { recursive: true });
    try {
      await rename(targetDir, backupDir);
      backedUp = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(stageDir, targetDir);
    if (backedUp) await rm(backupDir, { recursive: true, force: true });
    return targetDir;
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (backedUp) await rename(backupDir, targetDir).catch(() => {});
    throw error;
  }
}

export async function findUserAntigravityPlugin(context: AntigravityContext, agy: string): Promise<AntigravityPluginEntry | undefined> {
  const raw = await context.run(agy, ["plugin", "list", "--json"], context.workspace);
  return parseAntigravityPluginList(raw).find(item => item.name === antigravityPluginName);
}

export async function uninstallUserAntigravityPlugin(context: AntigravityContext, agy: string): Promise<boolean> {
  const existing = await findUserAntigravityPlugin(context, agy);
  if (!existing) return false;
  await context.run(agy, ["plugin", "uninstall", antigravityPluginName], context.workspace);
  return true;
}
