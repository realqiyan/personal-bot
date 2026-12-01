import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";
import { checkInstalledVersion } from "../upgrade-version.js";

export async function readDshVersion(raw: string): Promise<string | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed: unknown = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!object(item)) continue;
    const deps = item.dependencies;
    if (!object(deps)) continue;
    const pkg = deps["personal-bot"];
    if (object(pkg) && typeof pkg.version === "string" && valid(pkg.version)) return pkg.version;
    if (object(pkg) && typeof pkg.version === "string" && pkg.version.startsWith("file:") &&
      typeof pkg.path === "string" && isAbsolute(pkg.path)) {
      const installed: unknown = JSON.parse(await readFile(join(pkg.path, "package.json"), "utf8"));
      if (object(installed) && installed.name === "personal-bot" && typeof installed.version === "string" && valid(installed.version)) {
        return installed.version;
      }
      throw new Error("无法确认 dsh 本地 personal-bot 包的版本。");
    }
  }
  return undefined;
}

export const dshUpgrader: HostUpgrader = {
  host: "dsh",
  async upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult> {
    const profile = context.options.dshProfile || "pbot";
    const scope = `profile:${profile}`;
    const dsh = context.env.PBOT_DSH_COMMAND || await context.findExecutable("dsh");
    if (!dsh) {
      return {
        host: this.host,
        state: "skipped",
        scope,
        detail: "未找到 dsh CLI（dsh），已跳过。",
      };
    }
    const readVersion = async () => readDshVersion(await context.run(dsh,
      ["plugin", "--profile", profile, "list", "personal-bot", "--json"], context.workspace));
    let installedVersion: string | undefined;
    try {
      installedVersion = await readVersion();
    } catch (error) {
      return {
        host: this.host,
        state: "failed",
        scope,
        detail: `查询 dsh profile "${profile}" 插件列表失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!installedVersion) {
      return {
        host: this.host,
        state: "skipped",
        scope,
        detail: `dsh profile "${profile}" 中未安装 personal-bot，已跳过。`,
      };
    }
    const current = checkInstalledVersion(this.host, scope, installedVersion, context.targetVersion,
      Boolean(context.developmentPackage && context.forcePlugins));
    if (current) return current;
    try {
      const operation = context.developmentPackage ? ["add", "file:" + context.developmentPackage] : ["update", `personal-bot@${context.targetVersion}`];
      await context.run(dsh, ["plugin", "--profile", profile, ...operation], context.workspace);
    } catch (error) {
      return {
        host: this.host,
        state: "failed",
        previousVersion: installedVersion,
        scope,
        detail: `${error instanceof Error ? error.message : String(error)}（提示：更新 dsh 插件前需先停止对应 profile 的 dsh 服务）`,
      };
    }
    const version = await readVersion();
    if (version !== context.targetVersion) {
      return {
        host: this.host, state: "failed", previousVersion: installedVersion, scope, ...(version ? { version } : {}),
        detail: `dsh profile "${profile}" 中的实际版本为 ${version ?? "未安装"}，目标版本为 ${context.targetVersion}。`,
      };
    }
    return {
      host: this.host,
      state: "updated",
      previousVersion: installedVersion,
      version,
      scope,
      detail: `已更新 dsh profile "${profile}" 中的 personal-bot。`,
      nextStep: `重新启动 dsh --profile ${profile} 使新版本生效。`,
    };
  },
};
