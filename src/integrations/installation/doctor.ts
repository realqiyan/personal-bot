import { lt, valid } from "semver";
import { packageVersion } from "../../common/version.js";
import type { HostDoctorMode, HostDoctorResult } from "../../model/installation.js";
import {
  antigravityProjectPluginDir,
  antigravitySharedPluginDir,
  findUserAntigravityPlugin,
  hasLegacyProjectAntigravityConfig,
  readAntigravityManifestVersion,
} from "./antigravity-plugin.js";
import { parseClaudePluginList, selectClaudePlugin } from "./claude-plugin.js";
import {
  codexPluginId,
  codexProjectConfigPath,
  codexUserConfigPath,
  installedCodexPlugin,
  readCodexPluginEnabled,
} from "./codex-plugin.js";
import { installedPiPackage } from "./pi-package.js";
import { findQoderPlugin, localQoderDetail, qoderPluginId } from "./qoder-plugin.js";
import { readDshVersion } from "./upgraders/dsh.js";

export interface HostDoctorContext {
  workspace: string;
  env: NodeJS.ProcessEnv;
  dshProfile?: string;
  run(command: string, args: string[], cwd: string): Promise<string>;
  findExecutable(name: string): Promise<string | undefined>;
}

function checkVersion(host: string, mode: HostDoctorMode, scope: string, version: string | undefined): HostDoctorResult {
  if (!version) return { host, mode, scope, state: "not-installed", detail: "未安装 personal-bot。" };
  if (version === packageVersion) return { host, mode, scope, version, state: "ok", detail: "已对齐本机 CLI。" };
  const state = valid(version) && lt(version, packageVersion) ? "outdated" : "error";
  return { host, mode, scope, version, state, detail: `插件版本为 ${version}，本机 CLI 为 ${packageVersion}。` };
}

async function inspectPi(context: HostDoctorContext): Promise<HostDoctorResult> {
  const pi = context.env.PBOT_PI_COMMAND || await context.findExecutable("pi");
  if (!pi) return { host: "pi", mode: "npm", state: "missing-cli", scope: "local", detail: "未找到 pi 命令。" };
  const installation = await installedPiPackage(context.workspace, context.env);
  return checkVersion("pi", "npm", installation.scope, installation.version);
}

async function inspectDsh(context: HostDoctorContext): Promise<HostDoctorResult> {
  const profile = context.dshProfile || "pbot";
  const scope = `profile:${profile}`;
  const dsh = context.env.PBOT_DSH_COMMAND || await context.findExecutable("dsh");
  if (!dsh) return { host: "dsh", mode: "npm", state: "missing-cli", scope, detail: "未找到 dsh 命令。" };
  const raw = await context.run(dsh, ["plugin", "--profile", profile, "list", "personal-bot", "--json"], context.workspace);
  return checkVersion("dsh", "npm", scope, await readDshVersion(raw));
}

async function inspectAntigravity(context: HostDoctorContext): Promise<HostDoctorResult> {
  const agy = context.env.PBOT_AGY_COMMAND || await context.findExecutable("agy");
  if (!agy) return { host: "antigravity", mode: "npm", state: "missing-cli", scope: "project", detail: "未找到 agy 命令。" };
  const projectVersion = await readAntigravityManifestVersion(antigravityProjectPluginDir(context.workspace));
  if (await hasLegacyProjectAntigravityConfig(context.workspace, context.env)) {
    const version = projectVersion ?? await readAntigravityManifestVersion(antigravitySharedPluginDir(context.env));
    return {
      host: "antigravity",
      mode: "npm",
      scope: "project",
      ...(version ? { version } : {}),
      state: "outdated",
      detail: "项目 .agents/plugins.json 引用了工作区外路径（Antigravity 会拒绝加载），请运行 pbot upgrade 或 pbot install antigravity 迁移到 .agents/plugins/personal-bot。",
    };
  }
  if (projectVersion) {
    return checkVersion("antigravity", "npm", "project", projectVersion);
  }
  const userPlugin = await findUserAntigravityPlugin(context, agy);
  return checkVersion("antigravity", "npm", userPlugin ? "user" : "project", userPlugin?.version);
}

async function inspectClaude(context: HostDoctorContext): Promise<HostDoctorResult> {
  const claude = context.env.PBOT_CLAUDE_COMMAND || await context.findExecutable("claude");
  if (!claude) return { host: "claude", mode: "thin-shell", state: "missing-cli", scope: "project", detail: "未找到 claude 命令。" };
  const raw = await context.run(claude, ["plugin", "list", "--json"], context.workspace);
  const entry = selectClaudePlugin(parseClaudePluginList(raw, context.workspace));
  if (!entry) return { host: "claude", mode: "thin-shell", state: "not-installed", scope: "project", detail: "未安装 personal-bot。" };
  return checkVersion("claude", "thin-shell", entry.scope ?? "user", entry.version);
}

async function inspectCodex(context: HostDoctorContext): Promise<HostDoctorResult> {
  const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
  if (!codex) return { host: "codex", mode: "thin-shell", state: "missing-cli", scope: "project", detail: "未找到 codex 命令。" };
  const plugin = await installedCodexPlugin(context, codex);
  if (!plugin) return { host: "codex", mode: "thin-shell", state: "not-installed", scope: "project", detail: `未安装 ${codexPluginId}。` };
  const projectEnabled = (await readCodexPluginEnabled(codexProjectConfigPath(context.workspace))) === true;
  const userEnabledFile = await readCodexPluginEnabled(codexUserConfigPath(context.env));
  const userEnabled = userEnabledFile !== undefined ? userEnabledFile : plugin.enabled;
  if (!projectEnabled && !userEnabled) {
    return {
      host: "codex",
      mode: "thin-shell",
      state: "not-installed",
      scope: "project",
      detail: `当前工作区未启用 ${codexPluginId}（仅存在已停用的全局缓存）。`,
    };
  }
  const scope = projectEnabled ? "project" : "user";
  return checkVersion("codex", "thin-shell", scope, plugin.version);
}

async function inspectQoder(context: HostDoctorContext): Promise<HostDoctorResult> {
  const cli = context.env.PBOT_QODER_COMMAND || await context.findExecutable("qodercli") || await context.findExecutable("qoder");
  if (!cli) return { host: "qoder", mode: "thin-shell", state: "missing-cli", scope: "project", detail: "未找到 qodercli 命令。" };
  const plugin = await findQoderPlugin(context, cli);
  if (!plugin) return { host: "qoder", mode: "thin-shell", state: "not-installed", scope: "project", detail: `未安装 ${qoderPluginId}。` };
  if (plugin.id !== qoderPluginId) return { host: "qoder", mode: "thin-shell", state: "outdated", scope: plugin.scope, version: plugin.version, detail: localQoderDetail(plugin.scope) };
  return checkVersion("qoder", "thin-shell", plugin.scope, plugin.version);
}

export async function inspectAllHosts(context: HostDoctorContext): Promise<HostDoctorResult[]> {
  const checks: Array<{ host: string; mode: "npm" | "thin-shell"; run: () => Promise<HostDoctorResult> }> = [
    { host: "pi", mode: "npm", run: () => inspectPi(context) },
    { host: "dsh", mode: "npm", run: () => inspectDsh(context) },
    { host: "antigravity", mode: "npm", run: () => inspectAntigravity(context) },
    { host: "claude", mode: "thin-shell", run: () => inspectClaude(context) },
    { host: "codex", mode: "thin-shell", run: () => inspectCodex(context) },
    { host: "qoder", mode: "thin-shell", run: () => inspectQoder(context) },
  ];
  const results: HostDoctorResult[] = [];
  for (const check of checks) {
    try {
      results.push(await check.run());
    } catch (error) {
      results.push({
        host: check.host,
        mode: check.mode,
        state: "error",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}
