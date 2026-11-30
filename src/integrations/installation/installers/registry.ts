import { HostRegistry } from "../../host-registry.js";
import type { HostInstaller } from "../../../model/installation.js";
import { antigravityInstaller } from "./antigravity.js";
import { claudeInstaller } from "./claude.js";
import { codexInstaller } from "./codex.js";
import { dshInstaller } from "./dsh.js";
import { piInstaller } from "./pi.js";
import { qoderInstaller } from "./qoder.js";

/** Extensible registry of per-host plugin installers; core install orchestration never branches on host IDs. */
export class HostInstallerRegistry extends HostRegistry<HostInstaller> {
  constructor(initial: readonly HostInstaller[] = []) {
    super(initial, "宿主安装适配器标识无效。");
  }
}

export const hostInstallers = new HostInstallerRegistry([
  piInstaller,
  dshInstaller,
  claudeInstaller,
  antigravityInstaller,
  codexInstaller,
  qoderInstaller,
]);

export const registerHostInstaller = (installer: HostInstaller) => hostInstallers.register(installer);
export const getHostInstaller = (host: string) => hostInstallers.get(host);
export const listHostInstallers = () => hostInstallers.list();
