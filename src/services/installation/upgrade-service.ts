import { CliFlags, type InstallScope } from "../../common/cli-flags.js";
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
  "用法：pbot upgrade|update [--workspace <目录>] [--hosts <h1,h2>] [--scope <project|local|user>] [--dsh-profile <名称>] [--force-plugins] [--json]\n" +
  "将全局 CLI 和已安装的宿主插件升级至最新稳定版（不降级）。\n" +
  "  --hosts <h1,h2>       仅检查并升级指定宿主（仍会先升级全局 CLI）。\n" +
  "  --scope <作用域>      目标作用域（project|local|user）；支持项目作用域的宿主默认对齐到 project，并卸载其他作用域的旧安装。\n" +
  "  --dsh-profile <名称>  指定 dsh profile（默认 pbot）。\n" +
  "  --force-plugins       版本相同时仍强制重装插件。";

export function parseUpgradeArgs(args: readonly string[]): UpgradeArgs {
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
