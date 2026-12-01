import { join } from "node:path";
import { gt, prerelease, valid } from "semver";
import { checkStableVersion } from "../../../common/package-source.js";
import { packageRoot } from "../../../common/paths.js";
import { packageVersion } from "../../../common/version.js";
import { execCliEntry, upgradeManagedGlobalCli } from "../../../integrations/installation/cli-update.js";
import { findExecutable, SetupProcesses } from "../../../integrations/installation/processes.js";
import { getHostUpgrader, listHostUpgraders } from "../../../integrations/installation/upgraders/registry.js";
import type { CliUpgradeSummary, HostUpgradeResult, WorkspaceUpgradeSummary } from "../../../model/installation.js";
import {
  executeWorkspaceUpgrade,
  parseUpgradeArgs,
  upgradeUsage,
  type WorkspaceUpgradeTarget,
} from "../../../services/installation/upgrade-service.js";
import { CliError, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand } from "../types.js";

async function defaultUpgradeVersion(processes: SetupProcesses, cwd: string, developmentVersion?: string): Promise<string> {
  let text: string;
  try {
    const npm = await findExecutable("npm", processes.env);
    if (!npm) throw new Error("未找到 npm，无法查询 personal-bot 最新稳定版。");
    text = await processes.run(npm, ["view", "personal-bot@latest", "version", "engines", "--json",
      "--fetch-retries=0", "--fetch-timeout=15000"], cwd);
  } catch (error) {
    processes.signal.throwIfAborted();
    if (!developmentVersion) throw error;
    console.error(`无法查询 npm 最新稳定版，本次使用本机开发包 ${developmentVersion}。\n${error instanceof Error ? error.message : String(error)}`);
    return developmentVersion;
  }
  const value = JSON.parse(text) as { version?: string; engines?: { node?: string } };
  if (typeof value.version !== "string") throw new Error("无法取得 personal-bot 的最新版本。");
  const stable = checkStableVersion(value.version, value.engines?.node);
  return developmentVersion && gt(developmentVersion, stable) ? developmentVersion : stable;
}

function resolveUpgradeTargets(requestedHosts?: readonly string[]): WorkspaceUpgradeTarget[] {
  const hosts = requestedHosts ?? listHostUpgraders();
  return hosts.map(host => ({ host }));
}

function formatLine(result: HostUpgradeResult): string {
  const transition = result.previousVersion && result.version && result.previousVersion !== result.version
    ? `${result.previousVersion} → ${result.version}`
    : result.version ?? result.previousVersion ?? "";
  const scope = result.scope ? ` (${result.scope})` : "";
  const head = `[${result.state}] ${result.host}${scope}${transition ? " " + transition : ""}: ${result.detail}`;
  return result.nextStep ? `${head}\n  下一步：${result.nextStep}` : head;
}

function printHumanSummary(summary: WorkspaceUpgradeSummary): void {
  console.log(`工作区：${summary.workspaceRoot}`);
  console.log(`统一目标版本：${summary.targetVersion ?? "不可用"}`);
  console.log(`[${summary.cli.state}] cli ${summary.cli.previousVersion} → ${summary.cli.version}: ${summary.cli.detail}`);
  if (!summary.results.length) {
    console.log("未注册任何宿主升级适配器。");
    return;
  }
  for (const result of summary.results) console.log(formatLine(result));
}

export const upgradeCommand: CliCommand = {
  name: "upgrade",
  aliases: ["update"],
  summary: "统一升级全局 CLI 与本机/当前工作区已安装的各宿主插件",
  usage: upgradeUsage,
  updatePolicy: "none",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  async run(ctx) {
    let parsed: ReturnType<typeof parseUpgradeArgs>;
    try {
      parsed = parseUpgradeArgs(ctx.args);
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error), 2);
    }
    const workspaceArg = ctx.workspace ?? parsed.workspace;
    const json = ctx.json || parsed.json;
    const outcome = await withSignals(
      async controller => {
        const workspace = await resolveCliWorkspace(workspaceArg, ctx.cwd);
        const processes = new SetupProcesses(controller.signal, process.env);
        // The previous global CLI already selected the release before handing off to this process.
        const previousVersion = process.env.PBOT_UPGRADING_PREVIOUS_VERSION;
        const parentTarget = process.env.PBOT_UPGRADING_CLI;
        const resumed = previousVersion && parentTarget && valid(parentTarget);
        const developmentVersion = prerelease(packageVersion)?.[0] === "dev" ? packageVersion : undefined;
        let targetVersion = parsed.version ?? (resumed ? parentTarget : null);
        let cli: CliUpgradeSummary;
        try {
          targetVersion ??= await defaultUpgradeVersion(processes, ctx.cwd, developmentVersion);
          if (resumed && parentTarget === targetVersion) {
            if (packageVersion !== targetVersion) throw new Error(`实际 CLI 版本为 ${packageVersion}，目标版本为 ${targetVersion}。`);
            cli = { state: "updated", previousVersion, version: packageVersion, detail: `已将全局 CLI 更新到 ${packageVersion}。` };
          } else {
            const result = await upgradeManagedGlobalCli(targetVersion, process.env);
            if (result.state === "updated" && result.globalDirectory) {
              const env = { ...process.env, PBOT_UPGRADING_CLI: targetVersion, PBOT_UPGRADING_PREVIOUS_VERSION: packageVersion };
              return await execCliEntry(join(result.globalDirectory, "bin", "pbot.mjs"), ctx.rawArgs, env);
            }
            cli = { state: result.state, previousVersion: packageVersion, version: packageVersion, detail: result.detail };
          }
        } catch (error) {
          controller.signal.throwIfAborted();
          const detail = error instanceof Error ? error.message : String(error);
          cli = { state: "failed", previousVersion: packageVersion, version: packageVersion, detail: `npm 更新失败：${detail}` };
        }

        const targets = resolveUpgradeTargets(parsed.hosts);
        const summary = await executeWorkspaceUpgrade({
          workspaceRoot: workspace,
          targetVersion,
          cli,
          targets,
          resolveUpgrader: getHostUpgrader,
          createContext: (_target, targetVersion) => ({
            workspace,
            targetVersion,
            ...(parsed.version ? { requestedVersion: parsed.version } : {}),
            ...(parsed.forcePlugins ? { forcePlugins: true } : {}),
            packageRoot,
            ...(targetVersion === developmentVersion ? { developmentPackage: packageRoot } : {}),
            env: process.env,
            signal: controller.signal,
            options: { dshProfile: parsed.dshProfile, scope: parsed.scope },
            run: (command, args, runCwd, runOptions) => processes.run(command, args, runCwd, runOptions),
            findExecutable: name => findExecutable(name, process.env),
          }),
          signal: controller.signal,
        });

        if (json) console.log(JSON.stringify(summary, null, 2));
        else printHumanSummary(summary);
        return summary.ok ? 0 : 1;
      },
      () => console.error("升级已取消。"),
    );
    return outcome.ok ? outcome.value : outcome.exitCode;
  },
};
