import { searchGroupLimits, threadLimits } from "../../model/search.js";

/** Shared by command validation and the stdio bridge. */
export const searchDescription =
  "续做项目、查证以往决定时检索工作区文档和跨宿主历史对话。省略 query 浏览最近对话（scope=docs 浏览文档）。时间筛选只影响对话。用 workspace_thread 回读对话原文。";

export const threadDescription =
  "回读一条对话分支。直接传入 workspace_search 返回的 read 对象，续读传上页的 next。";

const timeFields = {
  from: "起始时间（含），ISO 日期或带时区时间。",
  to: "截止时间（含）。纯日期仅到 UTC 00:00，含当天请写完整时间。",
};

export const searchFields = {
  query: "关键词或自然语言问题。",
  scope: "docs 仅文档，messages 仅对话，all 两者。省略时仅传文档或对话筛选则自动缩到对应范围。",
  ...timeFields,
  pathPrefix: "文档相对路径前缀，如 projects/。",
  host: "对话来源宿主，如 codex、pi；省略查全部。",
  full: "true 附完整定位信息、时间和评分。",
  exact: "true 仅本地字面子串匹配（忽略大小写）；默认按相关性搜索，启用语义检索时会发送查询。",
  sessionOffset: "对话翻页偏移，填上次的 nextSessionOffset 并保留原条件。",
  limit: `每组上限，默认 ${searchGroupLimits.docsDefault} 篇文档、${searchGroupLimits.conversationsDefault} 场会话。`,
};

export const threadFields = {
  id: "会话 ID 默认分页；轮次 ID 默认看前后文，传 fromTurn 改为分页。",
  ...timeFields,
  view: "turns 看问答（默认），user_only 只看用户输入。",
  branch: "分支号（从 1 起），默认选匹配轮次的最近活跃分支。",
  before: `仅轮次前后文模式有效，向前读几轮，默认 ${threadLimits.defaultBefore}。`,
  after: `仅轮次前后文模式有效，向后读几轮，默认 ${threadLimits.defaultAfter}。`,
  expectedTurnId: "传 read 或 next 时原样保留，手动跳页时省略。",
  fromTurn: "分页起始轮次（时间窗内从 1 起算）；补读返回中的 gaps 省略段时填其起点。",
  limit: `分页轮数上限，turns 默认 ${threadLimits.defaultTurns}，user_only 默认 ${threadLimits.defaultUserOnlyTurns}。`,
};
