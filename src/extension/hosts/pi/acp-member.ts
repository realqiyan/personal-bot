import { stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AcpInput } from "../../../model/acp.js";
import { acpMember } from "../../acp/member.js";
import { workerPbotServer } from "../../mcp/mount.js";
import { sharedToolsSummary } from "../../mcp/shared-tools.js";
import { registerPbotServer } from "./mcp.js";
import { requireThat } from "../../../common/validation.js";

/** Member resources and authoritative final answers; ACP owns input delivery. */
export default async function piAcpMember(pi: ExtensionAPI) {
  const member = await acpMember();
  let unregister: (() => void) | undefined;
  let input: AcpInput | undefined, startLeaf: string | null = null;
  const checkSession = (ctx: ExtensionContext) => {
    const reference = member.files.reference(member.id);
    requireThat(reference.host === "acp" && reference.backend === "pi" && realpathSync(ctx.cwd) === member.d.workspace &&
      (reference.sessionId === null || reference.sessionId === ctx.sessionManager.getSessionId()), "Pi ACP 会话身份或工作目录不匹配。");
  };
  const server = member.features.mcp && process.env.PBOT_ACP_VALIDATE !== "1"
    ? await workerPbotServer(member.d.workspace, member.id, process.env)
    : undefined;
  pi.on("resources_discover", async () => {
    if (!member.features.skills) return {};
    const skillPaths: string[] = [];
    for (const dir of [join(member.d.workspace, ".pbot/skills"), join(member.d.workspace, ".agents/skills")]) {
      try { if ((await stat(dir)).isDirectory()) skillPaths.push(dir); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return { skillPaths };
  });
  pi.on("session_start", (_event, ctx) => {
    checkSession(ctx);
    if (server) unregister = registerPbotServer(pi, server, sharedToolsSummary);
    pi.setSessionName(member.id.slice(0, 8));
    startLeaf = ctx.sessionManager.getLeafId();
  });
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      checkSession(ctx);
      const current = member.input();
      if (current.requestId !== input?.requestId) { input = current; startLeaf = ctx.sessionManager.getLeafId(); }
      if (!member.features.prompts) return;
      const context = await member.context(); member.check();
      Object.assign(event.systemPromptOptions.sections, { pbot_workspace: context.workspace, pbot_child: context.role, pbot_environment: context.environment });
    } catch (error) { ctx.abort(); throw error; }
  });
  pi.on("agent_settled", (event, ctx) => {
    if (!input) return;
    const branch = ctx.sessionManager.getBranch(), at = startLeaf === null ? -1 : branch.findIndex(entry => entry.id === startLeaf);
    const last = branch.slice(at + 1).findLast(entry => entry.type === "message" && entry.message.role === "assistant");
    const assistant = last?.type === "message" && last.message.role === "assistant" ? last.message : undefined;
    const answer = assistant?.content.filter(block => block.type === "text").map(block => block.text).join("\n") ?? "";
    member.answer(input, event.aborted ? "cancelled" : assistant?.stopReason === "stop" ? "completed" : "failed", answer, assistant?.errorMessage);
  });
  pi.on("session_before_switch", () => ({ cancel: true }));
  pi.on("session_before_fork", () => ({ cancel: true }));
  pi.on("session_shutdown", () => {
    unregister?.();
  });
}
