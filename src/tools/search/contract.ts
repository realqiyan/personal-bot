import * as Type from "../typebox.js";
import { messageIdentifierPattern, requireThat } from "../../common/validation.js";
import { schema } from "../../common/schema.js";
import { searchModes, searchPageLimits, searchScopes, type WorkspaceSearchQuery } from "../../model/search.js";
import { inputObject, nullable, pick } from "../input.js";

const identifier = Type.String({ pattern: messageIdentifierPattern.source });
const engineSchema = Type.Union([
  Type.Literal("qmd-query"),
  Type.Literal("qmd-search"),
  Type.Literal("rg"),
  Type.Literal("node"),
]);

const docMatch = Type.Object({
  kind: Type.Literal("doc"),
  path: Type.String(),
  title: Type.String(),
  line: Type.Optional(Type.Integer()),
  snippet: Type.String(),
  score: Type.Optional(Type.Number()),
  collection: Type.Optional(Type.String()),
  engine: engineSchema,
});

const messageMatch = Type.Object({
  kind: Type.Union([Type.Literal("session"), Type.Literal("exchange")]),
  path: Type.String(),
  line: Type.Optional(Type.Integer()),
  host: identifier,
  id: Type.String(),
  sessionId: Type.String(),
  name: Type.String(),
  from: Type.String(),
  to: Type.String(),
  completed: Type.Boolean(),
  snippet: Type.String(),
  engine: engineSchema,
});

export const searchResultSchema = Type.Object({
  matches: Type.Array(Type.Union([docMatch, messageMatch])),
  total: Type.Integer(),
  nextOffset: Type.Union([Type.Integer(), Type.Null()]),
  engines: Type.Object({
    docs: Type.Optional(engineSchema),
    messages: Type.Optional(engineSchema),
  }),
  warnings: Type.Array(Type.String()),
});

export const searchDescription =
  "搜索工作区文档和跨宿主对话消息（.pbot/messages/，自动适配 qmd query、qmd search、rg），返回相对路径与行号供直接读取。";

export const searchParameters = Type.Object({
  query: nullable(Type.String({ description: "搜索关键词或自然语言问题。省略时列出最近会话消息或文档。" })),
  scope: nullable(Type.Union(searchScopes.map(v => Type.Literal(v)), {
    description: "搜索范围：all（默认，工作区文档与对话消息）、docs（仅工作区文档）、messages（仅对话消息）。",
  })),
  mode: nullable(Type.Union(searchModes.map(v => Type.Literal(v)), {
    description: "检索模式：auto（默认，文档优先 qmd query 自动降级 rg）、hybrid、bm25、exact（强制精确子串）。",
  })),
  pathPrefix: nullable(Type.String({ description: "按工作区相对路径前缀筛选文档，如 projects/ 或 knowledge/。" })),
  host: nullable(Type.String({ pattern: messageIdentifierPattern.source, description: "按消息来源宿主筛选，如 claude、pi。" })),
  sessionId: nullable(Type.String({ description: "按原始宿主会话 ID 筛选消息。" })),
  from: nullable(Type.String({ description: "消息时间区间起点（含），用 ISO 日期或时间。" })),
  to: nullable(Type.String({ description: "消息时间区间终点（含），仅填日期表示该日 UTC 零点。" })),
  offset: nullable(Type.Integer({ minimum: 0, maximum: 10_000_000, description: "翻页传上页的 nextOffset，默认 0。" })),
  limit: nullable(Type.Integer({ minimum: 1, maximum: searchPageLimits.max, description: `每页条数，默认 ${searchPageLimits.default}，最多 ${searchPageLimits.max}。` })),
}, { additionalProperties: false });

const valid = schema(searchParameters);

export function searchInput(value: unknown): WorkspaceSearchQuery {
  const args = inputObject(value, valid, "搜索参数格式无效");
  if (args.limit !== undefined) {
    requireThat((args.limit as number) <= searchPageLimits.max, `limit 最多 ${searchPageLimits.max}。`);
  }
  return pick(args, ["query", "scope", "mode", "pathPrefix", "host", "sessionId", "from", "to", "offset", "limit"]) as WorkspaceSearchQuery;
}
