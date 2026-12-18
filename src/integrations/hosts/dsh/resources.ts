import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-skill";
import type {} from "@deepseek-ai/dsh-working-directory";
import type {} from "@deepseek-ai/dsh-tools";
import { loadWorkspaceContext } from "../../agent-resources.js";
import { requireThat } from "../../../common/validation.js";
import { isMcpWorkerTool } from "../../../model/acp.js";
import type { AgentOptions } from "../../../model/agent.js";
import type { ResolvedWorkspaceFeatures } from "../../../model/workspace-config.js";
import type { ReadWorkerTemplates } from "../../../model/worker-template.js";

/** Cordis checks this list before applying the agent-scoped plugin. */
export function dshAgentServices(features?: Pick<ResolvedWorkspaceFeatures, "prompts">): string[] {
  const services = ["agents", "sessions", "llm", "tools", "fs", "workingDirectory", "approval"];
  if (features?.prompts) services.push("systemPrompt");
  return services;
}

/** The optional skill service can appear or disappear independently of the agent. */
export async function mountDshSkills(ctx: Context, agent: Agent, root: string) {
  await ctx.plugin({
    name: "pbot-skills",
    inject: ["skills", "fs"],
    async apply(scope) {
      const { registerDshSkills } = await import("./skills.js");
      registerDshSkills(scope, agent, { workspaceRoot: root });
    },
  });
}

export async function dshResources(
  ctx: Context,
  _agent: Agent,
  root: string,
  role: "coordinator" | "general-purpose",
  check: () => void,
  coordinatorPrompt: string | null = null,
  readWorkerTemplates?: ReadWorkerTemplates,
) {
  const read = () => loadWorkspaceContext({
    host: "dsh", root, role, coordinatorPrompt, ...(readWorkerTemplates ? { readWorkerTemplates } : {}),
  });
  const context = await read();
  check();
  ctx.systemPrompt.section({ name: "pbot:role", order: 1, text: context.role, interpolate: false });
  ctx.systemPrompt.section({ name: "pbot:workspace", order: 2, text: context.workspace, interpolate: false });
  ctx.systemPrompt.context({
    name: "pbot:environment", order: 300, required: true, interpolate: false,
    text: JSON.stringify(context.environment),
  });
  ctx.on("system-prompt/assemble", async (_assembly, _context, next) => {
    check();
    const current = await read();
    check();
    const assembly = await next();
    return {
      ...assembly,
      sections: assembly.sections.map(section => section.name === "pbot:role" ? { ...section, text: current.role }
        : section.name === "pbot:workspace" ? { ...section, text: current.workspace } : section),
    };
  });
}

/** Map an ACP dsh worker's native loadout without interfering with coordinator sessions. */
export function dshExpertTools(ctx: Context, agent: Agent, options: AgentOptions) {
  const names = new Set(ctx.tools.getAll(agent).map(tool => tool.name));
  const forbidden = new Set([
    "workspace_search",
    "workspace_thread",
    "subagent", "subagent_fork", "list_subagent_models", "list_agents", "send_message", "interrupt_agent",
  ]);
  if (options.noSkills) forbidden.add("skill");
  const isForbidden = (name: string) => forbidden.has(name) || isMcpWorkerTool(name);
  if (options.tools) {
    for (const name of options.tools) requireThat(names.has(name) && !isForbidden(name), "专家工具不可用：" + name);
    ctx.tools.restrict({ allow: options.tools });
  }
  const deny = [...names].filter(isForbidden);
  if (deny.length) ctx.tools.restrict({ deny });
}
