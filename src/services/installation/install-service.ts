import { CliFlags, type InstallScope } from "../../common/cli-flags.js";
import { requireThat } from "../../common/validation.js";
import type {
  HostInstallContext,
  HostInstaller,
  HostInstallResult,
  WorkspaceInstallSummary,
} from "../../model/installation.js";

export interface InstallArgs {
  help: boolean;
  target?: string;
  workspace?: string;
  scope?: InstallScope;
  dshProfile?: string;
  json: boolean;
}

export function formatInstallUsage(hosts: readonly string[]): string {
  return (
    `用法：pbot install <${hosts.join("|")}|all> [--workspace <目录>] [--scope <project|local|user>] [--dsh-profile <名称>] [--json]\n` +
    "为指定宿主或本机全部已安装宿主安装插件。\n" +
    "  --scope <作用域>      安装作用域（project|local|user）；支持项目作用域的宿主默认用 project，并卸载其他作用域的旧安装。\n" +
    "  --dsh-profile <名称>  指定安装的 dsh profile（默认 pbot）。"
  );
}

export function parseInstallArgs(args: readonly string[], hosts: readonly string[]): InstallArgs {
  const usage = formatInstallUsage(hosts);
  let target: string | undefined;
  const flags = new CliFlags(args);
  for (const token of flags.tokens) {
    if (flags.common(token)) {
      if (flags.help) return { help: true, json: false };
      continue;
    }
    if (flags.profile(token)) continue;
    if (flags.scopeFlag(token)) continue;
    if (token.startsWith("-")) {
      throw new Error(`不支持的参数：${token}\n${usage}`);
    }
    requireThat(target === undefined, `只能指定一个安装目标，收到多余参数：${token}\n${usage}`);
    target = token.trim().toLowerCase();
  }
  requireThat(target && target.length > 0, `缺少安装目标。\n${usage}`);
  requireThat(target === "all" || hosts.includes(target), `未知宿主：${target}。\n${usage}`);
  return {
    help: false,
    target,
    ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
    ...(flags.scope !== undefined ? { scope: flags.scope } : {}),
    ...(flags.dshProfile !== undefined ? { dshProfile: flags.dshProfile } : {}),
    json: flags.json,
  };
}

export async function executeHostInstall(input: {
  workspaceRoot: string;
  target: string;
  hosts: readonly string[];
  resolveInstaller: (host: string) => HostInstaller | undefined;
  createContext: (host: string, explicit: boolean) => HostInstallContext;
  onResult?: (result: HostInstallResult) => void;
  signal: AbortSignal;
}): Promise<WorkspaceInstallSummary> {
  const explicit = input.target !== "all";
  const targets = explicit ? [input.target] : [...input.hosts];
  const results: HostInstallResult[] = [];
  for (const host of targets) {
    input.signal.throwIfAborted();
    const installer = input.resolveInstaller(host);
    let result: HostInstallResult;
    if (!installer) {
      result = {
        host,
        state: explicit ? "failed" : "skipped",
        detail: "未注册该宿主的安装适配器。",
      };
    } else {
      try {
        result = await installer.install(input.createContext(host, explicit));
      } catch (error) {
        input.signal.throwIfAborted();
        result = {
          host,
          state: "failed",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    results.push(result);
    input.onResult?.(result);
  }
  const ok = !results.some(item => item.state === "failed");
  return {
    workspaceRoot: input.workspaceRoot,
    target: input.target,
    results,
    ok,
  };
}
