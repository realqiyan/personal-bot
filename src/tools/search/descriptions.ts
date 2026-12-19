import { searchGroupLimits, threadLimits } from "../../model/search.js";

/** Shared by native tools and the dependency-free stdio bridge. */
export function searchDescription(includeMessages: boolean): string {
  if (!includeMessages) return "当前只查工作区文档。省略关键词可浏览近期文档，按路径查看原文。";
  return "有关键词时默认查文档和历史对话，无关键词时默认浏览最近会话。文档按路径查看，对话命中附同分支上下文。时间筛选只影响对话。";
}

export const threadDescription =
  "回读一条对话分支。将 workspace_search 中该分支的 read 对象直接作为参数，续读用上页的 next。";

const timeFields = {
  from: "起始时间（含），用 ISO 日期或带时区的时间。",
  to: "截止时间（含）。纯日期按 UTC 零点计。",
};

export const searchFields = {
  query: "关键词或自然语言问题。",
  scope: "docs 查文档，messages 查对话，all 查两者。只传一类筛选条件时自动选该类。",
  ...timeFields,
  pathPrefix: "文档相对工作区的路径，如 projects/。",
  host: "对话来源，如 codex 或 pi。省略查全部宿主。",
  exact: "true 仅在本地按字面子串查找，忽略大小写。默认按相关性搜索，启用语义检索时会将查询发给配置的服务。",
  sessionOffset: "翻到下一批会话时保留查询条件，填上次返回的 nextSessionOffset。",
  limit: `每组上限，默认 ${searchGroupLimits.docsDefault} 篇文档、${searchGroupLimits.conversationsDefault} 场会话。`,
};

export const threadFields = {
  id: "会话 ID 默认分页。轮次 ID 默认看前后文，加 fromTurn 改为分页。",
  ...timeFields,
  view: "turns 看问答（默认），user_only 只看用户输入。",
  branch: "分支号从 1 起。默认选包含指定轮次的最近活跃分支。",
  before: `向前读几轮，默认 ${threadLimits.defaultBefore}。`,
  after: `向后读几轮，默认 ${threadLimits.defaultAfter}。`,
  fromTurn: "分页起始轮次，在所选时间范围内从 1 起算。补读 gaps 时填省略段的起始轮次。",
  limit: `每页轮数上限，turns 默认 ${threadLimits.defaultTurns}，user_only 默认 ${threadLimits.defaultUserOnlyTurns}。`,
};
