import { searchFields, threadFields } from "./descriptions.js";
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
  expectedTurnId: Type.Optional(Type.String()),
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

const conversationPreviewSchema = Type.Object({
  host: identifier,
  date: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  branches: Type.Optional(Type.Integer()),
  matchedTurns: Type.Optional(Type.Integer()),
  omittedMatches: Type.Optional(Type.Integer()),
  timelines: Type.Array(Type.Object({
    branch: Type.Integer(),
    branchTurns: Type.Integer(),
    turns: Type.Array(Type.Object({
      turn: Type.Integer(),
      time: Type.Optional(Type.String()),
      completed: Type.Optional(Type.Literal(false)),
      match: Type.Optional(speakerSchema),
      snippet: Type.String(),
    }, { additionalProperties: false })),
    gaps: Type.Optional(Type.Array(Type.String())),
    read: readSchema,
  })),
}, { additionalProperties: false });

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
    items: Type.Union([Type.Array(conversationHitSchema), Type.Array(conversationPreviewSchema)]),
  }),
});

export const searchParameters = Type.Object({
  query: nullable(Type.String({ description: searchFields.query })),
  scope: nullable(Type.Union(searchScopes.map(v => Type.Literal(v)), {
    description: searchFields.scope,
  })),
  from: nullable(Type.String({ description: searchFields.from })),
  to: nullable(Type.String({ description: searchFields.to })),
  pathPrefix: nullable(Type.String({ description: searchFields.pathPrefix })),
  host: nullable(Type.String({ pattern: messageIdentifierPattern.source, description: searchFields.host })),
  exact: nullable(Type.Boolean({ description: searchFields.exact })),
  full: nullable(Type.Boolean({ description: searchFields.full })),
  sessionOffset: nullable(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: searchFields.sessionOffset })),
  limit: nullable(Type.Integer({
    minimum: 1,
    maximum: searchGroupLimits.max,
    description: searchFields.limit,
  })),
}, { additionalProperties: false });

const validSearch = schema(searchParameters);

export type SearchInput = WorkspaceSearchQuery & { full?: boolean };

export function searchInput(value: unknown): SearchInput {
  const args = inputObject(value, validSearch, "搜索参数格式无效");
  if (args.limit !== undefined) {
    requireThat((args.limit as number) <= searchGroupLimits.max, `limit 最多 ${searchGroupLimits.max}。`);
  }
  return pick(args, ["query", "scope", "from", "to", "pathPrefix", "host", "exact", "sessionOffset", "limit", "full"]) as SearchInput;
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
  id: Type.String({ minLength: 1, description: threadFields.id }),
  from: nullable(Type.String({ description: threadFields.from })),
  to: nullable(Type.String({ description: threadFields.to })),
  view: nullable(Type.Union(threadViews.map(v => Type.Literal(v)), {
    description: threadFields.view,
  })),
  branch: nullable(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: threadFields.branch })),
  before: nullable(Type.Integer({
    minimum: 0,
    maximum: threadLimits.maxBefore,
    description: threadFields.before,
  })),
  after: nullable(Type.Integer({
    minimum: 0,
    maximum: threadLimits.maxAfter,
    description: threadFields.after,
  })),
  expectedTurnId: nullable(Type.String({ minLength: 1, description: threadFields.expectedTurnId })),
  fromTurn: nullable(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: threadFields.fromTurn })),
  limit: nullable(Type.Integer({
    minimum: 1,
    maximum: threadLimits.maxTurns,
    description: threadFields.limit,
  })),
}, { additionalProperties: false });

const validThread = schema(threadParameters);

export function threadInput(value: unknown): WorkspaceThreadQuery {
  const args = inputObject(value, validThread, "对话回读参数格式无效");
  need<string>("workspace_thread", args, "id");
  return pick(args, ["id", "from", "to", "view", "branch", "before", "after", "expectedTurnId", "fromTurn", "limit"]) as unknown as WorkspaceThreadQuery;
}
