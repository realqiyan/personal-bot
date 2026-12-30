import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { object } from "../../common/json.js";
import { isPositiveInteger } from "../../common/validation.js";
import { workerOptionKeys } from "../../model/acp.js";
import type { WorkerTemplate, WorkerTemplateCatalog, WorkerTemplateError } from "../../model/worker-template.js";

const templateIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const general = { templateId: "general", name: "通用助手" };
const fields = ["backend", "workspace", ...workerOptionKeys];

export function workerWorkspace(root: string, workspace: string): string {
  if (workspace === "~" || workspace.startsWith("~/")) return join(homedir(), workspace.slice(2));
  return resolve(root, workspace);
}

function validString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function parseTemplate(root: string, templateId: string, entry: unknown): WorkerTemplate | WorkerTemplateError {
  const invalid = (message: string) => ({ templateId, message });
  if (!templateIdPattern.test(templateId)) return invalid("模板标识无效。");
  if (!object(entry)) return invalid("模板设置无效。");
  const { name = templateId, description, ...settings } = entry;
  if (!validString(name)) return invalid("模板名称无效。");
  if (description !== undefined && !validString(description)) return invalid("模板职责说明无效。");

  // Normalize the original create object at the file boundary. Mixing both shapes is ambiguous.
  if ("create" in settings && Object.keys(settings).length !== 1) return invalid("模板的启动配置不能同时写在顶层和 create 中。");
  const options = "create" in settings ? settings.create : settings;
  if (!object(options) || Object.keys(options).some(key => !fields.includes(key))) return invalid("模板启动设置无效。");
  const template: WorkerTemplate = { templateId, name, ...(description ? { description } : {}) };
  for (const key of ["backend", "workspace", "model", "thinking"] as const) {
    const value = options[key];
    if (value === undefined) continue;
    if (!validString(value)) return invalid(`模板的 ${key} 必须是非空字符串。`);
    template[key] = key === "workspace" ? workerWorkspace(root, value) : value;
  }
  if (options.contextWindow !== undefined) {
    if (!isPositiveInteger(options.contextWindow)) return invalid("模板的 contextWindow 必须是正整数。");
    template.contextWindow = options.contextWindow;
  }
  return template;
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
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unavailable;
    entries = {};
  }
  if (!object(entries)) return unavailable;
  for (const id of Object.keys(entries).sort()) {
    const result = parseTemplate(root, id, entries[id]);
    if ("message" in result) catalog.errors.push(result);
    else catalog.templates.push(result);
  }
  if (!Object.hasOwn(entries, general.templateId)) catalog.templates.push({ ...general });
  return catalog;
}

export async function discoverWorkerTemplates(root: string) {
  const { templates, errors, error } = await readWorkerTemplates(root);
  return {
    templates,
    ...(error ? { templateError: error } : {}),
    ...(errors.length ? { errors } : {}),
  };
}
