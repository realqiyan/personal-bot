import type { MessageSession } from "./message.js";
import type { WorkspaceSkillMeta } from "./workspace-mcp.js";

export type HostId = string;
export type PluginHostId = string;
export type WorkspaceRole = "coordinator" | "general-purpose";

export interface WorkspaceEnvironment {
  host: HostId;
  workspaceRoot: string;
  resourceRoot: string;
}

export interface WorkspaceContext {
  workspace: string;
  role: string;
  rootAgents: string;
  workspaceSkills: WorkspaceSkillMeta[];
  environment: WorkspaceEnvironment;
  text: string;
}

export type MessageCapture =
  | {
      kind: "input";
      sessionId: string;
      turnId?: string;
      text: string;
      /** Observation of the latest input while the native transcript is unavailable. */
      lastInputOnly?: boolean;
      timestamp?: string;
    }
  | {
      kind: "answer";
      sessionId: string;
      turnId?: string;
      userText?: string;
      assistantText: string;
      completed: boolean;
      isContinuation?: boolean;
      timestamp?: string;
    }
  | {
      kind: "session";
      session: MessageSession;
      /** Live hook time for the current turn. Omitted when importing past events. */
      observedAt?: string;
    };

export type HostEvent =
  | { kind: "ignore" }
  | { kind: "inject-context"; role: WorkspaceRole; localRoleOnly?: boolean; isSessionStart?: boolean; sessionId?: string; noticesOnly?: boolean; cwd: string; raw: unknown }
  | { kind: "record-message"; cwd: string; raw: unknown };

export interface PluginHostAdapter {
  readonly host: PluginHostId;
  readonly nativeRootAgents: boolean;
  readonly indexBundledSkills?: boolean;
  readonly nativeWorkspaceSkills?: boolean;
  readonly coordinatorPrompt?: string;
  readonly initCommandHint: string;
  readonly usage: string;
  readonly mcpClientRoots?: boolean;
  boundWorkspaceRoot?(): string | undefined;
  resolveRoot(cwd: string, rawPayload?: unknown): Promise<string | undefined>;
  parseEvent(payload: unknown): HostEvent;
  extractMessages?(event: Extract<HostEvent, { kind: "inject-context" | "record-message" }>): Promise<MessageCapture | undefined>;
  formatPass(payload: unknown): Record<string, unknown>;
  formatContext(event: Extract<HostEvent, { kind: "inject-context" }>, context: WorkspaceContext): Record<string, unknown>;
}
