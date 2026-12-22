import { requireThat, validEmbeddingUrl } from "../../common/validation.js";
import { searchDefaults, type WorkspaceConfiguration, type WorkspaceEmbeddingConfig } from "../../model/workspace-config.js";
import { saveWorkspaceSearchConfig, workspaceFeatures, workspaceSearchConfig } from "../workspace/workspace-config.js";
import { embedTexts, inspectWorkspaceSearchIndex } from "./semantic-index.js";

export interface SearchSetupOptions {
  url?: string;
  model?: string;
  keyEnv?: string;
  manual?: boolean;
  apply?: boolean;
}

/** Preview is offline. Only the explicit apply command probes the service and edits the workspace. */
export async function setupSearch(root: string, config: WorkspaceConfiguration, options: SearchSetupOptions = {}) {
  const features = workspaceFeatures(config);
  requireThat(config.enabled && features.search, "请先启用工作区搜索。");
  const { embedding: current, extensions, include, exclude } = workspaceSearchConfig(config);
  const url = (options.url ?? current?.url ?? searchDefaults.localUrl).trim();
  const model = (options.model ?? current?.model ?? searchDefaults.localModel).trim();
  requireThat(validEmbeddingUrl(url), "--url 需要不含凭据、查询参数和片段的 HTTP 或 HTTPS 地址。");
  requireThat(model && !model.includes("\0"), "--model 需要模型名称。");
  if (options.keyEnv !== undefined) {
    requireThat(/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.keyEnv), "--api-key-env 需要环境变量名。");
  }
  const apiKey = options.keyEnv ? "${" + options.keyEnv + "}" : current?.url === url ? current.apiKey : undefined;
  const embedding: WorkspaceEmbeddingConfig = { url, model, ...(apiKey ? { apiKey } : {}) };
  const refreshOnStart = !options.manual;
  if (options.apply) {
    try {
      await embedTexts(embedding, ["Personal Bot search setup"], { timeoutMs: 60_000 });
    } catch {
      throw new Error("试连失败，配置未修改。请检查服务地址、模型和密钥。使用本机 Ollama 时可运行 ollama list 查看已安装模型。");
    }
    await saveWorkspaceSearchConfig(root, { ...config.search, engine: "auto", embedding, refreshOnStart }, config.search);
  }
  const hasDocs = extensions.length > 0 && include?.length !== 0;
  const docScope = hasDocs
    ? `工作区文本（${extensions.join("、")}${include ? "；仅限 " + include.join("、") : ""}${exclude.length ? "；排除 " + exclude.join("、") : ""}，包括被 Git 忽略的文件）和`
    : "";
  return {
    applied: !!options.apply,
    workspace: root,
    url, model,
    credentials: options.keyEnv ? "环境变量 " + options.keyEnv : apiKey ? "保留当前服务的密钥配置" : undefined,
    refreshOnStart,
    extensions,
    ...(include !== undefined ? { include } : {}),
    exclude,
    data: `建索引会将${docScope}已有对话片段发给上述服务，语义检索会发送查询。`,
    nextStep: options.apply
      ? refreshOnStart ? "下次启动会话时后台刷新。立即建索引可运行 pbot search index。" : "运行 pbot search index 手动建索引。"
      : "确认服务和模型后，在终端运行 pbot search setup --apply（保留原选项）试连并保存。只手动更新可加 --manual。",
  };
}

/** Short, on-demand guidance for CLI and host status, without including credentials. */
export function searchStatus(root: string) {
  const state = inspectWorkspaceSearchIndex(root);
  if (state.mode === "disabled") return { mode: state.mode, refreshOnStart: false, summary: "工作区搜索已停用" };
  const mode = state.mode === "hybrid" ? "词法和语义检索" : "本地词法检索";
  const detail = state.refreshing ? "正在更新索引" : state.lastStartupFailure ? "上次启动刷新失败"
    : state.refreshOnStart ? "启动时后台刷新" : state.configured ? "手动更新索引" : "可选配语义检索";
  const next = state.refreshing ? "pbot search index --status" : state.nextStep ?? "pbot search index --status";
  return {
    mode: state.mode, refreshOnStart: state.refreshOnStart,
    summary: `${mode} · ${detail} · ${next}`,
    nextStep: next,
  };
}
