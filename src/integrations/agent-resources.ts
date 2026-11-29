import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resourceRoot } from "../common/paths.js";
import { requireThat } from "../common/validation.js";
import type { HostId, WorkspaceContext, WorkspaceRole } from "../model/plugin-host.js";
import type { ReadWorkerTemplates, WorkerTemplate } from "../model/worker-template.js";
import type { WorkspaceSkillMeta } from "../model/workspace-mcp.js";

export async function readOptionalFile(path: string): Promise<string> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export async function readLocalRole(agent: WorkspaceRole, root: string): Promise<string> {
  const local = await readOptionalFile(join(root, "agents", agent + ".md"));
  return local.trim() ? "工作区职责补充：\n" + local : "";
}

export async function agentText(
  agent: WorkspaceRole,
  root: string,
  coordinatorPrompt: string | null = "plugin-coordinator.md",
): Promise<string> {
  requireThat(agent === "coordinator" || agent === "general-purpose", "未知职责。");
  let text = await readFile(join(resourceRoot, "agents", agent + ".md"), "utf8");
  if (agent === "coordinator" && coordinatorPrompt) {
    text += "\n\n" + await readFile(join(resourceRoot, "prompts", coordinatorPrompt), "utf8");
  }
  const local = await readLocalRole(agent, root);
  if (local) text += "\n\n" + local;
  requireThat(text.trim(), "专家职责为空。");
  return text;
}

export function formatWorkspaceSkills(skills: readonly WorkspaceSkillMeta[]): string {
  if (!skills.length) return "";
  const lines = skills.map(skill => `- **${skill.name}**（\`${skill.path}\`）：${skill.description}`);
  return "## 按需读取的技能\n\n" + lines.join("\n");
}

function formatWorkerTemplates(templates: readonly WorkerTemplate[]): string {
  if (!templates.length) return "";
  const lines = templates.map(({ id, name, description, create }) => {
    const label = name === id ? id : `${name}（${id}）`;
    const settings = [
      ["助手", create.backend],
      ["执行工作区", create.workspace],
      ["模型", create.model],
      ["思考深度", create.thinking],
    ].filter(([, value]) => value !== undefined)
      .map(([field, value]) => `${field} ${JSON.stringify(value)}`).join("，");
    return `- ${label}　${description}（${settings}）`;
  });
  return "## Worker 成员\n\n用户点名以下名称、ID 或工作区分工指定其中一项时，" +
    "用 worker_discover 在主工作区查询 target=templates，将匹配项的 create 原样传给 worker_create，" +
    "再用返回的 workerId 调用 worker_request 发送任务。指定的 worker 不可用时，向用户报告原因。\n\n" + lines.join("\n");
}

export async function loadWorkspaceContext(options: {
  host: HostId;
  root: string;
  role: WorkspaceRole;
  coordinatorPrompt?: string | null;
  includePrompts?: boolean;
  includeRootAgents?: boolean;
  localRoleOnly?: boolean;
  readWorkerTemplates?: ReadWorkerTemplates;
  workspaceSkills?: readonly WorkspaceSkillMeta[];
  notices?: readonly string[];
}): Promise<WorkspaceContext> {
  const {
    host,
    root,
    role,
    coordinatorPrompt,
    includePrompts = true,
    includeRootAgents = false,
    localRoleOnly = false,
    workspaceSkills = [],
    notices = [],
  } = options;
  const [workspace, baseRole, rootAgents, catalog] = includePrompts
    ? await Promise.all([
      readFile(join(resourceRoot, "prompts/workspace.md"), "utf8"),
      localRoleOnly ? readLocalRole(role, root) : agentText(role, root, coordinatorPrompt),
      includeRootAgents ? readOptionalFile(join(root, "AGENTS.md")) : Promise.resolve(""),
      role === "coordinator" ? options.readWorkerTemplates?.(root) : undefined,
    ])
    : ["", "", "", undefined];
  const roleText = [baseRole, formatWorkerTemplates(catalog?.templates ?? [])].filter(Boolean).join("\n\n");
  const skillsSection = formatWorkspaceSkills(workspaceSkills);
  const noticesSection = notices.length
    ? "## 维护提醒\n\n告知用户，按用户要求执行。\n\n" + notices.map(item => `- ${item}`).join("\n")
    : "";
  const environment = { host, workspaceRoot: root, resourceRoot };
  const text = [
    workspace,
    roleText,
    rootAgents,
    skillsSection,
    noticesSection,
    "## 环境\n\n" + JSON.stringify(environment),
  ].filter(Boolean).join("\n\n");
  return { workspace, role: roleText, rootAgents, workspaceSkills: [...workspaceSkills], environment, text };
}
