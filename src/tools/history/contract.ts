import * as Type from "../typebox.js";
import { historyPageLimits, type HistoryHost, type HistoryQuery } from "../../model/history.js";
import { historyIdentifierPattern, requireThat } from "../../common/validation.js";
import { schema } from "../../common/schema.js";
import { inputObject, need, nullable, pick } from "../input.js";

const identifier = Type.String({ pattern: historyIdentifierPattern.source });
const nullableOffset = Type.Union([Type.Integer(), Type.Null()]);
const node = Type.Object({
  host: identifier,
  id: Type.String(),
  kind: Type.Union([Type.Literal("session"), Type.Literal("exchange"), Type.Literal("summary")], {
    description: "session 为会话，summary 为摘要，exchange 为单轮问答原文。",
  }),
  dimension: Type.Optional(identifier),
  sessionId: Type.String(),
  name: Type.String(),
  preview: Type.String(),
  from: Type.String(),
  to: Type.String(),
  ready: Type.Boolean({ description: "正文或摘要是否已生成。" }),
  completed: Type.Boolean({ description: "false 表示会话或问答中断或未完成。" }),
});

export const historyResultSchema = Type.Object({
  matches: Type.Optional(Type.Array(Type.Object({
    ...node.properties,
    snippet: Type.String(),
    parents: Type.Array(Type.String()),
  }))),
  total: Type.Optional(Type.Integer()),
  nextOffset: Type.Optional(nullableOffset),
  node: Type.Optional(Type.Object({
    ...node.properties,
    text: Type.String(),
    totalLength: Type.Integer(),
    nextOffset: nullableOffset,
    parents: Type.Array(node),
    children: Type.Array(node),
    nextChildrenOffset: nullableOffset,
    source: Type.Object({
      host: identifier,
      sessionId: Type.String({ description: "原始宿主会话 ID。" }),
      entryIds: Type.Array(Type.String()),
      dimension: Type.Optional(identifier),
    }),
    warnings: Type.Array(Type.String()),
  })),
  warnings: Type.Array(Type.String()),
});

export const historyDescription =
  "查找工作区各宿主归档的问答和摘要。沿子节点可从月度汇总查到会话摘要和原始问答。";

export const historyParameters = Type.Object({
  action: Type.Union([Type.Literal("search"), Type.Literal("read")], {
    description: "search 搜索或列出记录，read 按 id 读取正文和上下级。",
  }),
  host: nullable(Type.String({ pattern: historyIdentifierPattern.source, description: "来源宿主，如 pi 或 claude。可筛选搜索结果或区分重名节点。" })),
  dimension: nullable(Type.String({ pattern: historyIdentifierPattern.source, description: "search 的范围。raw 为原始问答，session、monthly 等为摘要维度。关键词搜索默认查全部。" })),
  query: nullable(Type.String({ description: "search 匹配连续文本，忽略大小写。省略时列会话，指定摘要维度则列该维度的摘要。" })),
  sessionId: nullable(Type.String({ description: "search 按原始会话 ID 筛选。" })),
  from: nullable(Type.String({ description: "search 时间区间起点（含），用 ISO 日期或时间。" })),
  to: nullable(Type.String({ description: "search 时间区间终点（含），仅填日期表示该日 UTC 零点。" })),
  id: nullable(Type.String({ description: "read 必填。使用搜索结果、父节点或子节点的 id。" })),
  offset: nullable(Type.Integer({ minimum: 0, description: "翻页传上页的 nextOffset。search 按条目，read 按正文字符，默认从 0 开始。" })),
  limit: nullable(Type.Integer({ minimum: 1, maximum: historyPageLimits.read.max, description: `search 每页默认 ${historyPageLimits.search.default} 条，最多 ${historyPageLimits.search.max} 条。read 每页默认 ${historyPageLimits.read.default} 个字符。` })),
  childrenOffset: nullable(Type.Integer({ minimum: 0, description: "read 的子节点起点，默认 0。翻页传上页的 nextChildrenOffset。" })),
}, { additionalProperties: false });

export type HistoryInput =
  | ({ action: "search" } & HistoryQuery)
  | { action: "read"; id: string; host?: HistoryHost; offset?: number; limit?: number; childrenOffset?: number };

const valid = schema(historyParameters);

export function historyInput(value: unknown): HistoryInput {
  const args = inputObject(value, valid, "历史参数格式无效");
  if (args.action === "search") {
    const limit = args.limit === undefined ? historyPageLimits.search.default : args.limit as number;
    requireThat(limit <= historyPageLimits.search.max, `search 的 limit 最多 ${historyPageLimits.search.max}。`);
    return {
      action: "search",
      ...(pick(args, ["host", "dimension", "query", "sessionId", "from", "to", "offset", "limit"]) as
        Omit<Extract<HistoryInput, { action: "search" }>, "action">),
    };
  }
  if (args.action === "read") {
    return {
      action: "read",
      id: need("read", args, "id"),
      ...(pick(args, ["host", "offset", "limit", "childrenOffset"]) as
        Omit<Extract<HistoryInput, { action: "read" }>, "action" | "id">),
    };
  }
  throw new Error("未知的历史 action。");
}
