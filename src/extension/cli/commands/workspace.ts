import { mkdir, stat } from "node:fs/promises";
import { requireThat } from "../../../common/validation.js";
import { packageVersion } from "../../../common/version.js";
import { minimumCliRelease } from "../../../integrations/installation/cli-update.js";
import { searchStatus } from "../../../services/search/setup.js";
import { publicWorkspaceConfig, readWorkspaceConfig, workspaceFeatures } from "../../../services/workspace/workspace-config.js";
import { initializeWorkspace } from "../../../services/workspace/workspace-preparation.js";
import { printJson, requireNoExtraArgs, resolveCliWorkspace } from "../args.js";
import type { CliCommand } from "../types.js";

const initUsage =
  "用法：pbot init [--workspace <目录>] [--json]\n" +
  "初始化共享资料目录并启用工作区（重复运行安全，不覆盖已有资料和配置）。";
const statusUsage =
  "用法：pbot status [--workspace <目录>] [--json]\n" +
  "查看工作区根目录、启用状态、CLI 版本、配置与搜索状态。";

async function reportWorkspaceStatus(root: string, compact: boolean, checkRelease: boolean): Promise<number> {
  const configuration = await readWorkspaceConfig(root);
  const active = checkRelease || configuration.enabled;
  const required = active ? await minimumCliRelease(root) : undefined;
  printJson({
    workspaceRoot: root,
    version: packageVersion,
    minimumCliVersion: required ?? null,
    configuration: publicWorkspaceConfig(configuration),
    ...(configuration.enabled && workspaceFeatures(configuration).search ? { search: searchStatus(root) } : {}),
  }, compact);
  return configuration.error ? 1 : 0;
}

export const initCommand: CliCommand = {
  name: "init",
  summary: "初始化共享资料并启用工作区",
  usage: initUsage,
  updatePolicy: "workspace",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  allowUninitializedUpdate: () => true,
  beforeUpdate(ctx, _root, configuration) {
    requireNoExtraArgs(ctx.args, initUsage);
    if (configuration.error) throw new Error(configuration.error);
  },
  async run(ctx) {
    requireNoExtraArgs(ctx.args, initUsage);
    const root = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
    const existing = await readWorkspaceConfig(root);
    if (existing.error) throw new Error(existing.error);
    await mkdir(root, { recursive: true });
    await initializeWorkspace(root);
    requireThat((await stat(root)).isDirectory(), "工作区必须是目录。");
    return reportWorkspaceStatus(root, ctx.json, true);
  },
};

export const statusCommand: CliCommand = {
  name: "status",
  summary: "查看工作区状态、CLI 版本与配置",
  usage: statusUsage,
  updatePolicy: "workspace",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  beforeUpdate(ctx) {
    requireNoExtraArgs(ctx.args, statusUsage);
  },
  async run(ctx) {
    requireNoExtraArgs(ctx.args, statusUsage);
    const root = await resolveCliWorkspace(ctx.workspace, ctx.cwd);
    requireThat((await stat(root)).isDirectory(), "工作区必须是目录。");
    return reportWorkspaceStatus(root, ctx.json, false);
  },
};
