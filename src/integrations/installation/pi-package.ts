import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { valid } from "semver";
import { object } from "../../common/json.js";
import { npmName } from "../../common/package-source.js";

export interface PiPackageRecord {
  directory: string;
  scope: "local" | "user";
  version: string | undefined;
  customSource: boolean;
  npmConfigured: boolean;
}

export function piAgentDir(env: NodeJS.ProcessEnv): string {
  return env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), ".pi", "agent");
}

function packageSource(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (object(entry) && typeof entry.source === "string") return entry.source;
  return undefined;
}

async function inspectSettingsSources(agentDir: string): Promise<{ customSource: boolean; npmConfigured: boolean }> {
  const settingsPath = join(agentDir, "settings.json");
  try {
    const data: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
    if (!object(data) || !Array.isArray(data.packages)) return { customSource: false, npmConfigured: false };
    const sources = data.packages.map(packageSource).filter((value): value is string => value !== undefined);
    const matches = sources.filter(source => source.includes("personal-bot"));
    if (!matches.length) return { customSource: false, npmConfigured: false };
    const npmConfigured = matches.some(source => npmName(source) === "personal-bot");
    return { customSource: !npmConfigured, npmConfigured };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { customSource: false, npmConfigured: false };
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

export async function inspectPiPackages(workspace: string, env: NodeJS.ProcessEnv): Promise<{ local: PiPackageRecord; user: PiPackageRecord }> {
  const read = async (directory: string, scope: "local" | "user"): Promise<PiPackageRecord> => {
    const [version, sources] = await Promise.all([readPiVersion(directory), inspectSettingsSources(directory)]);
    return { directory, scope, version, ...sources };
  };
  const [local, user] = await Promise.all([read(join(workspace, ".pi"), "local"), read(piAgentDir(env), "user")]);
  return { local, user };
}

/** A project installation takes precedence over the user installation in that workspace. */
export async function installedPiPackage(workspace: string, env: NodeJS.ProcessEnv): Promise<PiPackageRecord> {
  const { local, user } = await inspectPiPackages(workspace, env);
  return local.version || local.customSource || local.npmConfigured ? local : user;
}
