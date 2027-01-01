import { searchGroupLimits, threadLimits } from "../../model/search.js";

/** Shared by command validation and the stdio bridge. */
export const searchDescription =
  "检索工作区文档和跨宿主历史对话；对话结果附 read，直接传给 workspace_thread 回读原话。";

export const threadDescription =
  "回读历史对话原话。传 workspace_search 的 read，续读传上页的 next。";

const timeFields = {
  from: "对话起始时间（含），ISO 日期或带时区时间。",
  to: "对话截止时间（含）。纯日期只到 UTC 零点，查全天请写到当天末尾。",
};

export const searchFields = {
  query: "关键词或自然语言问题，省略时按时间浏览。",
  scope: "all 查两者，docs 仅文档，messages 仅对话；省略时按筛选条件推断，无 query 时浏览最近对话。",
  ...timeFields,
  pathPrefix: "文档相对路径前缀，如 projects/。",
  host: "仅筛对话来源宿主（如 codex、pi），默认全部。",
  full: "true 附归档路径、会话与轮次 ID 及完整时间；默认预览已含 read。",
  exact: "true 仅本地字面匹配（忽略大小写），查精确标识或避发语义查询时用；默认按相关性检索。",
  sessionOffset: "对话翻页传 nextSessionOffset，保留原条件。",
  limit: `每组上限，默认 ${searchGroupLimits.docsDefault} 篇文档、${searchGroupLimits.conversationsDefault} 场会话。`,
};

export const threadFields = {
  id: "会话 ID 用于分页；轮次 ID 默认看前后文，加 fromTurn 分页。",
  ...timeFields,
  view: "turns 看问答（默认），user_only 只看用户输入。",
  branch: "分支号（从 1 起），默认最近活跃分支。",
  before: `看前后文时向前读几轮，默认 ${threadLimits.defaultBefore}。`,
  after: `看前后文时向后读几轮，默认 ${threadLimits.defaultAfter}。`,
  expectedTurnId: "沿用 read 或 next 中的值，手动跳页时省略。",
  fromTurn: "分页起点（时间窗内从 1 起算）；补读搜索结果 gaps 时填缺段起点。",
  limit: `分页轮数上限，turns 默认 ${threadLimits.defaultTurns}，user_only 默认 ${threadLimits.defaultUserOnlyTurns}。`,
};
