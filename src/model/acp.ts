export const mcpWorkerToolNames = [
  "worker_create",
  "worker_close",
  "worker_send",
  "worker_reply",
  "worker_result",
  "worker_discover",
] as const;
export type McpWorkerToolName = typeof mcpWorkerToolNames[number];
export function isCoordinatorTool(name: string): boolean {
  const bare = name.replace(/^mcp__pbot__/, "");
  return bare === "workspace_search" || bare === "workspace_thread" ||
    bare === "pbot_worker" || (mcpWorkerToolNames as readonly string[]).includes(bare);
}

export type AcpBackend = string;
export interface AcpCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}
/** Native ACP servers are the CLI. Bridges run a separate CLI selected through an environment variable. */
export type AcpCli = "native" | {
  readonly command: string;
  readonly envKey: string;
  /** Diagnostic lookup only. The adapter owns the bundled fallback. */
  bundledPath?(adapter: AcpCommand, cwd: string): string | undefined;
};
/** ask: forward target permission requests to the parent session; allow/deny: answer them automatically. */
export const acpPermissionPolicies = ["ask", "allow", "deny"] as const;
export type AcpPermissionPolicy = typeof acpPermissionPolicies[number];
/** Workspace `acp.<name>` entry; omitting `command` keeps a registered harness's default command. */
export interface AcpHarnessConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  permission?: AcpPermissionPolicy;
}
export type AcpCommands = Record<string, AcpHarnessConfig>;
export interface AcpSessionReference extends AcpCommand {
  host: "acp";
  backend: AcpBackend;
  sessionId: string | null;
  permission?: AcpPermissionPolicy;
  capabilities?: { resume: boolean; load: boolean; close: boolean };
}
export interface AcpModelSelection { provider?: string; model?: string; resolvedModel?: string; thinking?: string }
export interface AcpChoice { value: string; name: string; description?: string }
export interface AcpModelsResult {
  backend: AcpBackend;
  models: AcpChoice[];
  thinking: AcpChoice[];
  currentModel?: string;
  currentThinking?: string;
  selection: AcpModelSelection;
}
export interface AcpInput { generation: string; requestId: string }
export const acpAnswerStates = ["completed", "failed", "cancelled"] as const;
export interface AcpAnswer extends AcpInput {
  answer: string;
  state: typeof acpAnswerStates[number];
  error?: string;
}
export const acpElicitationActions = ["accept", "decline", "cancel"] as const;
export type AcpElicitationAction = typeof acpElicitationActions[number];
export type AcpElicitationValue = string | number | boolean | string[];
export function isAcpElicitationValue(value: unknown): value is AcpElicitationValue {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
    || (Array.isArray(value) && value.every(item => typeof item === "string"));
}

export type AcpElicitationContent = Record<string, AcpElicitationValue>;
export type AcpInteraction = { cycleId?: string } & (
  | {
    generation: string;
    requestId: string;
    kind: "permission";
    description: string;
    options: { optionId: string; name: string; kind: string }[];
  }
  | {
    generation: string;
    requestId: string;
    kind: "form";
    message: string;
    schema: Record<string, unknown>;
  }
  | {
    generation: string;
    requestId: string;
    kind: "url";
    message: string;
    url: string;
  });
export type AcpInteractionReply =
  | { generation: string; requestId: string; kind: "permission"; optionId: string | null }
  | { generation: string; requestId: string; kind: "form"; action: AcpElicitationAction; content?: AcpElicitationContent }
  | { generation: string; requestId: string; kind: "url"; action: AcpElicitationAction };

export interface AcpStartOptions {
  provider?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  noExtensions?: boolean;
  noSkills?: boolean;
  noPromptTemplates?: boolean;
  noContextFiles?: boolean;
}

export interface AcpLaunchContext {
  readonly reference: AcpSessionReference;
  readonly workspace: string;
  readonly directory: string;
  readonly packageRoot: string;
  readonly options: AcpStartOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly features?: { readonly prompts: boolean; readonly skills: boolean; readonly mcp: boolean };
}

export interface AcpPreparedLaunch {
  readonly command: AcpSessionReference;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionMeta?: Record<string, unknown>;
  readonly defaultThinking?: string;
}

/** Narrow adapter isolating harness-specific ACP conventions from the generic runtime. */
export interface AcpHarnessAdapter {
  readonly id: AcpBackend;
  /** Product name users say in conversation, e.g. "Claude Code". */
  readonly label?: string;
  /** Alternative backend names accepted from callers; configured custom names take precedence. */
  readonly aliases?: readonly string[];
  readonly defaultCommand?: AcpCommand;
  readonly cli?: AcpCli;
  readonly installHint?: string;
  readonly configureHint?: string;
  readonly exactAnswer?: boolean;
  readonly eagerSessionId?: boolean;
  readonly requireSystemPrompt?: boolean;
  readonly nativeRootAgents?: boolean;
  readonly nativeWorkspaceSkills?: boolean;
  readonly nativeWorkspaceMcp?: boolean;
  readonly customNotificationMethod?: string;
  filterStartOptions?(options: AcpStartOptions): AcpStartOptions;
  validateStartOptions?(options: AcpStartOptions): void;
  prepareLaunch?(context: AcpLaunchContext): Promise<AcpPreparedLaunch> | AcpPreparedLaunch;
  prepareSummaryEnv?(env: NodeJS.ProcessEnv, packageRoot: string): NodeJS.ProcessEnv;
  parseModelValue?(value: string): { provider?: string; model: string };
  formatModelQuery?(model: string, provider?: string): string | undefined;
  parseCustomNotification?(params: unknown, sessionId: string): { resolvedModel?: string } | undefined;
}
