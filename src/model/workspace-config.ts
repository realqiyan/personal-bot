import type { AcpCommands } from "./acp.js";

export const initializedFeatureDefaults = { prompts: true, skills: true, mcp: true, messages: true } as const;
export const workspaceFeatureDefaults = { ...initializedFeatureDefaults, workers: true, search: true } as const;
export type WorkspaceFeature = keyof typeof workspaceFeatureDefaults;
export type WorkspaceFeatures = Partial<Record<WorkspaceFeature, boolean>>;
export type ResolvedWorkspaceFeatures = Readonly<Record<WorkspaceFeature, boolean>>;

export const searchDefaults = {
  engine: "auto",
  extensions: ["md", "markdown", "mdx", "txt", "rst", "adoc", "asciidoc", "org"],
  exclude: ["scratch"],
  refreshOnStart: false,
  localUrl: "http://127.0.0.1:11434/v1",
  localModel: "qwen3-embedding:4b",
} as const;

export const searchEngines = ["auto", "lexical"] as const;
export type SearchEnginePreference = typeof searchEngines[number];

export interface WorkspaceEmbeddingConfig {
  /** OpenAI-compatible embeddings API base URL (e.g. http://127.0.0.1:11434/v1). */
  url: string;
  /** Embedding model identifier (e.g. qwen3-embedding:4b). */
  model: string;
  /** Optional Bearer API key or ${ENV_VAR} template. */
  apiKey?: string;
}

export interface WorkspaceSearchConfig {
  engine?: SearchEnginePreference;
  extensions?: string[];
  include?: string[];
  exclude?: string[];
  refreshOnStart?: boolean;
  embedding?: WorkspaceEmbeddingConfig;
}

export interface ResolvedWorkspaceSearchConfig {
  readonly engine: SearchEnginePreference;
  readonly extensions: readonly string[];
  readonly include?: readonly string[];
  readonly exclude: readonly string[];
  readonly refreshOnStart: boolean;
  readonly embedding?: Readonly<WorkspaceEmbeddingConfig>;
}

export const defaultWorkerBackend = "@host";

export interface WorkspaceWorkerConfig {
  defaultBackend?: string;
  defaultModel?: string;
  defaultThinking?: string;
  defaultContextWindow?: number;
}

export interface WorkspaceConfig {
  enabled?: boolean;
  features?: WorkspaceFeatures;
  acp?: AcpCommands;
  workers?: WorkspaceWorkerConfig;
  search?: WorkspaceSearchConfig;
}

export interface WorkspaceConfiguration extends WorkspaceConfig {
  path: string;
  present: boolean;
  enabled: boolean;
  error?: string;
}
