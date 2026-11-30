import type { AcpCommands } from "./acp.js";

// Older 0.4 clients validate these four keys strictly. Keep init output readable by them.
export const initializedFeatureDefaults = { prompts: true, skills: true, mcp: true, history: true } as const;
export const workspaceFeatureDefaults = { ...initializedFeatureDefaults, workers: true } as const;
export type WorkspaceFeature = keyof typeof workspaceFeatureDefaults;
export type WorkspaceFeatures = Partial<Record<WorkspaceFeature, boolean>>;
export type ResolvedWorkspaceFeatures = Readonly<Record<WorkspaceFeature, boolean>>;

export const summaryConcurrency = { default: 3, max: 8 } as const;

export interface WorkspaceSummaryConfig {
  backend?: string;
  model?: string;
  thinking?: string;
  concurrency?: number;
}

export interface ResolvedWorkspaceSummaryConfig {
  readonly backend: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly concurrency: number;
}

export const historyLayouts = ["monthly", "flat"] as const;
export type HistoryLayout = typeof historyLayouts[number];

export interface WorkspaceHistoryConfig {
  layout?: HistoryLayout;
}

export interface ResolvedWorkspaceHistoryConfig {
  readonly layout: HistoryLayout;
}

export interface WorkspaceConfig {
  enabled?: boolean;
  features?: WorkspaceFeatures;
  acp?: AcpCommands;
  summary?: WorkspaceSummaryConfig;
  history?: WorkspaceHistoryConfig;
}

export interface WorkspaceConfiguration extends WorkspaceConfig {
  path: string;
  present: boolean;
  enabled: boolean;
  error?: string;
}
