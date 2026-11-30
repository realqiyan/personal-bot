import { bundledSkillsRoot, resourceRoot } from "../../common/paths.js";
import { packageVersion } from "../../common/version.js";
import { requireThat } from "../../common/validation.js";
import { loadWorkspaceContext } from "../../integrations/agent-resources.js";
import type { PluginHostAdapter } from "../../model/plugin-host.js";
import { recordHistoryCapture } from "../../services/history/history-capture.js";
import { historyStartupNotices } from "../../services/history/summary-runner.js";
import { readWorkspaceConfig, workspaceFeatures, workspaceUnavailableMessage } from "../../services/workspace/workspace-config.js";
import { readWorkerTemplates } from "../../services/workspace/worker-templates.js";
import { initializeWorkspace } from "../../services/workspace/workspace-preparation.js";
import { discoverSkills, discoverWorkspaceSkills } from "../../services/workspace/workspace-skills.js";

export async function pluginCommand(adapter: PluginHostAdapter, args: readonly string[], cwd: string) {
  const root = await adapter.resolveRoot(cwd);
  const action = args.join(" ");
  requireThat(["init", "status"].includes(action), adapter.usage);
  if (action === "init") {
    await initializeWorkspace(root);
  }
  const configuration = await readWorkspaceConfig(root);
  return { version: packageVersion, workspaceRoot: root, resourceRoot, configuration };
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
  const configuration = await readWorkspaceConfig(root);
  if (configuration.enabled && replay) {
    const code = await replay(root);
    if (code !== undefined) return code;
  }
  const features = workspaceFeatures(configuration);
  if (event.kind === "check-skill") {
    if (!configuration.enabled) {
      const reason = workspaceUnavailableMessage(root, configuration);
      return adapter.formatDeny(event, configuration.error ? reason : `${reason}用户可用 ${adapter.initCommandHint} 启用。`);
    }
    if (!features.skills) return adapter.formatDeny(event, `工作区 ${root} 已停用 Personal Bot 技能。`);
    return adapter.formatPass(payload);
  }
  if (!configuration.enabled) return adapter.formatPass(payload);
  if (features.history && adapter.extractHistory) {
    try {
      const capture = await adapter.extractHistory(event);
      if (capture) recordHistoryCapture(root, adapter.host, capture);
    } catch { /* Never block a host turn if history persistence encounters a transient error or busy lock. */ }
  }
  if (event.kind === "record-history") return adapter.formatPass(payload);
  const includePrompts = features.prompts && !event.noticesOnly;
  const includeSkills = features.skills && !event.noticesOnly;
  const workspaceSkills = includeSkills && !adapter.nativeWorkspaceSkills
    ? await discoverWorkspaceSkills(root)
    : [];
  if (includeSkills && adapter.indexBundledSkills) {
    workspaceSkills.push(...await discoverSkills(bundledSkillsRoot, bundledSkillsRoot));
  }
  const notices = event.isSessionStart && features.history ? [...historyStartupNotices(root)] : [];
  if (!includePrompts && !workspaceSkills.length && !notices.length) return adapter.formatPass(payload);
  const context = await loadWorkspaceContext({
    host: adapter.host,
    root,
    role: event.role,
    ...(features.workers ? { readWorkerTemplates } : {}),
    coordinatorPrompt: adapter.coordinatorPrompt ?? (features.history ? "plugin-coordinator.md" : null),
    includePrompts,
    includeRootAgents: includePrompts && !adapter.nativeRootAgents,
    ...(event.localRoleOnly ? { localRoleOnly: true } : {}),
    workspaceSkills,
    notices,
  });
  return adapter.formatContext(event, context);
}
