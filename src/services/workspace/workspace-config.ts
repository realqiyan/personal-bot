import { readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { object } from "../../common/json.js";
import { acpPermissionPolicies } from "../../model/acp.js";
import {
  defaultWorkerBackend,
  initializedFeatureDefaults,
  searchEngines,
  searchDefaults,
  workspaceFeatureDefaults,
} from "../../model/workspace-config.js";
import { isAcpBackend, isOneOf, isPositiveInteger, requireThat, validEmbeddingUrl } from "../../common/validation.js";
import { readJsonFile, updateJsonFile, writeJsonFile } from "../../storage/atomic-json.js";
import type {
  ResolvedWorkspaceFeatures,
  ResolvedWorkspaceSearchConfig,
  WorkspaceConfig,
  WorkspaceConfiguration,
  WorkspaceFeature,
  WorkspaceFeatures,
  WorkspaceSearchConfig,
} from "../../model/workspace-config.js";

const featureKeys = Object.keys(workspaceFeatureDefaults) as WorkspaceFeature[];
const legacyFeatureKeys = new Set(["history"]);
const searchKeys = ["engine", "embedding", "refreshOnStart", "extensions", "include", "exclude"] as const;
const embeddingKeys = ["url", "model", "apiKey"] as const;

function normalizeSearchPath(entry: unknown): string | undefined {
  if (typeof entry !== "string" || /[\0\r\n\\]/.test(entry)) return undefined;
  const trimmed = entry.trim();
  if (!trimmed || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) return undefined;
  const parts = trimmed.split("/").filter(part => part && part !== ".");
  if (!parts.length || parts.some(part => part === "..")) return undefined;
  return parts.join("/");
}

function normalizeFeatures(raw: Record<string, unknown>): WorkspaceFeatures {
  const normalized: WorkspaceFeatures = {};
  for (const key of featureKeys) {
    if (typeof raw[key] === "boolean") normalized[key] = raw[key] as boolean;
  }
  // 0.4 compatibility: only an explicit `history: false` turns off messages when `messages` is unset.
  if (normalized.messages === undefined && raw.history === false) {
    normalized.messages = false;
  }
  return normalized;
}

function parseConfig(content: string) {
  let value: unknown;
  try { value = JSON.parse(content); }
  catch { throw new Error("配置文件不是有效的 JSON。"); }
  return config(value);
}

function config(value: unknown): Record<string, unknown> {
  if (!object(value) || value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error("配置必须是 JSON 对象，enabled 必须是布尔值。");
  }
  if (value.features !== undefined) {
    if (!object(value.features) ||
      Object.entries(value.features).some(([key, entry]) =>
        (!Object.hasOwn(workspaceFeatureDefaults, key) && !legacyFeatureKeys.has(key)) ||
        (entry !== undefined && typeof entry !== "boolean"))) {
      throw new Error(`features 必须是 JSON 对象，仅支持 ${featureKeys.join("、")} 布尔开关。`);
    }
  }
  if (value.workers !== undefined) {
    const workers = value.workers;
    requireThat(object(workers), "workers 必须是 JSON 对象。");
    for (const [key, setting] of Object.entries(workers)) {
      if (key === "defaultBackend") {
        requireThat(setting === defaultWorkerBackend || isAcpBackend(setting), "workers.defaultBackend 必须是 @host 或 ACP 后端 ID。");
      } else if (key === "defaultContextWindow") {
        requireThat(isPositiveInteger(setting), "workers.defaultContextWindow 必须是正整数。");
      } else {
        requireThat(key === "defaultModel" || key === "defaultThinking", "未知的 workers 设置 " + key);
        requireThat(typeof setting === "string" && setting.trim() && !setting.includes("\0"), `workers.${key} 必须是非空字符串。`);
      }
    }
  }
  if (value.acp !== undefined) {
    if (!object(value.acp) || Object.keys(value.acp).some(key => !isAcpBackend(key))) {
      throw new Error("acp 键名必须为小写字母、数字和连字符（1–64 字符）。");
    }
    for (const command of Object.values(value.acp)) {
      // Without command, an entry keeps the registered default command and only sets env or permission.
      const launch = !object(command) ? false : command.command === undefined
        ? command.args === undefined
        : typeof command.command === "string" && command.command.trim() && !command.command.includes("\0") &&
          (command.args === undefined || (Array.isArray(command.args) && command.args.every(arg => typeof arg === "string" && !arg.includes("\0"))));
      if (!object(command) || !launch ||
        (command.env !== undefined && (!object(command.env) || Object.entries(command.env).some(([k, v]) => !k || k.includes("\0") || typeof v !== "string" || v.includes("\0")))) ||
        (command.permission !== undefined && !isOneOf(command.permission, acpPermissionPolicies)) ||
        Object.keys(command).some(key => !["command", "args", "env", "permission"].includes(key))) {
        throw new Error("ACP 配置需要 command（内置目标可省略）及可选 args 字符串数组、env 字符串映射、permission（ask、allow 或 deny）。");
      }
    }
  }
  if (value.search !== undefined) {
    if (object(value.search) && ("qmdIndex" in value.search || value.search.engine === "rg" || value.search.engine === "qmd")) {
      throw new Error("请删除 search.qmdIndex，将 search.engine 的 rg 改为 lexical、qmd 改为 auto。语义检索需另配 search.embedding。");
    }
    if (!object(value.search) || Object.keys(value.search).some(key => !(searchKeys as readonly string[]).includes(key))) {
      throw new Error("search 必须是 JSON 对象，仅支持 engine、embedding、refreshOnStart、extensions、include、exclude。");
    }
    if (value.search.engine !== undefined && !isOneOf(value.search.engine, searchEngines)) {
      throw new Error('search.engine 必须是 "auto" 或 "lexical"。');
    }
    const extensions = value.search.extensions;
    if (extensions !== undefined && (!Array.isArray(extensions) ||
      !extensions.every(ext => typeof ext === "string" && /^\.?[a-z0-9][a-z0-9_+-]*$/i.test(ext)))) {
      throw new Error("search.extensions 必须是文件扩展名数组，例如 [\"md\", \"txt\", \"js\"]。");
    }
    for (const key of ["include", "exclude"] as const) {
      const paths = value.search[key];
      if (paths !== undefined && (!Array.isArray(paths) || !paths.every(entry => normalizeSearchPath(entry) !== undefined))) {
        throw new Error(`search.${key} 必须是工作区相对路径数组，例如 ["docs", "projects/notes"]。`);
      }
    }
    if (value.search.refreshOnStart !== undefined && typeof value.search.refreshOnStart !== "boolean") {
      throw new Error("search.refreshOnStart 必须是布尔值。");
    }
    if (value.search.embedding !== undefined) {
      const emb = value.search.embedding;
      if (!object(emb) || Object.keys(emb).some(key => !(embeddingKeys as readonly string[]).includes(key))) {
        throw new Error("search.embedding 必须是 JSON 对象，仅支持 url、model、apiKey。");
      }
      if (!validEmbeddingUrl(emb.url)) {
        throw new Error("search.embedding.url 需要不含凭据、查询参数和片段的 HTTP 或 HTTPS 地址。");
      }
      if (typeof emb.model !== "string" || !emb.model.trim() || emb.model.includes("\0")) {
        throw new Error("search.embedding.model 必须是非空字符串。");
      }
      if (emb.apiKey !== undefined && (typeof emb.apiKey !== "string" || emb.apiKey.includes("\0"))) {
        throw new Error("search.embedding.apiKey 必须是字符串。");
      }
    }
  }
  return value;
}

export function workspaceFeatures(configuration?: Partial<Pick<WorkspaceConfiguration, "enabled" | "features">> | WorkspaceFeatures): ResolvedWorkspaceFeatures {
  const active = !(configuration && "enabled" in configuration && configuration.enabled === false);
  const raw = configuration && ("enabled" in configuration || "features" in configuration)
    ? configuration.features
    : configuration as WorkspaceFeatures | undefined;
  const result: Record<WorkspaceFeature, boolean> = { ...workspaceFeatureDefaults };
  for (const key of featureKeys) result[key] = active && (raw?.[key] ?? result[key]);
  return result;
}

export function workspaceUnavailableMessage(root: string, config: WorkspaceConfiguration): string {
  return config.error ? `工作区 ${root} 的 Personal Bot 设置无法加载。` : `工作区 ${root} 未启用 Personal Bot。`;
}

export function workersDisabledMessage(root: string): string {
  return `工作区 ${root} 已停用助手委派。`;
}

export function requireWorkspaceWorkers(config: WorkspaceConfiguration, root: string) {
  requireThat(config.enabled, workspaceUnavailableMessage(root, config));
  requireThat(workspaceFeatures(config).workers, workersDisabledMessage(root));
}

export function workspaceSearchConfig(
  configuration?: Pick<WorkspaceConfiguration, "search"> | WorkspaceSearchConfig,
): ResolvedWorkspaceSearchConfig {
  const raw: WorkspaceSearchConfig | undefined = configuration && "search" in configuration
    ? configuration.search
    : configuration as WorkspaceSearchConfig | undefined;
  const emb = raw?.embedding;
  const include = raw?.include ? [...new Set(raw.include.map(entry => normalizeSearchPath(entry)!))] : undefined;
  const exclude = raw?.exclude
    ? [...new Set(raw.exclude.map(entry => normalizeSearchPath(entry)!))]
    : searchDefaults.exclude;
  return {
    engine: raw?.engine ?? searchDefaults.engine,
    extensions: raw?.extensions
      ? [...new Set(raw.extensions.map(ext => ext.replace(/^\./, "").toLowerCase()))]
      : searchDefaults.extensions,
    ...(include !== undefined ? { include } : {}),
    exclude,
    refreshOnStart: raw?.refreshOnStart ?? searchDefaults.refreshOnStart,
    ...(emb
      ? {
        embedding: {
          url: emb.url.trim(),
          model: emb.model.trim(),
          ...(emb.apiKey !== undefined && emb.apiKey.trim() ? { apiKey: emb.apiKey.trim() } : {}),
        },
      }
      : {}),
  };
}

export function shouldRefreshSearch(config: WorkspaceConfiguration): boolean {
  const search = workspaceSearchConfig(config);
  return config.enabled && workspaceFeatures(config).search && search.refreshOnStart &&
    search.engine === "auto" && !!search.embedding;
}

export function workspaceConfigPath(root: string): string {
  return join(root, ".pbot", "config.json");
}

/** Synchronous read of search settings; defaults to auto engine with no remote embedding configured. */
export function readWorkspaceSearchConfigSync(root: string): ResolvedWorkspaceSearchConfig & { enabled: boolean } {
  const path = workspaceConfigPath(root);
  let content: string;
  try { content = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[personal-bot] 无法读取工作区搜索配置 ${path}: ${String(error)}`);
    }
    return { ...workspaceSearchConfig(), enabled: false };
  }
  try {
    const parsed = parseConfig(content) as WorkspaceConfig;
    return { ...workspaceSearchConfig(parsed.search), enabled: parsed.enabled === true && workspaceFeatures(parsed).search };
  } catch (error) {
    console.warn(`[personal-bot] 工作区搜索配置无效 ${path}: ${String(error)}`);
    return { ...workspaceSearchConfig(), enabled: false };
  }
}

/** Read only this workspace's configuration; parent directories never grant activation. */
export async function readWorkspaceConfig(root: string): Promise<WorkspaceConfiguration> {
  const path = workspaceConfigPath(root);
  let content: string;
  try { content = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, present: false, enabled: false };
    return { path, present: true, enabled: false, error: `无法读取工作区配置 ${path}: ${String(error)}` };
  }
  try {
    const value = parseConfig(content);
    const settings = value as WorkspaceConfig;
    const features = object(value.features) ? normalizeFeatures(value.features) : undefined;
    return {
      path,
      present: true,
      enabled: settings.enabled === true,
      ...(features ? { features } : {}),
      ...(settings.acp ? { acp: settings.acp } : {}),
      ...(settings.workers ? { workers: settings.workers } : {}),
      ...(settings.search ? { search: settings.search } : {}),
    };
  } catch (error) {
    return { path, present: true, enabled: false, error: `工作区配置无效 ${path}: ${String(error)}` };
  }
}

/** Explicit init opts in this workspace while preserving its other configuration fields. */
export async function initializeWorkspaceConfig(root: string, attempt = 0): Promise<void> {
  const current = await readWorkspaceConfig(root);
  if (current.error) throw new Error(current.error);
  const directory = dirname(current.path);
  const raw: Record<string, unknown> = current.present ? readJsonFile(directory, "config.json", config) : {};
  const hasLegacyFeatureKey = object(raw.features) && Object.keys(raw.features).some(key => legacyFeatureKeys.has(key));
  const hasExplicitFeatures = Object.keys(initializedFeatureDefaults).every(key => Object.hasOwn(current.features ?? {}, key));
  if (current.enabled && hasExplicitFeatures && !hasLegacyFeatureKey) return;
  await mkdir(directory, { recursive: true });
  const normalized = object(raw.features) ? normalizeFeatures(raw.features) : {};
  const features = { ...initializedFeatureDefaults, ...normalized };
  const written = writeJsonFile(directory, "config.json", { ...raw, enabled: true, features }, config, !current.present);
  if (!written) {
    requireThat(attempt < 3, `无法初始化工作区配置（存在并发写入或无效符号链接）：${current.path}`);
    await initializeWorkspaceConfig(root, attempt + 1);
  }
}

export function workspaceDisabledMessage(configuration: WorkspaceConfiguration): string {
  return configuration.error ?? `Personal Bot 未在此工作区启用。请在工作区根目录运行 pbot init，也可在 Pi 或 dsh 中执行 /pbot init。配置文件位于 ${configuration.path}`;
}

/** Explicit setup changes only search settings and preserves the user's other fields. */
export async function saveWorkspaceSearchConfig(root: string, search: WorkspaceSearchConfig, expected?: WorkspaceSearchConfig) {
  await updateJsonFile(dirname(workspaceConfigPath(root)), "config.json", config, current => {
    requireThat(current?.enabled === true && workspaceFeatures(current as WorkspaceConfig).search, "工作区搜索未启用。");
    requireThat(JSON.stringify(current.search) === JSON.stringify(expected), "搜索配置已变化，请重新预览。");
    return { ...current, search };
  });
}

export function publicWorkspaceConfig(configuration: WorkspaceConfiguration): WorkspaceConfiguration {
  const embedding = configuration.search?.embedding;
  if (!embedding?.apiKey) return configuration;
  return { ...configuration, search: { ...configuration.search, embedding: { ...embedding, apiKey: "***" } } };
}
