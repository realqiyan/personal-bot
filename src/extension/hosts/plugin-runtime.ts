import { refreshOnSessionStart } from "../messages/startup.js";
import { bundledSkillsRoot, resourceRoot } from "../../common/paths.js";
import { packageVersion } from "../../common/version.js";
import { requireThat } from "../../common/validation.js";
import { loadWorkspaceContext } from "../../integrations/agent-resources.js";
import type { PluginHostAdapter } from "../../model/plugin-host.js";
import { recordMessageCapture } from "../../services/messages/message-capture.js";
import { messageStartupNotices } from "../../services/messages/message-migrate.js";
import { publicWorkspaceConfig, readWorkspaceConfig, workspaceFeatures } from "../../services/workspace/workspace-config.js";
import { readWorkerTemplates } from "../../services/workspace/worker-templates.js";
import { initializeWorkspace } from "../../services/workspace/workspace-preparation.js";
import { discoverManagedWorkspaceSkills, discoverSkills, discoverWorkspaceSkills } from "../../services/workspace/workspace-skills.js";

export async function pluginCommand(adapter: PluginHostAdapter, args: readonly string[], cwd: string) {
  const root = await adapter.resolveRoot(cwd);
  requireThat(root, "无法确定工作区根目录。");
  const action = args.join(" ");
  requireThat(["init", "status"].includes(action), adapter.usage);
  if (action === "init") {
    await initializeWorkspace(root);
  }
  const configuration = await readWorkspaceConfig(root);
  return { version: packageVersion, workspaceRoot: root, resourceRoot, configuration: publicWorkspaceConfig(configuration) };
}

export type ReplayPluginHook = (root: string, input: string) => Promise<number | undefined>;

export async function runPluginHost(adapter: PluginHostAdapter, args: readonly string[], replay?: ReplayPluginHook): Promise<void> {
  if (args[0] === "hook") {
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) input += String(chunk);
    const result = await pluginHook(adapter, JSON.parse(input), replay && (root => replay(root, input)));
    if (typeof result === "number") process.exitCode = result;
    else process.stdout.write(JSON.stringify(result) + "\n");
  } else {
    process.stdout.write(JSON.stringify(await pluginCommand(adapter, args, process.cwd()), null, 2) + "\n");
  }
}

/** Shared hook execution engine; host-specific protocols stay in PluginHostAdapter implementations. */
export function pluginHook(adapter: PluginHostAdapter, payload: unknown): Promise<Record<string, unknown>>;
export function pluginHook(adapter: PluginHostAdapter, payload: unknown, replay: ((root: string) => Promise<number | undefined>) | undefined): Promise<Record<string, unknown> | number>;
export async function pluginHook(adapter: PluginHostAdapter, payload: unknown, replay?: (root: string) => Promise<number | undefined>) {
  if (process.env.PBOT_SUBAGENT_RUN_ID) return adapter.formatPass(payload);
  const event = adapter.parseEvent(payload);
  if (event.kind === "ignore") return adapter.formatPass(payload);
  const root = await adapter.resolveRoot(event.cwd, event.raw);
  if (!root) return adapter.formatPass(payload);
  const configuration = await readWorkspaceConfig(root);
  if (!configuration.enabled) {
    if (configuration.error && event.kind === "inject-context" && event.isSessionStart) {
      const context = await loadWorkspaceContext({
        host: adapter.host,
        root,
        role: event.role,
        coordinatorPrompt: null,
        includePrompts: false,
        includeRootAgents: false,
        workspaceSkills: [],
        notices: [`Personal Bot 工作区配置错误，功能已停用：${configuration.error}`],
      });
      return adapter.formatContext(event, context);
    }
    return adapter.formatPass(payload);
  }
  if (replay) {
    const code = await replay(root);
    if (code !== undefined) return code;
  }
  const features = workspaceFeatures(configuration);
  if (features.messages && adapter.extractMessages) {
    try {
      const capture = await adapter.extractMessages(event);
      if (capture) await recordMessageCapture(root, adapter.host, capture);
    } catch (error) { console.warn(`[personal-bot] 消息归档失败：${error}`); }
  }
  if (event.kind === "record-message") return adapter.formatPass(payload);
  if (event.isSessionStart || event.sessionId) refreshOnSessionStart(root, configuration, adapter.host, event.sessionId);
  const includePrompts = features.prompts && !event.noticesOnly;
  const includeSkills = features.skills && !event.noticesOnly;
  const workspaceSkills = includeSkills ? await discoverManagedWorkspaceSkills(root) : [];
  if (includeSkills && !adapter.nativeWorkspaceSkills) {
    workspaceSkills.push(...await discoverWorkspaceSkills(root));
  }
  if (includeSkills && adapter.indexBundledSkills) {
    const existing = new Set(workspaceSkills.map(skill => skill.name));
    for (const skill of await discoverSkills(bundledSkillsRoot, bundledSkillsRoot)) {
      if (!existing.has(skill.name)) workspaceSkills.push(skill);
    }
  }
  const notices = event.isSessionStart && features.messages ? [...messageStartupNotices(root)] : [];
  if (!includePrompts && !workspaceSkills.length && !notices.length) return adapter.formatPass(payload);
  const context = await loadWorkspaceContext({
    host: adapter.host,
    root,
    role: event.role,
    ...(features.workers ? { readWorkerTemplates } : {}),
    coordinatorPrompt: adapter.coordinatorPrompt ?? null,
    includePrompts,
    includeRootAgents: includePrompts && !adapter.nativeRootAgents,
    ...(event.localRoleOnly ? { localRoleOnly: true } : {}),
    workspaceSkills,
    notices,
  });
  return adapter.formatContext(event, context);
}
