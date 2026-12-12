import { join } from "node:path";
import type { AcpHarnessAdapter } from "../../../model/acp.js";
import { acpExecutable } from "../executable.js";
import { defaultPrepareLaunch } from "./generic.js";

function managedPiEnv(env: NodeJS.ProcessEnv, packageRoot: string) {
  return {
    ...env,
    PBOT_ACP_PI_COMMAND: env.PI_ACP_PI_COMMAND || acpExecutable("pi", "pi"),
    PI_ACP_PI_COMMAND: join(packageRoot, "bin/pbot-pi-acp.mjs"),
  };
}

export const piAcpHarness: AcpHarnessAdapter = {
  id: "pi",
  label: "Pi",
  defaultCommand: { command: "pi-acp", args: [] },
  cli: { command: "pi", envKey: "PI_ACP_PI_COMMAND" },
  installHint: "npm install -g pi-acp",
  configureHint: "Pi 也需已安装；运行 pi 完成登录和默认模型配置。",
  exactAnswer: true,
  nativeRootAgents: true,
  nativeWorkspaceSkills: true,
  nativeWorkspaceMcp: true,
  filterStartOptions: options => ({ ...options }),
  prepareLaunch(context) {
    const base = defaultPrepareLaunch(context);
    return { ...base, env: managedPiEnv(base.env, context.packageRoot) };
  },
  prepareSummaryEnv(env, packageRoot) {
    return { ...managedPiEnv(env, packageRoot), PBOT_SUMMARY_WORKER: "1", PI_OFFLINE: "1" };
  },
  parseModelValue(value) {
    const separator = value.indexOf("/");
    if (separator > 0) return { provider: value.slice(0, separator), model: value.slice(separator + 1) };
    return { model: value };
  },
  formatModelQuery(model, provider) {
    return provider ? provider + "/" + model : undefined;
  },
};
