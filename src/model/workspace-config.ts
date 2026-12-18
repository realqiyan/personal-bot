import type { AcpCommands } from "./acp.js";

export const initializedFeatureDefaults = { prompts: true, skills: true, mcp: true, messages: true } as const;
export const workspaceFeatureDefaults = { ...initializedFeatureDefaults, workers: true, search: true } as const;
export type WorkspaceFeature = keyof typeof workspaceFeatureDefaults;
export type WorkspaceFeatures = Partial<Record<WorkspaceFeature, boolean>>;
export type ResolvedWorkspaceFeatures = Readonly<Record<WorkspaceFeature, boolean>>;

export const searchEngines = ["auto", "qmd", "rg"] as const;
export type SearchEnginePreference = typeof searchEngines[number];

export interface WorkspaceSearchConfig {
  engine?: SearchEnginePreference;
  qmdIndex?: string;
}

export interface ResolvedWorkspaceSearchConfig {
  readonly engine: SearchEnginePreference;
  readonly qmdIndex?: string;
}

export interface WorkspaceConfig {
  enabled?: boolean;
  features?: WorkspaceFeatures;
  acp?: AcpCommands;
  search?: WorkspaceSearchConfig;
}

export interface WorkspaceConfiguration extends WorkspaceConfig {
  path: string;
  present: boolean;
  enabled: boolean;
  error?: string;
}
