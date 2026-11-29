import { eq, gte, valid } from "semver";
import { object } from "../../../common/json.js";
import type { HostUpgradeContext, HostUpgradeResult, HostUpgrader } from "../../../model/installation.js";

export function parseDshVersion(raw: string): string | undefined {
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
    const readVersion = async () => parseDshVersion(await context.run(dsh,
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
    if (!context.targetVersion) return { host: this.host, scope, state: "skipped", version: installedVersion, detail: "npm 目标版本不可用。" };
    if (gte(installedVersion, context.targetVersion)) {
      return {
        host: this.host,
        state: "up-to-date",
        previousVersion: installedVersion,
        version: installedVersion,
        scope,
        detail: "已是最新版本。",
      };
    }
    try {
      await context.run(dsh, ["plugin", "--profile", profile, "update", `personal-bot@${context.targetVersion}`], context.workspace);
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
    if (!version || !eq(version, context.targetVersion)) {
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
