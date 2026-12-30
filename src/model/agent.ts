import type {
  AcpBackend,
  AcpCommand,
  AcpConfigValues,
  AcpElicitationAction,
  AcpElicitationContent,
  AcpModelSelection,
  AcpPermissionPolicy,
  AcpSessionReference,
  AcpStartOptions,
  WorkerOptionSources,
} from "./acp.js";

export type AgentOptions = AcpStartOptions;
export interface AgentStartOptions extends AgentOptions {
  backend: AcpBackend;
  message?: string;
  files?: string[];
  templateId?: string;
  optionSources?: WorkerOptionSources;
}
export interface AgentOwner { sessionId: string; leaf: string | null; branch: string[] }
export interface AgentDescriptor {
  agentId: string;
  release: string;
  workspace: string;
  parentSessionId: string;
  options: AgentOptions;
  templateId?: string;
  optionSources?: WorkerOptionSources;
}
export type AgentSessionReference = AcpSessionReference;
export interface AgentAcpConfig extends AcpCommand {
  backend: AcpBackend;
  permission?: AcpPermissionPolicy;
}
export interface AgentWorkerRecord {
  ownerWorkspace?: string;
  agentId: string;
  release: string;
  workspace: string;
  parentSessionId: string;
  generation: string;
  sequence: number;
  latestRequestId?: string;
  stop: boolean;
  startedAt: number;
  pid?: number;
  acp: AgentAcpConfig;
  options?: AgentOptions;
  defaults?: AcpConfigValues;
  templateId?: string;
  optionSources?: WorkerOptionSources;
}
export const messageDeliveries = ["steer", "followUp"] as const;
export const cycleStates = ["running", "completed", "failed", "cancelled", "interrupted"] as const;
export const agentStates = ["starting", "busy", "idle", "stopping", "stopped", "error"] as const;

export interface AgentMessage {
  requestId: string;
  generation: string;
  sequence: number;
  message: string;
  delivery: typeof messageDeliveries[number];
  files: string[];
}
export interface AgentCycle {
  cycleId: string;
  generation: string;
  startedAt: number;
  finishedAt?: number;
  state: typeof cycleStates[number];
  requestIds: string[];
  error?: string;
}
export interface AgentStatus {
  generation: string;
  state: typeof agentStates[number];
  activity: string;
  updatedAt: number;
  sessionId?: string | null;
  capabilities?: { resume: boolean; load: boolean; close: boolean };
  selection?: AcpModelSelection;
  activeRequestId?: string;
  accepted?: string[];
  cycle?: AgentCycle;
  error?: string;
}
export const workerReportPageSize = 16_000;

export interface AgentOutput {
  selection?: AcpModelSelection;
  context?: "resumed" | "rebuilt";
  cycleId: string;
  generation: string;
  startedAt: number;
  finishedAt: number;
  state: Exclude<AgentCycle["state"], "running">;
  requestIds: string[];
  text: string;
  error?: string;
}
export interface AgentView extends AgentDescriptor {
  startedAt: number;
  sequence: number;
  generation: string;
  state: AgentStatus["state"];
  activity: string;
  alive: boolean;
  backend: AcpBackend;
  transport: "acp";
  selection?: AcpModelSelection;
  capabilities: { steer: boolean; resume: boolean; transcript: boolean };
  cycle?: AgentCycle;
  error?: string;
  owned: boolean;
  pendingRequests?: AgentPendingRequest[];
}
export type AgentPendingRequest =
  | { requestId: string; kind: "permission"; description: string; options: { optionId: string; name: string; kind: string }[] }
  | { requestId: string; kind: "form"; message: string; schema: Record<string, unknown> }
  | { requestId: string; kind: "url"; message: string; url: string };
export interface AgentResponseInput {
  requestId: string;
  action: "select" | AcpElicitationAction;
  optionId?: string;
  content?: AcpElicitationContent;
}

export interface AgentHost {
  available(backend: AcpBackend): void;
  filterOptions?(backend: AcpBackend, options: AgentOptions): AgentOptions;
  prepare(backend: AcpBackend, options: AgentOptions, configRoot: string): AcpSessionReference;
  alive(id: string): boolean;
  /** The worker may have exited before its ACP peer. The group still needs cleanup. */
  hasProcessGroup(id: string): boolean;
  /** Called under the control lock. Publish the child PID before the lock is released. */
  launch(value: AgentDescriptor, directory: string, generation: string): void;
  release(id: string, generation: string): void | Promise<void>;
}
