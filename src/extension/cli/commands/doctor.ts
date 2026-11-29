import { requireThat } from "../../../common/validation.js";
import { packageVersion, pluginMinCliVersion, pluginVersion } from "../../../common/version.js";
import { inspectAllHosts } from "../../../integrations/installation/doctor.js";
import { findExecutable, SetupProcesses } from "../../../integrations/installation/processes.js";
import type { HostDoctorResult, WorkspaceDoctorSummary } from "../../../model/installation.js";
import { readWorkspaceConfig } from "../../../services/workspace/workspace-config.js";
import { CliError, resolveCliWorkspace, withSignals } from "../args.js";
import type { CliCommand } from "../types.js";

const doctorUsage =
  "用法：pbot doctor [--workspace <目录>] [--dsh-profile <名称>] [--json]\n" +
  "检查当前工作区启用状态、本机 pbot CLI 版本，以及全部宿主插件的安装作用域与版本对齐情况。";

function parseDshProfile(args: readonly string[]): string | undefined {
  let dshProfile: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === "--dsh-profile" || token.startsWith("--dsh-profile=")) {
      requireThat(dshProfile === undefined, "--dsh-profile 只能指定一次。");
      dshProfile = token === "--dsh-profile" ? args[++index] : token.slice("--dsh-profile=".length);
      requireThat(dshProfile && !dshProfile.startsWith("-"), "--dsh-profile 需要 profile 名称。");
      continue;
    }
    throw new CliError(`不支持的参数：${token}\n${doctorUsage}`, 2);
  }
  return dshProfile;
}

function formatLine(entry: HostDoctorResult): string {
  const scope = entry.scope ? ` (${entry.scope})` : "";
  const version = entry.version ? ` ${entry.version}` : "";
  return `[${entry.state}] ${entry.host}${scope}${version}: ${entry.detail}`;
}

function printHumanSummary(summary: WorkspaceDoctorSummary): void {
  console.log(`工作区：${summary.workspaceRoot}（${summary.workspaceError ?? (summary.workspaceEnabled ? "已启用" : "未启用")}）`);
  console.log(`本机 CLI：${summary.cliVersion}（薄壳要求 ${summary.pluginVersion}，最低 CLI ${summary.pluginMinCliVersion}）`);
  for (const host of summary.hosts) console.log(formatLine(host));
}

export const doctorCommand: CliCommand = {
  name: "doctor",
  summary: "检查当前工作区与本机全部宿主的插件状态与版本对齐",
  usage: doctorUsage,
  updatePolicy: "none",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  async run(ctx) {
    let dshProfile: string | undefined;
    try {
      dshProfile = parseDshProfile(ctx.args);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError(error instanceof Error ? error.message : String(error), 2);
    }
    const outcome = await withSignals(
      async controller => {
        const workspace = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
        const config = await readWorkspaceConfig(workspace);
        const processes = new SetupProcesses(controller.signal, process.env);
        const hosts = await inspectAllHosts({
          workspace,
          env: process.env,
          ...(dshProfile ? { dshProfile } : {}),
          run: (command, args, runCwd) => processes.run(command, args, runCwd),
          findExecutable: name => findExecutable(name, process.env),
        });
        controller.signal.throwIfAborted();
        const ok = !config.error && !hosts.some(host => host.state === "outdated" || host.state === "error");
        const summary: WorkspaceDoctorSummary = {
          workspaceRoot: workspace,
          workspaceEnabled: config.enabled,
          ...(config.error ? { workspaceError: config.error } : {}),
          cliVersion: packageVersion,
          pluginVersion,
          pluginMinCliVersion,
          hosts,
          ok,
        };
        if (ctx.json) console.log(JSON.stringify(summary, null, 2));
        else printHumanSummary(summary);
        return ok ? 0 : 1;
      },
      () => console.error("检查已取消。"),
    );
    return outcome.ok ? outcome.value : outcome.exitCode;
  },
};
