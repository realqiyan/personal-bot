import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { requireThat } from "../../common/validation.js";

export async function resolveWorkspace(supplied = process.cwd()): Promise<string> {
  requireThat(isAbsolute(supplied), "工作区需要绝对路径。");
  const root = await realpath(supplied);
  requireThat((await stat(root)).isDirectory(), "工作区路径不是目录。");
  return root;
}

export function workspaceProperty(workspaceBound: boolean, directory = "已启用的工作区根目录") {
  return {
    type: "string",
    description: `${directory}的绝对路径，默认${workspaceBound ? "当前工作区" : "启动目录"}。`,
  };
}

export function stringArgument(args: Record<string, unknown>, key: string, required: true): string;
export function stringArgument(args: Record<string, unknown>, key: string, required?: boolean): string | undefined;
export function stringArgument(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    requireThat(!required, `缺少必填参数：${key}`);
    return undefined;
  }
  requireThat(typeof value === "string" && value.length > 0, `参数 ${key} 必须是非空字符串。`);
  return value;
}

export function integerArgument(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  requireThat(typeof value === "number" && Number.isInteger(value) && value >= min && value <= max,
    `参数 ${key} 必须是 ${min}–${max} 的整数。`);
  return value;
}

export function booleanArgument(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  requireThat(typeof value === "boolean", `参数 ${key} 必须是布尔值。`);
  return value;
}
