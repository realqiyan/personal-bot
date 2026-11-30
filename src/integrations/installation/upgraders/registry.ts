import { HostRegistry } from "../../host-registry.js";
import type { HostUpgrader } from "../../../model/installation.js";
import { antigravityUpgrader } from "./antigravity.js";
import { claudeUpgrader } from "./claude.js";
import { codexUpgrader } from "./codex.js";
import { dshUpgrader } from "./dsh.js";
import { piUpgrader } from "./pi.js";
import { qoderUpgrader } from "./qoder.js";

/** Extensible registry of per-host plugin upgraders; core upgrade orchestration never branches on host IDs. */
export class HostUpgraderRegistry extends HostRegistry<HostUpgrader> {
  constructor(initial: readonly HostUpgrader[] = []) {
    super(initial, "宿主升级适配器标识无效。");
  }
}

export const hostUpgraders = new HostUpgraderRegistry([
  piUpgrader,
  claudeUpgrader,
  antigravityUpgrader,
  codexUpgrader,
  qoderUpgrader,
  dshUpgrader,
]);

export const registerHostUpgrader = (upgrader: HostUpgrader) => hostUpgraders.register(upgrader);
export const getHostUpgrader = (host: string) => hostUpgraders.get(host);
export const listHostUpgraders = () => hostUpgraders.list();
