export type MessageHost = string;

export interface MessageExchange {
  entryIds: string[];
  /** Ordered user inputs for this exchange; empty when recording an assistant-only continuation. */
  inputs: string[];
  /** Event times aligned with inputs when the source provides individual timestamps. */
  inputTimes?: string[];
  /** Final assistant reply for this exchange; omitted while awaiting a reply. */
  assistant?: string;
  from: string;
  to: string;
  completed: boolean;
}

export interface MessageSession {
  sessionId: string;
  name: string;
  branches: MessageExchange[][];
  /** A partial observation follows this native entry, when it was archived. */
  parentEntryId?: string;
  /** Native branch through the parent, for archives without native IDs. Never persisted. */
  parentHistory?: readonly Pick<MessageExchange, "inputs" | "assistant">[];
  /** Earlier partial observations replaced along the same native branch or turn; never persisted. */
  supersededEntryIds?: string[];
  /** Ordered native inputs for reconciling provisional last-input observations; never persisted. */
  observedInputs?: { entryId: string; text: string }[];
}

export interface MessageIdentity {
  host: MessageHost;
  id: string;
  sessionId: string;
}

export interface MessageArchive extends MessageIdentity {
  name: string;
  /** One entry per archived exchange; array order does not describe a conversation. */
  exchanges: (MessageExchange & { id: string })[];
  /** Ordered paths observed in the native source. */
  branches: string[][];
}

export interface MessageMigrationItem {
  kind: "message";
  id: string;
  from: string;
  to: string;
}

export interface MessageMigrationConflict {
  kind: "message";
  from: string;
  to: string;
  reason: string;
}

export interface MessageMigrationReport {
  dryRun: boolean;
  moved: MessageMigrationItem[];
  skipped: MessageMigrationConflict[];
  errors: { path: string; error: string }[];
}

export interface MessageStatus {
  count: number;
  legacyCount: number;
  warnings: string[];
}

export const messagePageLimits = {
  search: { default: 20, max: 50 },
  read: { default: 12_000, max: 24_000 },
} as const;

export interface MessageQuery {
  host?: MessageHost;
  query?: string;
  sessionId?: string;
  from?: string;
  to?: string;
  offset?: number;
  limit?: number;
}
