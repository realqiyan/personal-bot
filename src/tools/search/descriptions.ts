/** Shared by native tools and the dependency-free stdio bridge. */
export function searchDescription(includeMessages: boolean): string {
  if (!includeMessages) return "检索工作区文档，返回路径、行号和匹配片段。";
  return "检索文档和历史对话。timelines 按分支展示命中和附近上下文，gaps 标出省略轮次。需要原文时将 read 传给 workspace_thread。可更换关键词或按时间浏览其他会话。";
}
export const threadDescription =
  "按真实分支回读历史对话。可直接传搜索结果的 read 或上页的 next，保持时间窗和分支。轮次 ID 默认展开前 1 后 6 轮，fromTurn 改为分页。user_only 仅看用户输入，turns 可核对问答原文。";
export const fromDescription = "对话事件起点（含），ISO 日期或时间，仅作用于对话。";
export const toDescription = "对话事件截止点（含），ISO 日期或时间，纯日期按 UTC 零点计。文档为当前版本。";
export const fromTurnDescription = "时间窗内从 1 开始的分支轮次。传入时按页读取，可用轮次 ID 定位分支。";
export const sessionOffsetDescription = "对话分页起点，续页传 nextSessionOffset 并保留查询条件。";
