export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (object(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  throw new Error("需要有限、可序列化的 JSON 值。");
}
export function json(value: unknown): Json { return JSON.parse(canonical(value)) as Json; }

/** Valid JSON with one row per array record. Scalars are always JSON-escaped. */
export function jsonRows(value: unknown): string {
  return renderRows(value, "", true);
}

function renderRows(value: unknown, indent: string, root = false): string {
  if (Array.isArray(value)) {
    if (!value.some(object)) return JSON.stringify(value);
    const pad = indent + "  ";
    return "[\n" + value.map(item => pad + renderRows(item, pad)).join(",\n") + "\n" + indent + "]";
  }
  if (!object(value)) return JSON.stringify(value);
  const fields = Object.entries(value).filter(([, item]) => item !== undefined);
  const separator = root ? ",\n" : ",";
  return "{" + fields.map(([key, item]) => JSON.stringify(key) + ":" + renderRows(item, indent)).join(separator) + "}";
}
