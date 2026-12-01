import { CliFlags, type InstallScope } from "../../common/cli-flags.js";
import { valid } from "semver";
import { requireThat } from "../../common/validation.js";
import type {
  CliUpgradeSummary,
  HostUpgradeContext,
  HostUpgradeResult,
  HostUpgrader,
  WorkspaceUpgradeSummary,
} from "../../model/installation.js";

export interface UpgradeArgs {
  help: boolean;
  workspace?: string;
  version?: string;
  hosts?: string[];
  scope?: InstallScope;
  dshProfile?: string;
  forcePlugins: boolean;
  json: boolean;
}

export interface WorkspaceUpgradeTarget {
  host: string;
}

export const upgradeUsage =
  "用法：pbot upgrade|update [--workspace <目录>] [--version <MAJOR.MINOR.PATCH>] [--hosts <h1,h2>] [--scope <project|local|user>] [--dsh-profile <名称>] [--force-plugins] [--json]\n" +
  "将全局 CLI 和已安装的宿主插件更新至同一版本。正式版默认使用 npm 最新稳定版，开发版默认使用本机开发包。支持项目作用域的宿主默认对齐到 project 作用域并卸载其他作用域旧安装。--force-plugins 可刷新同版本的市场插件和开发插件。";

export function parseUpgradeArgs(args: readonly string[]): UpgradeArgs {
  let version: string | undefined;
  let hosts: string[] | undefined;
  let forcePlugins = false;
  const flags = new CliFlags(args);
  for (const token of flags.tokens) {
    if (flags.common(token)) {
      if (flags.help) return { help: true, forcePlugins: false, json: false };
      continue;
    }
    if (flags.profile(token)) continue;
    if (flags.scopeFlag(token)) continue;
    if (token === "--force-plugins") { forcePlugins = true; continue; }
    if (token === "--version" || token.startsWith("--version=")) {
      version = flags.value(token, "--version", version, "需要合法的 MAJOR.MINOR.PATCH 版本号");
      requireThat(version && valid(version) && /^[0-9]/.test(version) && version === version.trim(),
        "--version 需要合法的 MAJOR.MINOR.PATCH 版本号。");
      continue;
    }
    if (token === "--hosts" || token.startsWith("--hosts=")) {
      const raw = flags.value(token, "--hosts", hosts, "需要逗号分隔的宿主名称");
      hosts = [...new Set(raw.split(",").map(item => item.trim()).filter(Boolean))];
      requireThat(hosts.length > 0, "--hosts 不能为空。");
      continue;
    }
    throw new Error(`不支持的参数：${token}\n${upgradeUsage}`);
  }
  return {
    help: false,
    ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(hosts !== undefined ? { hosts } : {}),
    ...(flags.scope !== undefined ? { scope: flags.scope } : {}),
    ...(flags.dshProfile !== undefined ? { dshProfile: flags.dshProfile } : {}),
    forcePlugins,
    json: flags.json,
  };
}

export async function executeWorkspaceUpgrade(
  input: {
    workspaceRoot: string;
    targetVersion: string | null;
    cli: CliUpgradeSummary;
    targets: readonly WorkspaceUpgradeTarget[];
    resolveUpgrader: (host: string) => HostUpgrader | undefined;
    createContext: (target: WorkspaceUpgradeTarget, version: string) => HostUpgradeContext;
    onResult?: (result: HostUpgradeResult) => void;
    signal: AbortSignal;
  },
): Promise<WorkspaceUpgradeSummary> {
  const results: HostUpgradeResult[] = [];
  for (const target of input.targets) {
    input.signal.throwIfAborted();
    const upgrader = input.resolveUpgrader(target.host);
    let result: HostUpgradeResult;
    if (!upgrader) {
      result = {
        host: target.host,
        state: "skipped",
        detail: "未注册该宿主的自动升级适配器，已跳过。",
      };
    } else if (!input.targetVersion) {
      result = { host: target.host, state: "skipped", detail: "无法确定升级目标版本。" };
    } else {
      try {
        result = await upgrader.upgrade(input.createContext(target, input.targetVersion));
      } catch (error) {
        input.signal.throwIfAborted();
        result = {
          host: target.host,
          state: "failed",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    results.push(result);
    input.onResult?.(result);
  }
  const hostsAligned = results.every(item => item.state !== "failed" &&
    (item.version === input.targetVersion || (item.state === "skipped" && item.version === undefined)));
  const ok = input.cli.state !== "failed" && input.cli.version === input.targetVersion && hostsAligned;
  return {
    workspaceRoot: input.workspaceRoot,
    targetVersion: input.targetVersion,
    cli: input.cli,
    results,
    ok,
  };
}
