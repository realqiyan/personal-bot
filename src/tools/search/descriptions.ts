import { searchGroupLimits, threadLimits } from "../../model/search.js";

/** Shared by command validation and the stdio bridge. */
export const searchDescription =
  "检索工作区文档和跨宿主历史对话，返回匹配片段。用 workspace_thread 按分支核对原话。";

export const threadDescription =
  "回读对话分支。传入 workspace_search 返回的 read 对象，续读传上页的 next。";

const timeFields = {
  from: "对话起始时间（含），用 ISO 日期或带时区的时间。",
  to: "对话截止时间（含）。纯日期只到 UTC 零点，查全天请写到当天末尾。",
};

export const searchFields = {
  query: "关键词或自然语言问题，省略时按时间浏览。",
  scope: "docs 查文档，messages 查对话，all 查两者。默认按路径查文档，按时间、宿主或会话偏移查对话。无筛选时，有 query 查两者，否则查最近对话。",
  ...timeFields,
  pathPrefix: "文档相对路径前缀，如 projects/。",
  host: "对话来源宿主，如 codex、pi，默认全部。",
  full: "true 附归档路径、会话和轮次 ID、时间戳等定位信息。",
  exact: "true 在本地匹配字面子串，忽略大小写。默认按相关性搜索，语义检索会发送查询文本。",
  sessionOffset: "对话翻页传 nextSessionOffset，保留原条件。",
  limit: `每组上限，默认 ${searchGroupLimits.docsDefault} 篇文档、${searchGroupLimits.conversationsDefault} 场会话。`,
};

export const threadFields = {
  id: "会话 ID 用于分页。轮次 ID 可看该轮及前后文，加 fromTurn 则分页。",
  ...timeFields,
  view: "turns 看问答（默认），user_only 只看用户输入。",
  branch: "分支号，从 1 起。默认选最近活跃的分支。传轮次 ID 时，分支须包含该轮。",
  before: `看前后文时向前读几轮，默认 ${threadLimits.defaultBefore}。`,
  after: `看前后文时向后读几轮，默认 ${threadLimits.defaultAfter}。`,
  expectedTurnId: "沿用 read 或 next 中的值，手动跳页时省略。",
  fromTurn: "分页起点，时间窗内从第 1 轮算起。补读 gaps 时填缺段起点。",
  limit: `分页轮数上限，turns 默认 ${threadLimits.defaultTurns}，user_only 默认 ${threadLimits.defaultUserOnlyTurns}。`,
};
