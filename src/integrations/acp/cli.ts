import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { delimiter, dirname, isAbsolute, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { AcpCli, AcpCommand, AcpHarnessAdapter, AcpSessionReference } from "../../model/acp.js";
import { adapterEntry, findAcpExecutable } from "./executable.js";

export interface CliSelection {
  source: "workspace" | "environment" | "path" | "bundled" | "missing";
  path?: string;
  error?: string;
  version?: string;
}

function selectCli(cli: Exclude<AcpCli, "native">, adapter: AcpCommand, cwd: string): CliSelection {
  const configured = adapter.env?.[cli.envKey];
  const inherited = process.env[cli.envKey];
  const source = configured ? "workspace" : inherited ? "environment" : "path";
  const command = configured || inherited || cli.command;
  const path = findAcpExecutable(command, adapter.env?.PATH, cwd);
  if (path) return { source, path };
  if (source !== "path") return { source, error: `${cli.envKey} 指定的 CLI 不存在或不可执行：${command}` };
  if (cli.bundledPath) return { source: "bundled" };
  return { source: "missing", error: `未找到 ${command}，请将它加入 PATH 或设置 ${cli.envKey}。` };
}

/** Keep explicit PATH entries anchored to the configuration root even when spawn changes cwd. */
function normalizePath(reference: AcpSessionReference, root: string): AcpSessionReference {
  const path = reference.env?.PATH;
  if (!path) return reference;
  const absolute = path.split(delimiter).map(entry =>
    entry && !isAbsolute(entry) ? resolve(root, entry) : entry).join(delimiter);
  return absolute === path ? reference : { ...reference, env: { ...reference.env, PATH: absolute } };
}

/** Persist only explicit overrides and the selected CLI, never the host environment. */
export function withAcpCli(reference: AcpSessionReference, cli: AcpCli | undefined, cwd: string): AcpSessionReference {
  reference = normalizePath(reference, cwd);
  if (!cli || cli === "native") return reference;
  const selected = selectCli(cli, reference, cwd);
  if (selected.error) throw new Error(selected.error);
  if (!selected.path || reference.env?.[cli.envKey] === selected.path) return reference;
  return { ...reference, env: { ...reference.env, [cli.envKey]: selected.path } };
}

export function inspectCli(cli: AcpCli, adapter: AcpCommand, configured: boolean, cwd: string): CliSelection {
  if (cli === "native") return { source: configured ? "workspace" : "path", path: adapterEntry(adapter, cwd) };
  const selected = selectCli(cli, adapter, cwd);
  if (selected.source === "bundled") {
    // A standalone or custom bridge can keep its dependencies private. Never guess a global CLI here.
    try {
      const path = cli.bundledPath?.(adapter, cwd);
      if (path) return { ...selected, path };
    } catch { /* Only the bridge knows how to start its fallback. */ }
  }
  return selected;
}

const execute = promisify(execFile);
const versionPattern = /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?/;

/** A package version belongs to the CLI only when its bin entry names this exact file. */
function packageCliVersion(file: string, name: string): string | undefined {
  if (!/\.[cm]?js$/.test(file)) return;
  try {
    const manifest = findPackageJSON(pathToFileURL(file));
    if (!manifest) return;
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[name];
    if (typeof bin === "string" && resolve(dirname(manifest), bin) === file &&
        typeof pkg.version === "string" && pkg.version.match(versionPattern)?.[0] === pkg.version) return pkg.version;
  } catch { /* Non-package or inaccessible entry. */ }
}

/** Resolve the probe independently of workspace commands, arguments, PATH and CLI overrides. */
function hostCli(harness: AcpHarnessAdapter, source: CliSelection["source"], path: string) {
  const { cli, defaultCommand } = harness;
  if (!cli || !defaultCommand) return;
  if (cli === "native") return findAcpExecutable(defaultCommand.command, path);
  if (source === "bundled") {
    const command = findAcpExecutable(defaultCommand.command, path);
    if (command) return cli.bundledPath?.({ ...defaultCommand, command }, dirname(command));
    return;
  }
  const command = process.env[cli.envKey] || cli.command;
  if (!isAbsolute(command) && command.includes(sep)) return;
  return findAcpExecutable(command, path);
}

/** Only explicitly requested discovery can run a host CLI. Never run a workspace-selected program. */
export async function cliWithVersion(cli: CliSelection, harness: AcpHarnessAdapter, root: string, signal?: AbortSignal): Promise<CliSelection> {
  const name = harness.cli === "native" ? harness.defaultCommand?.command : harness.cli?.command;
  if (!cli.path || !name) return cli;
  const packaged = packageCliVersion(cli.path, name);
  if (packaged) return { ...cli, version: packaged };
  try {
    const outside = (file: string) => isAbsolute(file) && file !== root && !file.startsWith(root + sep);
    const path = (process.env.PATH ?? "").split(delimiter).filter(outside).join(delimiter);
    const executable = hostCli(harness, cli.source, path);
    if (!executable || executable !== cli.path || !outside(executable)) return cli;
    const { stdout } = await execute(executable, ["--version"], {
      cwd: dirname(executable), env: { PATH: path, HOME: process.env.HOME, LANG: process.env.LANG },
      timeout: 3000, killSignal: "SIGKILL", maxBuffer: 16 * 1024, signal,
    });
    const version = stdout.match(versionPattern)?.[0];
    if (version) return { ...cli, version };
  } catch { signal?.throwIfAborted(); }
  return cli;
}
