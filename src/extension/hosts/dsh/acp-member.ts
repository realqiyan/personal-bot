import type { Context } from "@deepseek-ai/cordis";
import * as McpClient from "@deepseek-ai/dsh-mcp-client";
import type { AcpInput } from "../../../model/acp.js";
import { acpMember } from "../../acp/member.js";
import { rootAgents } from "../../../integrations/hosts/dsh/root-agents.js";
import { dshAgentServices, dshResources, dshExpertTools, mountDshSkills } from "../../../integrations/hosts/dsh/resources.js";
import { toDshMcpConfig } from "../../../integrations/hosts/dsh/mcp.js";
import { finalDshAnswer } from "../../../integrations/hosts/dsh/messages.js";
import { loadNativeWorkspaceServers } from "../workspace-mcp.js";
import { registerDshFileEvents } from "./files.js";
import { requireThat } from "../../../common/validation.js";

export const name = "pbot-acp-member";
export const inject = dshAgentServices();

export async function apply(ctx: Context) {
  const member = await acpMember();
  ctx.on("agent/pre-step", async (_event, next) => {
    if (process.env.PBOT_ACP_VALIDATE === "1") return { kind: "reject" };
    member.input(); return next();
  });
  ctx.on("agent/created", async ({ agent, source }) => {
    if (!rootAgents(ctx.agents).includes(agent)) return;
    if (source === "resume") agent.inbox.clear();
    const reference = member.files.reference(member.id);
    requireThat(reference.host === "acp" && reference.backend === "dsh" && agent.session.header.cwd === member.d.workspace &&
      (reference.sessionId === null || reference.sessionId === agent.id), "dsh ACP 会话身份或工作目录不匹配。");
    await agent.ctx.plugin({ name: "pbot-acp-expert", inject: dshAgentServices(member.features), apply: async scope => {
      if (member.d.options.noSkills) {
        scope.on("agent/pre-step", async (event, next) => {
          const decision = await next();
          if (event.agent !== agent || decision.kind === "reject") return decision;
          const messages = decision.messages.filter(message => (message.source.kind as string) !== "skill-catalog");
          return messages.length === decision.messages.length ? decision : { ...decision, messages };
        }, { prepend: true });
      }
      if (member.features.skills) await mountDshSkills(scope, agent, member.d.workspace);
      if (member.features.mcp && process.env.PBOT_ACP_VALIDATE !== "1") {
        await loadNativeWorkspaceServers(member.d.workspace, async server => {
          await scope.plugin(McpClient, toDshMcpConfig(server));
        }, { warn: message => ctx.logger.warn(message) });
      }
      dshExpertTools(scope, agent, member.d.options);
      if (member.features.prompts) await dshResources(scope, agent, member.d.workspace, "general-purpose", member.check);
      registerDshFileEvents(scope, agent, member.d.workspace, true, member.check);
      let input: AcpInput | undefined, answer = "";
      scope.on("session/event", (session, event) => {
        if (session !== agent.session) return;
        if (event.type === "turn/start") { input = member.input(); answer = ""; }
        if (event.type === "assistant/message") answer = finalDshAnswer(event);
        if (event.type === "turn/end" && input) {
          const reason = event.data.reason;
          member.answer(input, reason.kind === "completed" && answer.trim() ? "completed" : reason.kind === "aborted" ? "cancelled" : "failed", answer,
            reason.kind === "error" ? reason.error.message : reason.kind === "completed" ? undefined : reason.kind);
        }
      });
    } });
  });
}
