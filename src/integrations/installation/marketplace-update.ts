import { lt, valid } from "semver";
import type { HostUpgradeResult } from "../../model/installation.js";

export function marketplaceUpdate(host: string, scope: string, previousVersion: string | undefined,
  version: string | undefined, requiredVersion: string, nextStep: string): HostUpgradeResult {
  if (!version || !valid(version)) throw new Error(`无法确认 ${host} 在 ${scope} 作用域的市场安装版本。`);
  const result = { host, scope, version, ...(previousVersion ? { previousVersion } : {}) };
  if (lt(version, requiredVersion)) {
    return { ...result, state: "skipped", detail: `市场提供 ${version}，最低要求为 ${requiredVersion}。` };
  }
  return version === previousVersion
    ? { ...result, state: "up-to-date", detail: `已是市场版本 ${version}。` }
    : { ...result, state: "updated", detail: `已从原市场更新到 ${version}。`, nextStep };
}
