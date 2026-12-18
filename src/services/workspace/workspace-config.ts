import { readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { object } from "../../common/json.js";
import { acpPermissionPolicies } from "../../model/acp.js";
import {
  initializedFeatureDefaults,
  searchEngines,
  workspaceFeatureDefaults,
} from "../../model/workspace-config.js";
import { isAcpBackend, isOneOf, requireThat } from "../../common/validation.js";
import { readJsonFile, writeJsonFile } from "../../storage/atomic-json.js";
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
const searchKeys = ["engine", "qmdIndex"] as const;
const qmdIndexPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function validQmdIndex(value: unknown): value is string {
  return typeof value === "string" && qmdIndexPattern.test(value.trim());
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
    if (!object(value.search) || Object.keys(value.search).some(key => !(searchKeys as readonly string[]).includes(key))) {
      throw new Error("search 必须是 JSON 对象，仅支持 engine、qmdIndex。");
    }
    if (value.search.engine !== undefined && !isOneOf(value.search.engine, searchEngines)) {
      throw new Error('search.engine 必须是 "auto"、"qmd" 或 "rg"。');
    }
    if (value.search.qmdIndex !== undefined && !validQmdIndex(value.search.qmdIndex)) {
      throw new Error("search.qmdIndex 必须是 1–64 字符的字母数字名称（可含 - 和 _，不能以 - 或 . 开头）。");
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
  return {
    engine: raw?.engine ?? "auto",
    ...(raw?.qmdIndex ? { qmdIndex: raw.qmdIndex.trim() } : {}),
  };
}

export function workspaceConfigPath(root: string): string {
  return join(root, ".pbot", "config.json");
}

/** Synchronous read of search settings; defaults to auto engine and default qmd index. */
export function readWorkspaceSearchConfigSync(root: string): ResolvedWorkspaceSearchConfig {
  const path = workspaceConfigPath(root);
  let content: string;
  try { content = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[personal-bot] 无法读取工作区搜索配置 ${path}: ${String(error)}`);
    }
    return workspaceSearchConfig();
  }
  try {
    const parsed = config(JSON.parse(content)) as WorkspaceConfig;
    return workspaceSearchConfig(parsed.search);
  } catch (error) {
    console.warn(`[personal-bot] 工作区搜索配置无效 ${path}: ${String(error)}`);
    return workspaceSearchConfig();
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
    const value = config(JSON.parse(content));
    const settings = value as WorkspaceConfig;
    const features = object(value.features) ? normalizeFeatures(value.features) : undefined;
    return {
      path,
      present: true,
      enabled: settings.enabled === true,
      ...(features ? { features } : {}),
      ...(settings.acp ? { acp: settings.acp } : {}),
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
