import { object } from "../../../common/json.js";
import type { AcpHarnessAdapter } from "../../../model/acp.js";
import { adapterRequire } from "../executable.js";
import { createGenericAcpHarness } from "./generic.js";

/** Declarative standard ACP v1 presets requiring no host-specific adapter code. */
export const standardAcpPresets: readonly AcpHarnessAdapter[] = [
  createGenericAcpHarness("antigravity", {
    label: "Google Antigravity",
    aliases: ["agy"],
    defaultCommand: { command: "agy", args: ["acp"] },
    cli: "native",
    installHint: "安装 Google Antigravity CLI（agy）",
    configureHint: "运行 agy 完成登录与默认模型配置。",
    nativeRootAgents: true,
    nativeWorkspaceSkills: true,
  }),
  createGenericAcpHarness("qoder", {
    label: "Qoder CLI",
    aliases: ["qodercli", "qoder-cli"],
    nativeRootAgents: true,
    nativeWorkspaceSkills: true,
    defaultCommand: { command: "qodercli", args: ["--acp"] },
    cli: "native",
    installHint: "安装 Qoder CLI（qodercli）",
    configureHint: "运行 qodercli login 完成登录。",
  }),
  createGenericAcpHarness("codex", {
    label: "OpenAI Codex",
    isMissingSession(code, data, sessionId) {
      return code === -32603 && object(data) && data.details === `no rollout found for thread id ${sessionId}`;
    },
    aliases: ["openai-codex", "codex-cli"],
    defaultCommand: { command: "codex-acp", args: [] },
    cli: {
      command: "codex",
      envKey: "CODEX_PATH",
      bundledPath: (adapter, cwd) => adapterRequire(adapter, cwd).resolve("@openai/codex/bin/codex.js"),
    },
    installHint: "npm install -g @agentclientprotocol/codex-acp",
    configureHint: "在 Codex 中完成登录或 API 配置。",
    nativeRootAgents: true,
    nativeWorkspaceSkills: true,
  }),
];
