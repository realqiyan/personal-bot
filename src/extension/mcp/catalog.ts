import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";

export const discoveryLimits = { page: 20, max: 50, description: 160 } as const;

export interface DiscoveryOptions {
  server?: string | undefined;
  tool?: string | undefined;
  query?: string | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
}

export interface ToolListing {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

function validateTool(value: unknown): asserts value is ToolListing {
  requireThat(object(value) && typeof value.name === "string" && value.name.trim(), "下游 MCP 工具缺少名称。");
  requireThat(object(value.inputSchema) && value.inputSchema.type === "object", `下游 MCP 工具 ${value.name} 缺少有效的 inputSchema。`);
  requireThat(value.description === undefined || typeof value.description === "string", `下游 MCP 工具 ${value.name} 的说明无效。`);
}

export function brief(text: string): string {
  const line = text.trim().replace(/\s+/g, " ");
  if (line.length <= discoveryLimits.description) return line;
  const chars = Array.from(line);
  return chars.length <= discoveryLimits.description ? line : chars.slice(0, discoveryLimits.description - 1).join("") + "…";
}

/** Filter before paging. Stop after the first additional match, even across downstream pages. */
export async function catalogPage<T extends { name: string; description?: string }>(
  entries: Iterable<T> | AsyncIterable<T>, { query, offset = 0, limit = discoveryLimits.page }: DiscoveryOptions,
) {
  const term = query?.toLowerCase();
  const items: T[] = [];
  let matched = 0;
  for await (const item of entries) {
    if (term && !item.name.toLowerCase().includes(term) && !item.description?.toLowerCase().includes(term)) continue;
    if (matched++ < offset) continue;
    if (items.length === limit) return { items, nextOffset: offset + limit };
    items.push(item.description ? { ...item, description: brief(item.description) } : item);
  }
  return { items };
}

export async function* downstreamTools(
  request: (params: Record<string, unknown>) => Promise<unknown>, allowed: readonly string[] | undefined,
) {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await request(cursor ? { cursor } : {});
    requireThat(object(page) && Array.isArray(page.tools), "下游 MCP tools/list 缺少工具列表。");
    for (const tool of page.tools) {
      validateTool(tool);
      if (!allowed || allowed.includes(tool.name)) yield tool;
    }
    if (page.nextCursor === undefined) return;
    requireThat(typeof page.nextCursor === "string" && page.nextCursor && !cursors.has(page.nextCursor),
      "下游 MCP tools/list 返回无效或重复的分页游标。");
    cursor = page.nextCursor;
    cursors.add(cursor);
  }
}

export async function* toolSummaries(tools: AsyncIterable<ToolListing>) {
  for await (const { name, description } of tools) yield { name, ...(description ? { description } : {}) };
}
