import { constants, closeSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { canonical } from "../common/json.js";
import { requireThat } from "../common/validation.js";
import { formatYaml, parseYaml } from "../common/yaml.js";
import { internalPath, syncDirectory } from "./atomic-json.js";

const maxYamlBytes = 32 * 1024 * 1024;

function sanitizeStrings(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  if (Array.isArray(value)) return value.map(sanitizeStrings);
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) result[key] = sanitizeStrings(entry);
    }
    return result;
  }
  return value;
}

/** Read and validate an internal YAML file without following symbolic links. */
export function readYamlFile<T>(directory: string, relative: string, validate: (value: unknown) => T): T {
  const path = internalPath(directory, relative);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile(), "内部状态必须是普通文件。");
    requireThat(stat.size <= maxYamlBytes, "内部 YAML 文件超出大小上限：" + relative);
    let value: unknown;
    try { value = parseYaml(readFileSync(fd, "utf8")); }
    catch (error) { throw new Error("内部 YAML 文件不可读取：" + relative, { cause: error }); }
    return validate(value);
  } finally { closeSync(fd); }
}

/**
 * Atomically write a validated YAML file with fsync and round-trip canonical verification.
 * createOnly publishes by link, so an existing destination is never overwritten.
 */
export function writeYamlFile<T>(
  directory: string,
  relative: string,
  value: unknown,
  validate: (value: unknown) => T,
  createOnly = false,
): boolean {
  const validated = validate(sanitizeStrings(value));
  const expected = canonical(validated);
  const content = formatYaml(validated);
  requireThat(Buffer.byteLength(content, "utf8") <= maxYamlBytes, "内部 YAML 文件超出大小上限：" + relative);
  requireThat(canonical(parseYaml(content)) === expected, "YAML 序列化不能改变状态值。");
  const path = internalPath(directory, relative), parent = dirname(path);
  const temporary = join(parent, `.tmp-${randomUUID()}`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let primaryError: unknown;
  try {
    try { writeFileSync(fd, content, "utf8"); fsyncSync(fd); }
    finally { closeSync(fd); }
    requireThat(internalPath(directory, relative) === path, "内部状态路径已变化。");
    if (createOnly) {
      try { linkSync(temporary, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    } else renameSync(temporary, path);
    syncDirectory(parent);
    return true;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try { unlinkSync(temporary); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && primaryError === undefined) throw error;
    }
  }
}
