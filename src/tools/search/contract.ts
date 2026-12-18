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
  "搜索工作区文档和跨宿主历史对话，返回匹配片段、工作区相对路径和行号，便于直接读取原文。";

export const searchParameters = Type.Object({
  query: nullable(Type.String({ description: "关键词或自然语言问题。省略时列出最近对话；查文档时按路径列出文件。" })),
  scope: nullable(Type.Union(searchScopes.map(v => Type.Literal(v)), {
    description: "all（文档与对话）、docs（仅文档）、messages（仅对话）。默认 all，传单类筛选条件时自动收窄。",
  })),
  mode: nullable(Type.Union(searchModes.map(v => Type.Literal(v)), {
    description: "auto（默认，文档优先混合检索）、hybrid（语义与词法混合）、bm25（关键词相关性）、exact（精确子串，不区分大小写）。hybrid 与 bm25 仅作用于文档。",
  })),
  pathPrefix: nullable(Type.String({ description: "按工作区相对路径前缀筛选文档，如 projects/ 或 knowledge/。" })),
  host: nullable(Type.String({ pattern: messageIdentifierPattern.source, description: "按对话来源宿主筛选，如 claude、pi，省略查全部。" })),
  sessionId: nullable(Type.String({ description: "按宿主会话 ID 筛选对话。" })),
  from: nullable(Type.String({ description: "对话时间起点（含），ISO 日期或时间。" })),
  to: nullable(Type.String({ description: "对话时间终点（含），ISO 日期或时间；仅填日期按当天 UTC 零点计，含当天全天请填次日或完整时间。" })),
  offset: nullable(Type.Integer({ minimum: 0, maximum: 10_000_000, description: "翻页传上页的 nextOffset，默认 0。" })),
  limit: nullable(Type.Integer({ minimum: 1, maximum: searchPageLimits.max, description: `每页条数，默认 ${searchPageLimits.default}。` })),
}, { additionalProperties: false });

const valid = schema(searchParameters);

export function searchInput(value: unknown): WorkspaceSearchQuery {
  const args = inputObject(value, valid, "搜索参数格式无效");
  if (args.limit !== undefined) {
    requireThat((args.limit as number) <= searchPageLimits.max, `limit 最多 ${searchPageLimits.max}。`);
  }
  return pick(args, ["query", "scope", "mode", "pathPrefix", "host", "sessionId", "from", "to", "offset", "limit"]) as WorkspaceSearchQuery;
}
