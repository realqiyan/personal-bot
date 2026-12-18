import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadWorkspaceContext } from "../../../integrations/agent-resources.js";
import type { Confirmations } from "../../../ui/pi/confirmation.js";
import type { Lifecycle } from "./lifecycle.js";
import { readWorkspaceConfig, workspaceFeatures } from "../../../services/workspace/workspace-config.js";
import { readWorkerTemplates } from "../../../services/workspace/worker-templates.js";
import { messageStartupNotices } from "../../../services/messages/message-migrate.js";
import { managedWorkspaceSkillPaths, workspaceSkillPaths } from "../../../integrations/hosts/pi/skills.js";
import { capturePiUserInput } from "./messages.js";

export function registerEvents(pi: ExtensionAPI, lifecycle: Lifecycle, confirmations: Confirmations) {
  pi.on("session_start", async (_event, ctx) => {
    try {
      await lifecycle.open(ctx.cwd, ctx.sessionManager.getSessionId());
      if (!lifecycle.active) {
        const configError = lifecycle.configuration?.error;
        if (configError) {
          ctx.ui.setStatus("pbot", "PBot 配置错误");
          if (ctx.hasUI) ctx.ui.notify(configError, "error");
          else console.error(`[personal-bot] ${configError}`);
        } else {
          ctx.ui.setStatus("pbot", undefined);
        }
        return;
      }
      ctx.ui.setStatus("pbot", "PBot 已启动");
      if (lifecycle.active.features.messages && ctx.hasUI) {
        for (const notice of messageStartupNotices(lifecycle.active.root)) ctx.ui.notify(notice, "info");
      }
    } catch (error) {
      ctx.ui.setStatus("pbot", "PBot 启动失败");
      if (ctx.hasUI) ctx.ui.notify(error instanceof Error ? error.message : "pbot 启动失败。", "error");
      else throw error;
    }
  });
  pi.on("resources_discover", (_event, ctx) => {
    if (!lifecycle.active || !lifecycle.active.features.skills) return;
    return {
      skillPaths: [
        ...workspaceSkillPaths(pi, ctx.cwd),
        ...managedWorkspaceSkillPaths(lifecycle.active.root),
      ],
    };
  });
  pi.on("before_agent_start", async (event, ctx) => {
    const instance = lifecycle.active;
    if (!instance) return;
    instance.cancelWork();
    if (instance.features.prompts) {
      try {
        const context = await loadWorkspaceContext({
          host: "pi",
          root: instance.root,
          role: "coordinator",
          ...(instance.features.workers ? { readWorkerTemplates } : {}),
          coordinatorPrompt: null,
        });
        instance.check();
        Object.assign(event.systemPromptOptions.sections, {
          pbot_workspace: context.workspace,
          pbot_environment: JSON.stringify(context.environment),
          pbot: context.role,
        });
      } catch (error) {
        // Pi reports hook errors but continues preparation unless the run is explicitly aborted.
        ctx.abort(); throw error;
      }
    }
    if (instance.features.messages && event.messageType === "user") {
      await capturePiUserInput(instance, ctx.sessionManager.getSessionId(), event.prompt, event.images);
    }
  });
  pi.on("input", () => { lifecycle.active?.cancelWork(); });
  pi.on("agent_end", () => { lifecycle.active?.cancelWork(); });
  pi.on("session_before_switch", () => { lifecycle.active?.cancelWork(); });
  pi.on("session_before_fork", () => { lifecycle.active?.cancelWork(); });
  pi.on("session_before_tree", () => { lifecycle.active?.cancelWork(); });
  pi.on("session_shutdown", async (event, ctx) => {
    const preserve = event.reason === "reload" && lifecycle.root && workspaceFeatures(await readWorkspaceConfig(lifecycle.root)).workers;
    try { await lifecycle.close(Boolean(preserve)); }
    finally { ctx.ui.setStatus("pbot", undefined); }
  });
  pi.on("tool_call", async (event, ctx) => {
    const instance = lifecycle.active;
    if (["write", "edit"].includes(event.toolName) && "path" in event.input && typeof event.input.path === "string") {
      const path = event.input.path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
      const expanded = /^file:\/\//.test(path) ? fileURLToPath(path)
        : path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
      const target = resolve(ctx.cwd, expanded);
      if (!instance) return;
      const cancel = instance.signal(ctx.signal);
      try {
        await instance.authorizeFile(target, event.input,
          value => confirmations.ask(ctx, "确认修改工作区外文件", value, cancel), cancel);
      } catch (error) { return { block: true, reason: error instanceof Error ? error.message : String(error) }; }
    }
    return;
  });
}
