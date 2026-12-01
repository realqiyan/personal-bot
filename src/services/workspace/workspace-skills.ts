import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CORE_SCHEMA, load } from "js-yaml";
import { object } from "../../common/json.js";
import type { WorkspaceSkillMeta } from "../../model/workspace-mcp.js";

/** Read only the skill metadata. One invalid skill must not prevent discovery of the others. */
export function parseSkillFrontmatter(content: string): { name?: string; description?: string } | undefined {
  const match = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return undefined;
  let fields: unknown;
  try { fields = load(match[1]!, { schema: CORE_SCHEMA }); }
  catch { return undefined; }
  if (!object(fields)) return undefined;
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  const description = typeof fields.description === "string" ? fields.description.trim() : "";
  return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

/** Scan `<workspace>/.pbot/skills/<dir>/SKILL.md` for Personal Bot-managed workspace skills. */
export async function discoverManagedWorkspaceSkills(root: string): Promise<WorkspaceSkillMeta[]> {
  return discoverSkills(join(root, ".pbot", "skills"), ".pbot/skills");
}

/** Scan `<workspace>/.agents/skills/<dir>/SKILL.md` for workspace-authored skills. */
export async function discoverWorkspaceSkills(root: string): Promise<WorkspaceSkillMeta[]> {
  return discoverSkills(join(root, ".agents", "skills"), ".agents/skills");
}

export async function discoverSkills(skillsDir: string, indexPath: string): Promise<WorkspaceSkillMeta[]> {
  let entries;
  try { entries = await readdir(skillsDir, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const results: WorkspaceSkillMeta[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    const filePath = join(skillsDir, entry.name, "SKILL.md");
    let content: string;
    try { content = await readFile(filePath, "utf8"); }
    catch { continue; }
    const meta = parseSkillFrontmatter(content);
    if (!meta?.name || !meta.description) continue;
    results.push({
      name: meta.name,
      description: meta.description,
      path: join(indexPath, entry.name, "SKILL.md"),
    });
  }
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}
