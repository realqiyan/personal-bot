import { lt, valid } from "semver";
import type { HostUpgradeResult } from "../../model/installation.js";

/** An upgrade can proceed from an older or unknown version. Never downgrade an installed plugin. */
export function checkInstalledVersion(host: string, scope: string, version: string | undefined,
  targetVersion: string, force = false): HostUpgradeResult | undefined {
  if (!version || !valid(version) || lt(version, targetVersion)) return undefined;
  const result = { host, scope, previousVersion: version, version };
  if (version !== targetVersion) {
    return { ...result, state: "failed", detail: `已安装 ${version}，升级目标为 ${targetVersion}。` };
  }
  if (!force) return { ...result, state: "up-to-date", detail: `已是目标版本 ${version}。` };
  return undefined;
}

export function marketplaceUpdate(host: string, scope: string, previousVersion: string | undefined,
  version: string | undefined, targetVersion: string, nextStep: string, refreshed = false): HostUpgradeResult {
  if (!version || !valid(version)) throw new Error(`无法确认 ${host} 在 ${scope} 作用域的市场安装版本。`);
  const result = { host, scope, version, ...(previousVersion ? { previousVersion } : {}) };
  if (version !== targetVersion) {
    return { ...result, state: "failed", detail: `市场更新后安装的是 ${version}，目标版本为 ${targetVersion}。` };
  }
  if (version === previousVersion && refreshed) {
    return { ...result, state: "updated", detail: `已刷新本地开发插件 ${version}。`, nextStep };
  }
  return version === previousVersion
    ? { ...result, state: "up-to-date", detail: `已是市场版本 ${version}。` }
    : { ...result, state: "updated", detail: `已从原市场更新到 ${version}。`, nextStep };
}
