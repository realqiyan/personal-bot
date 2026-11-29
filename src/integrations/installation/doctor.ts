import { gte, valid } from "semver";
import { packageVersion, pluginVersion } from "../../common/version.js";
import type { HostDoctorResult } from "../../model/installation.js";
import { codexPluginId, legacyCodexDetail } from "./codex-plugin.js";
import { installedPiPackage } from "./pi-package.js";
import { findQoderPlugin, localQoderDetail, qoderPluginId } from "./qoder-plugin.js";
import { parseAntigravityPluginList } from "./upgraders/antigravity.js";
import { parseClaudePluginList, selectClaudePlugin } from "./upgraders/claude.js";
import { installedCodexPlugin } from "./upgraders/codex.js";
import { parseDshVersion } from "./upgraders/dsh.js";

export interface HostDoctorContext {
  workspace: string;
  env: NodeJS.ProcessEnv;
  dshProfile?: string;
  run(command: string, args: string[], cwd: string): Promise<string>;
  findExecutable(name: string): Promise<string | undefined>;
}

function checkNpmVersion(host: string, scope: string, version: string | undefined): HostDoctorResult {
  if (!version) return { host, mode: "npm", state: "not-installed", scope, detail: "未安装 personal-bot。" };
  if (gte(version, packageVersion)) {
    return { host, mode: "npm", state: "ok", scope, version, detail: `已对齐当前 CLI（${version}）。` };
  }
  return {
    host,
    mode: "npm",
    state: "outdated",
    scope,
    version,
    detail: `当前为 ${version}，低于本机 CLI ${packageVersion}，可运行 pbot upgrade。`,
  };
}

function checkShellVersion(host: string, scope: string, version: string | undefined): HostDoctorResult {
  if (!version || !valid(version)) {
    return { host, mode: "thin-shell", state: "not-installed", scope, detail: "未安装 personal-bot。" };
  }
  if (gte(version, pluginVersion)) {
    return {
      host,
      mode: "thin-shell",
      state: "ok",
      scope,
      version,
      detail: `薄壳 ${version}（共享本机 pbot ${packageVersion}）。`,
    };
  }
  return {
    host,
    mode: "thin-shell",
    state: "outdated",
    scope,
    version,
    detail: `薄壳 ${version} 低于要求 ${pluginVersion}，可运行 pbot upgrade。`,
  };
}

async function inspectPi(context: HostDoctorContext): Promise<HostDoctorResult> {
  const pi = context.env.PBOT_PI_COMMAND || await context.findExecutable("pi");
  if (!pi) return { host: "pi", mode: "npm", state: "missing-cli", scope: "user", detail: "未找到 pi 命令。" };
  const installation = await installedPiPackage(context.workspace, context.env);
  return checkNpmVersion("pi", installation.scope, installation.version);
}

async function inspectDsh(context: HostDoctorContext): Promise<HostDoctorResult> {
  const profile = context.dshProfile || "pbot";
  const scope = `profile:${profile}`;
  const dsh = context.env.PBOT_DSH_COMMAND || await context.findExecutable("dsh");
  if (!dsh) return { host: "dsh", mode: "npm", state: "missing-cli", scope, detail: "未找到 dsh 命令。" };
  const raw = await context.run(dsh, ["plugin", "--profile", profile, "list", "personal-bot", "--json"], context.workspace);
  return checkNpmVersion("dsh", scope, parseDshVersion(raw));
}

async function inspectAntigravity(context: HostDoctorContext): Promise<HostDoctorResult> {
  const agy = context.env.PBOT_AGY_COMMAND || await context.findExecutable("agy");
  if (!agy) return { host: "antigravity", mode: "npm", state: "missing-cli", scope: "user", detail: "未找到 agy 命令。" };
  const raw = await context.run(agy, ["plugin", "list", "--json"], context.workspace);
  const plugin = parseAntigravityPluginList(raw).find(item => item.name === "personal-bot");
  return checkNpmVersion("antigravity", "user", plugin?.version);
}

async function inspectClaude(context: HostDoctorContext): Promise<HostDoctorResult> {
  const claude = context.env.PBOT_CLAUDE_COMMAND || await context.findExecutable("claude");
  if (!claude) return { host: "claude", mode: "thin-shell", state: "missing-cli", scope: "user", detail: "未找到 claude 命令。" };
  const raw = await context.run(claude, ["plugin", "list", "--json"], context.workspace);
  const entry = selectClaudePlugin(parseClaudePluginList(raw, context.workspace));
  if (!entry) return { host: "claude", mode: "thin-shell", state: "not-installed", scope: "user", detail: "未安装 personal-bot。" };
  return checkShellVersion("claude", entry.scope ?? "user", entry.version);
}

async function inspectCodex(context: HostDoctorContext): Promise<HostDoctorResult> {
  const codex = context.env.PBOT_CODEX_COMMAND || await context.findExecutable("codex");
  if (!codex) return { host: "codex", mode: "thin-shell", state: "missing-cli", scope: "user", detail: "未找到 codex 命令。" };
  const plugin = await installedCodexPlugin(context, codex);
  if (!plugin) return { host: "codex", mode: "thin-shell", state: "not-installed", scope: "user", detail: `未安装 ${codexPluginId}。` };
  if (plugin.legacy) return { host: "codex", mode: "thin-shell", state: "outdated", scope: "user", version: plugin.version, detail: legacyCodexDetail };
  return checkShellVersion("codex", "user", plugin.version);
}

async function inspectQoder(context: HostDoctorContext): Promise<HostDoctorResult> {
  const cli = context.env.PBOT_QODER_COMMAND || await context.findExecutable("qodercli") || await context.findExecutable("qoder");
  if (!cli) return { host: "qoder", mode: "thin-shell", state: "missing-cli", scope: "user", detail: "未找到 qodercli 命令。" };
  const plugin = await findQoderPlugin(context, cli);
  if (!plugin) return { host: "qoder", mode: "thin-shell", state: "not-installed", scope: "user", detail: `未安装 ${qoderPluginId}。` };
  if (plugin.id !== qoderPluginId) return { host: "qoder", mode: "thin-shell", state: "outdated", scope: plugin.scope, version: plugin.version, detail: localQoderDetail(plugin.scope) };
  return checkShellVersion("qoder", plugin.scope, plugin.version);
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
