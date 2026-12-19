import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { valid } from "semver";
import { object } from "../../common/json.js";
import type { HostInstallContext } from "../../model/installation.js";

export const antigravityPluginName = "personal-bot";

export interface AntigravityPluginEntry {
  name: string;
  version?: string;
}

type AntigravityContext = Pick<HostInstallContext, "run" | "workspace">;

export function antigravityProjectPluginsDir(workspace: string): string {
  return join(workspace, ".agents", "plugins");
}

export function antigravityProjectPluginDir(workspace: string): string {
  return join(antigravityProjectPluginsDir(workspace), antigravityPluginName);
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

/** Validate before changing install scope. The host owns this file and all its entries. */
export async function validateProjectAntigravityConfig(workspace: string): Promise<void> {
  const path = join(workspace, ".agents", "plugins.json");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!object(parsed)) throw new Error(`Antigravity 插件配置必须是 JSON 对象：${path}`);
  if (parsed.entries !== undefined && !Array.isArray(parsed.entries)) {
    throw new Error(`Antigravity 插件配置的 entries 必须是数组：${path}`);
  }
}

export async function removeProjectAntigravityPlugin(workspace: string): Promise<void> {
  await rm(antigravityProjectPluginDir(workspace), { recursive: true, force: true });
}

/** Atomically stage the project-scoped Antigravity plugin bundle inside <workspace>/.agents/plugins/personal-bot. */
export async function stageAntigravityProjectBundle(sourceDir: string, workspace: string): Promise<string> {
  const pluginsDir = antigravityProjectPluginsDir(workspace);
  const targetDir = antigravityProjectPluginDir(workspace);
  await mkdir(pluginsDir, { recursive: true });
  const stageDir = join(pluginsDir, `.${antigravityPluginName}-stage-${randomUUID()}`);
  const backupDir = join(pluginsDir, `.${antigravityPluginName}-old-${randomUUID()}`);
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
