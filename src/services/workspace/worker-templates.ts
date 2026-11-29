import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { object } from "../../common/json.js";
import type { WorkerTemplate, WorkerTemplateCatalog, WorkerTemplateError } from "../../model/worker-template.js";

const templateIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const templateFields = ["name", "description", "create"];
const createFields = ["backend", "workspace", "model", "thinking"];

function validString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function parseTemplate(id: string, entry: unknown): WorkerTemplate | WorkerTemplateError {
  if (!templateIdPattern.test(id)) return { id, message: "模板标识无效。" };
  if (!object(entry) || Object.keys(entry).some(key => !templateFields.includes(key))) {
    return { id, message: "模板设置无效。" };
  }
  const { name = id, description, create } = entry;
  if (!validString(name)) return { id, message: "模板名称无效。" };
  if (!validString(description)) return { id, message: "模板缺少有效的职责说明。" };
  if (!object(create) || Object.keys(create).some(key => !createFields.includes(key))) {
    return { id, message: "助手的启动设置无效。" };
  }
  if (!validString(create.backend)) return { id, message: "模板缺少有效的助手标识。" };
  const options: WorkerTemplate["create"] = { backend: create.backend, workspace: "." };
  for (const key of ["workspace", "model", "thinking"] as const) {
    const value = create[key];
    if (value === undefined) continue;
    if (!validString(value)) return { id, message: "助手的启动设置无效。" };
    options[key] = value;
  }
  return { id, name, description, create: options };
}

export async function readWorkerTemplates(root: string): Promise<WorkerTemplateCatalog> {
  const path = join(root, ".pbot", "worker", "templates.json");
  const catalog: WorkerTemplateCatalog = { templates: [], errors: [] };
  const unavailable = { ...catalog, error: "当前工作区的助手模板不可用。" };
  let entries: unknown;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return unavailable;
      entries = JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return catalog;
    return unavailable;
  }
  if (!object(entries)) return unavailable;
  for (const id of Object.keys(entries).sort()) {
    const result = parseTemplate(id, entries[id]);
    if ("message" in result) catalog.errors.push(result);
    else catalog.templates.push(result);
  }
  return catalog;
}

function resolveTemplateWorkspace(root: string, workspace: string): string {
  if (workspace === "~" || workspace.startsWith("~/")) return join(homedir(), workspace.slice(2));
  return resolve(root, workspace);
}

export async function discoverWorkerTemplates(root: string) {
  const { templates, errors, error } = await readWorkerTemplates(root);
  if (error) throw new Error(error);
  return {
    target: "templates",
    templates: templates.map(template => ({
      ...template,
      create: { ...template.create, workspace: resolveTemplateWorkspace(root, template.create.workspace) },
    })),
    ...(errors.length ? { errors } : {}),
  };
}
