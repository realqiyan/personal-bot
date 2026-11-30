import { object } from "../../common/json.js";
import type { HostInstallContext } from "../../model/installation.js";

export const claudeMarketplace = "realqiyan/personal-bot";

export interface ClaudePluginEntry {
  id: string;
  version?: string;
  scope?: string;
}

type ClaudeContext = Pick<HostInstallContext, "run" | "workspace">;

const scopeRank: Record<string, number> = { project: 0, local: 1, user: 2 };

export function parseClaudePluginList(raw: string, workspace: string): ClaudePluginEntry[] {
  const parsed: unknown = JSON.parse(raw);
  const items = Array.isArray(parsed)
    ? parsed
    : object(parsed) && Array.isArray(parsed.plugins)
      ? parsed.plugins
      : [];
  const entries: ClaudePluginEntry[] = [];
  for (const item of items) {
    if (!object(item)) continue;
    if (typeof item.projectPath === "string" && item.projectPath && item.projectPath !== workspace) continue;
    const id = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : undefined;
    if (!id) continue;
    entries.push({
      id,
      ...(typeof item.version === "string" ? { version: item.version } : {}),
      ...(typeof item.scope === "string" ? { scope: item.scope } : {}),
    });
  }
  return entries;
}

export function matchingClaudePlugins(entries: readonly ClaudePluginEntry[]): ClaudePluginEntry[] {
  return entries.filter(entry => entry.id === "personal-bot" || entry.id.startsWith("personal-bot@"));
}

/** Prefer project scope over local, then user scope. */
export function selectClaudePlugin(entries: readonly ClaudePluginEntry[]): ClaudePluginEntry | undefined {
  const candidates = matchingClaudePlugins(entries);
  candidates.sort((a, b) => (scopeRank[a.scope ?? "user"] ?? 9) - (scopeRank[b.scope ?? "user"] ?? 9));
  return candidates[0];
}

export async function listClaudePlugins(context: ClaudeContext, claude: string): Promise<ClaudePluginEntry[]> {
  const raw = await context.run(claude, ["plugin", "list", "--json"], context.workspace);
  return matchingClaudePlugins(parseClaudePluginList(raw, context.workspace));
}

export async function uninstallOtherClaudeScopes(context: ClaudeContext, claude: string, targetScope: string): Promise<void> {
  let entries: ClaudePluginEntry[];
  try {
    entries = await listClaudePlugins(context, claude);
  } catch {
    return;
  }
  for (const entry of entries) {
    const scope = entry.scope ?? "user";
    if (scope === targetScope) continue;
    await context.run(claude, ["plugin", "uninstall", entry.id, "--scope", scope, "--keep-data"], context.workspace);
  }
}
