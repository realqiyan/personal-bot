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
export interface AcpModelSelection extends AcpStartOptions { resolvedModel?: string }
export interface AcpChoice { value: string; name: string; description?: string }
export interface AcpModelsResult {
  backend: AcpBackend;
  models: AcpChoice[];
  thinking: AcpChoice[];
  currentModel?: string;
  currentThinking?: string;
  contextWindows?: number[];
  currentContextWindow?: number;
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

/** Applying the model first lets the peer refresh its dependent choices. */
export const workerOptionKeys = ["model", "thinking", "contextWindow"] as const;
export interface WorkerOptions {
  model?: string;
  thinking?: string;
  contextWindow?: number;
}

/** Exact select values, including provider-qualified IDs and native defaults such as "auto". */
export type AcpConfigValues = Partial<Record<keyof WorkerOptions, string>>;
export type WorkerOptionSources = Partial<Record<keyof WorkerOptions, "template" | "workspace">>;

export interface AcpStartOptions extends WorkerOptions {
  provider?: string;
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
  /** The member extension mounts pbot when the harness does not forward ACP mcpServers. */
  readonly mountsPbotMcp?: boolean;
  readonly customNotificationMethod?: string;
  filterStartOptions?(options: AcpStartOptions): AcpStartOptions;
  validateStartOptions?(options: AcpStartOptions): void;
  prepareLaunch?(context: AcpLaunchContext): Promise<AcpPreparedLaunch> | AcpPreparedLaunch;
  /** Match a harness-specific missing-session response only for the exact ID being restored. */
  isMissingSession?(code: number, data: unknown, sessionId: string): boolean;
  parseModelValue?(value: string): { provider?: string; model: string };
  formatModelQuery?(model: string, provider?: string): string | undefined;
  parseCustomNotification?(params: unknown, sessionId: string): { resolvedModel?: string } | undefined;
}
