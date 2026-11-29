export interface WorkerTemplate {
  id: string;
  name: string;
  description: string;
  create: {
    backend: string;
    workspace: string;
    model?: string;
    thinking?: string;
  };
}

export interface WorkerTemplateError {
  id: string;
  message: string;
}

export interface WorkerTemplateCatalog {
  templates: WorkerTemplate[];
  errors: WorkerTemplateError[];
  error?: string;
}

export type ReadWorkerTemplates = (root: string) => Promise<WorkerTemplateCatalog>;
