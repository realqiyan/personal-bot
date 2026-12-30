import type { WorkerOptions } from "./acp.js";

export interface WorkerTemplate extends WorkerOptions {
  templateId: string;
  name: string;
  description?: string;
  backend?: string;
  workspace?: string;
}

export interface WorkerTemplateError {
  templateId: string;
  message: string;
}

export interface WorkerTemplateCatalog {
  templates: WorkerTemplate[];
  errors: WorkerTemplateError[];
  error?: string;
}

export type ReadWorkerTemplates = (root: string) => Promise<WorkerTemplateCatalog>;
