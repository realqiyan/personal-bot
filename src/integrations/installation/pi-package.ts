import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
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

async function manifestVersion(directory: string): Promise<string | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    return object(data) && data.name === "personal-bot" && typeof data.version === "string" && valid(data.version)
      ? data.version
      : undefined;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

export function readPiVersion(agentDir: string): Promise<string | undefined> {
  return manifestVersion(join(agentDir, "npm", "node_modules", "personal-bot"));
}

async function inspectSettingsSources(agentDir: string, home: string): Promise<{
  customSource: boolean; npmConfigured: boolean; customVersion?: string;
}> {
  let raw: string;
  try { raw = await readFile(join(agentDir, "settings.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { customSource: false, npmConfigured: false };
    throw error;
  }
  const settings: unknown = JSON.parse(raw);
  const sources = object(settings) && Array.isArray(settings.packages)
    ? settings.packages.map(packageSource).filter((value): value is string => Boolean(value)) : [];
  if (sources.some(source => npmName(source) === "personal-bot")) return { customSource: false, npmConfigured: true };

  let customSource = false;
  for (const source of sources) {
    if (source.startsWith("npm:")) continue;
    // Directory sources in Pi settings are relative to the settings directory, even in project scope.
    if (!/^(?:[a-z]+:|git@)/i.test(source)) {
      const directory = source.startsWith("~/") ? join(home, source.slice(2)) : resolve(agentDir, source);
      let version: string | undefined;
      try { version = await manifestVersion(directory); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (version) return { customSource: true, customVersion: version, npmConfigured: false };
    }
    // A missing local checkout or a Git source can still be recognized by its repository name.
    if (/^personal-bot(?:\.git)?(?:@[^/]+)?$/.test(basename(source))) customSource = true;
  }
  return { customSource, npmConfigured: false };
}

export async function inspectPiPackages(workspace: string, env: NodeJS.ProcessEnv): Promise<{ local: PiPackageRecord; user: PiPackageRecord }> {
  const read = async (directory: string, scope: "local" | "user"): Promise<PiPackageRecord> => {
    const [managedVersion, { customSource, npmConfigured, customVersion }] = await Promise.all([
      readPiVersion(directory), inspectSettingsSources(directory, env.HOME || homedir()),
    ]);
    return { directory, scope, version: customVersion ?? managedVersion, customSource, npmConfigured };
  };
  const [local, user] = await Promise.all([read(join(workspace, ".pi"), "local"), read(piAgentDir(env), "user")]);
  return { local, user };
}

/** A project installation takes precedence over the user installation in that workspace. */
export async function installedPiPackage(workspace: string, env: NodeJS.ProcessEnv): Promise<PiPackageRecord> {
  const { local, user } = await inspectPiPackages(workspace, env);
  return local.version || local.customSource || local.npmConfigured ? local : user;
}
