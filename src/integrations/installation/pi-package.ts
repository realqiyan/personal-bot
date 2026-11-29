import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { valid } from "semver";
import { object } from "../../common/json.js";
import { npmName } from "../../common/package-source.js";

export function piAgentDir(env: NodeJS.ProcessEnv): string {
  return env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), ".pi", "agent");
}

function packageSource(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (object(entry) && typeof entry.source === "string") return entry.source;
  return undefined;
}

async function hasCustomOnlySource(agentDir: string): Promise<boolean> {
  const settingsPath = join(agentDir, "settings.json");
  try {
    const data: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
    if (!object(data) || !Array.isArray(data.packages)) return false;
    const sources = data.packages.map(packageSource).filter((value): value is string => value !== undefined);
    const matches = sources.filter(source => source.includes("personal-bot"));
    if (!matches.length) return false;
    return matches.every(source => npmName(source) !== "personal-bot");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function readPiVersion(agentDir: string): Promise<string | undefined> {
  const manifestPath = join(agentDir, "npm", "node_modules", "personal-bot", "package.json");
  try {
    const data: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    return object(data) && data.name === "personal-bot" && typeof data.version === "string" && valid(data.version)
      ? data.version
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A project installation takes precedence over the user installation in that workspace. */
export async function installedPiPackage(workspace: string, env: NodeJS.ProcessEnv) {
  const read = async (directory: string, scope: "local" | "user") => ({
    directory, scope, version: await readPiVersion(directory), customSource: await hasCustomOnlySource(directory),
  });
  const project = await read(join(workspace, ".pi"), "local");
  return project.version || project.customSource ? project : read(piAgentDir(env), "user");
}
