import { fromDescription, fromTurnDescription, searchDescription, sessionOffsetDescription, threadDescription, toDescription } from "./descriptions.js";
import * as Type from "../typebox.js";
import { messageIdentifierPattern, requireThat } from "../../common/validation.js";
import { schema } from "../../common/schema.js";
import {
  conversationHitSpeakers,
  searchEngineNames,
  searchGroupLimits,
  searchScopes,
  threadLimits,
  threadViews,
  type WorkspaceSearchQuery,
  type WorkspaceThreadQuery,
} from "../../model/search.js";
import { inputObject, need, nullable, pick } from "../input.js";

const identifier = Type.String({ pattern: messageIdentifierPattern.source });
const engineSchema = Type.Union(searchEngineNames.map(v => Type.Literal(v)));
const speakerSchema = Type.Union(conversationHitSpeakers.map(v => Type.Literal(v)));

const docHitSchema = Type.Object({
  path: Type.String(),
  title: Type.String(),
  line: Type.Optional(Type.Integer()),
  snippet: Type.String(),
  createdAt: Type.Optional(Type.String()),
  updatedAt: Type.String(),
  score: Type.Optional(Type.Number()),
});

const readSchema = Type.Object({
  id: Type.String(),
  view: Type.Union(threadViews.map(v => Type.Literal(v))),
  branch: Type.Optional(Type.Integer()),
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  fromTurn: Type.Optional(Type.Integer()),
  limit: Type.Optional(Type.Integer()),
});

const timelineSchema = Type.Object({
  branch: Type.Integer(),
  branchTurns: Type.Integer(),
  turns: Type.Array(Type.Object({
    id: Type.String(),
    turn: Type.Integer(),
    from: Type.String(),
    to: Type.String(),
    speaker: Type.Optional(speakerSchema),
    completed: Type.Boolean(),
    line: Type.Optional(Type.Integer()),
    snippet: Type.String(),
    truncated: Type.Boolean(),
  })),
  gaps: Type.Array(Type.Object({ fromTurn: Type.Integer(), toTurn: Type.Integer() })),
  read: readSchema,
});

const conversationHitSchema = Type.Object({
  id: Type.String(),
  host: identifier,
  path: Type.String(),
  title: Type.String(),
  from: Type.String(),
  to: Type.String(),
  branches: Type.Integer(),
  score: Type.Optional(Type.Number()),
  matchedTurns: Type.Integer(),
  omittedMatches: Type.Integer(),
  timelines: Type.Array(timelineSchema),
});

export const searchResultSchema = Type.Object({
  summary: Type.Object({
    query: Type.String(),
    scope: Type.Union(searchScopes.map(v => Type.Literal(v))),
    messageTimeRange: Type.Optional(Type.Object({
      from: Type.Optional(Type.String()),
      to: Type.Optional(Type.String()),
    })),
    engines: Type.Object({
      docs: Type.Optional(engineSchema),
      messages: Type.Optional(engineSchema),
    }),
    warnings: Type.Array(Type.String()),
  }),
  docs: Type.Object({
    total: Type.Integer(),
    truncated: Type.Boolean(),
    items: Type.Array(docHitSchema),
  }),
  conversations: Type.Object({
    totalSessions: Type.Integer(),
    nextSessionOffset: Type.Optional(Type.Integer()),
    totalExchanges: Type.Integer(),
    truncated: Type.Boolean(),
    timeSpan: Type.Optional(Type.Object({
      earliest: Type.String(),
      latest: Type.String(),
    })),
    items: Type.Array(conversationHitSchema),
  }),
});

export { searchDescription, threadDescription };

export const searchParameters = Type.Object({
  query: nullable(Type.String({ description: "关键词或自然语言问题。省略时列出近期文档或最近会话概览。" })),
  scope: nullable(Type.Union(searchScopes.map(v => Type.Literal(v)), {
    description: "all（文档与对话）、docs（仅文档）、messages（仅对话）。默认 all，传单类筛选条件时自动收窄。",
  })),
  from: nullable(Type.String({ description: fromDescription })),
  to: nullable(Type.String({ description: toDescription })),
  pathPrefix: nullable(Type.String({ description: "按工作区相对路径前缀筛选文档，如 projects/ 或 areas/。" })),
  host: nullable(Type.String({ pattern: messageIdentifierPattern.source, description: "按对话来源宿主筛选，如 pi、antigravity、dsh、claude，省略查全部。" })),
  exact: nullable(Type.Boolean({ description: "默认 false（智能混合与分词检索）；true 时执行严格字面子串匹配（不区分大小写）。" })),
  sessionOffset: nullable(Type.Integer({ minimum: 0, description: sessionOffsetDescription })),
  limit: nullable(Type.Integer({
    minimum: 1,
    maximum: searchGroupLimits.max,
    description: `每组最大条数（默认 docs ${searchGroupLimits.docsDefault}、conversations ${searchGroupLimits.conversationsDefault}，上限 ${searchGroupLimits.max}）。`,
  })),
}, { additionalProperties: false });

const validSearch = schema(searchParameters);

export function searchInput(value: unknown): WorkspaceSearchQuery {
  const args = inputObject(value, validSearch, "搜索参数格式无效");
  if (args.limit !== undefined) {
    requireThat((args.limit as number) <= searchGroupLimits.max, `limit 最多 ${searchGroupLimits.max}。`);
  }
  return pick(args, ["query", "scope", "from", "to", "pathPrefix", "host", "exact", "sessionOffset", "limit"]) as WorkspaceSearchQuery;
}

const branchSummarySchema = Type.Object({
  branch: Type.Integer(),
  turns: Type.Integer(),
  from: Type.String(),
  to: Type.String(),
  divergedAfterTurn: Type.Optional(Type.Integer()),
  containsAnchor: Type.Optional(Type.Boolean()),
  lastUserPreview: Type.String(),
});

const threadTurnSchema = Type.Object({
  id: Type.String(),
  turn: Type.Integer(),
  from: Type.String(),
  to: Type.String(),
  completed: Type.Boolean(),
  line: Type.Optional(Type.Integer()),
  isAnchor: Type.Optional(Type.Boolean()),
  inputs: Type.Array(Type.String()),
  inputTimes: Type.Optional(Type.Array(Type.String())),
  assistant: Type.Optional(Type.String()),
  assistantTruncated: Type.Optional(Type.Boolean()),
});

export const threadResultSchema = Type.Object({
  id: Type.String(),
  host: identifier,
  path: Type.String(),
  title: Type.String(),
  from: Type.String(),
  to: Type.String(),
  view: Type.Union(threadViews.map(v => Type.Literal(v))),
  branch: Type.Integer(),
  totalBranches: Type.Integer(),
  branchTurns: Type.Integer(),
  unbranched: Type.Optional(Type.Boolean()),
  hasMoreBefore: Type.Boolean(),
  hasMoreAfter: Type.Boolean(),
  next: Type.Optional(readSchema),
  turns: Type.Array(threadTurnSchema),
  branchesSummary: Type.Optional(Type.Array(branchSummarySchema)),
  warnings: Type.Array(Type.String()),
});

export const threadParameters = Type.Object({
  id: Type.String({ minLength: 1, description: "会话 ID（archiveId）或命中轮次 ID（exchangeId），从 workspace_search 结果获取。" }),
  from: nullable(Type.String({ description: fromDescription })),
  to: nullable(Type.String({ description: toDescription })),
  view: nullable(Type.Union(threadViews.map(v => Type.Literal(v)), {
    description: "turns（默认，返回完整问答）或 user_only（仅返回用户发言轨迹，适合快速扫读长会话反转）。",
  })),
  branch: nullable(Type.Integer({ minimum: 1, description: "多分支对话的 1-based 分支序号，省略时默认选最新活动分支。" })),
  before: nullable(Type.Integer({
    minimum: 0,
    maximum: threadLimits.maxBefore,
    description: `以 exchangeId 为锚点时向前包含的轮数，默认 ${threadLimits.defaultBefore}。`,
  })),
  after: nullable(Type.Integer({
    minimum: 0,
    maximum: threadLimits.maxAfter,
    description: `以 exchangeId 为锚点时向后包含的轮数，默认 ${threadLimits.defaultAfter}。`,
  })),
  fromTurn: nullable(Type.Integer({ minimum: 1, description: fromTurnDescription })),
  limit: nullable(Type.Integer({
    minimum: 1,
    maximum: threadLimits.maxTurns,
    description: `分页读取的返回轮数（turns 默认 ${threadLimits.defaultTurns}，user_only 默认 ${threadLimits.defaultUserOnlyTurns}）。`,
  })),
}, { additionalProperties: false });

const validThread = schema(threadParameters);

export function threadInput(value: unknown): WorkspaceThreadQuery {
  const args = inputObject(value, validThread, "对话回读参数格式无效");
  need<string>("workspace_thread", args, "id");
  return pick(args, ["id", "from", "to", "view", "branch", "before", "after", "fromTurn", "limit"]) as unknown as WorkspaceThreadQuery;
}
