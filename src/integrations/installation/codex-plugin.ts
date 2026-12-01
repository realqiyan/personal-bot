import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { valid } from "semver";
import { object } from "../../common/json.js";
import type { HostInstallContext } from "../../model/installation.js";

export const codexMarketplace = "personal-bot";
export const codexPluginId = `personal-bot@${codexMarketplace}`;

type CodexContext = Pick<HostInstallContext, "run" | "workspace">;

export function codexHomeDir(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
}

export function codexUserConfigPath(env: NodeJS.ProcessEnv): string {
  return join(codexHomeDir(env), "config.toml");
}

export function codexProjectConfigPath(workspace: string): string {
  return join(workspace, ".codex", "config.toml");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pluginSectionPattern(pluginId: string): RegExp {
  const escaped = escapeRegExp(pluginId);
  return new RegExp(`^\\s*\\[\\s*plugins\\s*\\.\\s*(?:"${escaped}"|'${escaped}')\\s*\\]\\s*(?:#.*)?$`);
}

function findPluginSectionBounds(lines: readonly string[], pluginId: string): { start: number; end: number } | undefined {
  const header = pluginSectionPattern(pluginId);
  const start = lines.findIndex(line => header.test(line));
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return { start, end };
}

async function readOptionalToml(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readFileMode(filePath: string): Promise<number | undefined> {
  try {
    return (await stat(filePath)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeTomlAtomic(filePath: string, content: string, defaultMode?: number): Promise<void> {
  const existingMode = await readFileMode(filePath);
  const targetMode = existingMode ?? defaultMode;
  await mkdir(dirname(filePath), { recursive: true });
  const temp = join(dirname(filePath), `.pbot-toml-${randomUUID()}`);
  try {
    await writeFile(temp, content, { encoding: "utf8", ...(targetMode !== undefined ? { mode: targetMode } : {}) });
    if (targetMode !== undefined) await chmod(temp, targetMode);
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readCodexPluginEnabled(configPath: string, pluginId = codexPluginId): Promise<boolean | undefined> {
  const content = await readOptionalToml(configPath);
  if (content === undefined) return undefined;
  const lines = content.split(/\r?\n/);
  const bounds = findPluginSectionBounds(lines, pluginId);
  if (!bounds) return undefined;
  for (let i = bounds.start + 1; i < bounds.end; i++) {
    const match = lines[i]!.match(/^\s*enabled\s*=\s*(true|false)\s*(?:#.*)?$/);
    if (match) return match[1] === "true";
  }
  return undefined;
}

export async function setCodexPluginEnabled(configPath: string, enabled: boolean, pluginId = codexPluginId): Promise<void> {
  const existing = await readOptionalToml(configPath);
  const sectionHeader = `[plugins.${JSON.stringify(pluginId)}]`;
  const enabledLine = `enabled = ${enabled ? "true" : "false"}`;
  if (existing === undefined || !existing.trim()) {
    await writeTomlAtomic(configPath, `${sectionHeader}\n${enabledLine}\n`);
    return;
  }
  const lines = existing.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const bounds = findPluginSectionBounds(lines, pluginId);
  if (bounds) {
    let replaced = false;
    for (let i = bounds.start + 1; i < bounds.end; i++) {
      if (/^\s*enabled\s*=/.test(lines[i]!)) {
        lines[i] = enabledLine;
        replaced = true;
        break;
      }
    }
    if (!replaced) lines.splice(bounds.start + 1, 0, enabledLine);
  } else {
    if (lines.length && lines.at(-1)!.trim() !== "") lines.push("");
    lines.push(sectionHeader, enabledLine);
  }
  await writeTomlAtomic(configPath, lines.join("\n") + "\n");
}

export async function removeCodexPluginSection(configPath: string, pluginId = codexPluginId): Promise<boolean> {
  const existing = await readOptionalToml(configPath);
  if (existing === undefined) return false;
  const lines = existing.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const bounds = findPluginSectionBounds(lines, pluginId);
  if (!bounds) return false;
  const before = lines.slice(0, bounds.start);
  const after = lines.slice(bounds.end);
  while (before.length && before.at(-1)!.trim() === "" && (!after.length || after[0]!.trim() === "")) {
    before.pop();
  }
  const remaining = [...before, ...after];
  if (!remaining.some(line => line.trim().length > 0)) {
    await rm(configPath, { force: true });
  } else {
    await writeTomlAtomic(configPath, remaining.join("\n") + "\n");
  }
  return true;
}

export async function readCodexList(context: CodexContext, codex: string, kind: "marketplaces" | "plugins"): Promise<unknown> {
  const args = kind === "marketplaces" ? ["plugin", "marketplace", "list", "--json"] : ["plugin", "list", "--json", "--marketplace", codexMarketplace];
  return JSON.parse(await context.run(codex, args, context.workspace));
}

export async function installedCodexPlugin(context: CodexContext, codex: string) {
  const list = await readCodexList(context, codex, "plugins");
  if (!object(list) || !Array.isArray(list.installed)) throw new Error("无法读取 Codex 已安装插件列表。");
  const installed: unknown[] = list.installed;
  const entry = installed.find(item => object(item) && item.pluginId === codexPluginId && item.installed !== false);
  if (!object(entry)) return undefined;
  if (typeof entry.version !== "string" || !valid(entry.version)) throw new Error("无法读取 Codex 插件的已安装版本。");
  return {
    version: entry.version,
    enabled: entry.enabled !== false,
    sourceType: object(entry.marketplaceSource) ? entry.marketplaceSource.sourceType : undefined,
    path: object(entry.source) && typeof entry.source.path === "string" ? entry.source.path : undefined,
  };
}

export async function addCodexPlugin(context: CodexContext, codex: string, developmentPackage?: string): Promise<string> {
  // Override the marketplace for this invocation and retain the user's registered source.
  const overrides = developmentPackage ? ["-c", 'marketplaces.personal-bot.source_type="local"',
    "-c", "marketplaces.personal-bot.source=" + JSON.stringify(developmentPackage)] : [];
  const raw = await context.run(codex, [...overrides, "plugin", "add", codexPluginId, "--json"], context.workspace);
  const result: unknown = JSON.parse(raw);
  if (!object(result) || result.pluginId !== codexPluginId || typeof result.version !== "string" || !valid(result.version)) {
    throw new Error(`Codex 未返回 ${codexPluginId} 的安装版本。`);
  }
  return result.version;
}
