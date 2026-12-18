import type { WorkspaceSearchResult, WorkspaceThreadResult } from "../../model/search.js";

function shortTime(iso?: string): string {
  if (!iso) return "";
  return iso.length >= 16 ? iso.slice(0, 16).replace("T", " ") : iso;
}

function shortDate(iso?: string): string {
  if (!iso) return "";
  return iso.length >= 10 ? iso.slice(0, 10) : iso;
}

function quoteInline(text: string): string {
  return text.replace(/\r?\n/g, "\n  > ").trim();
}

/** Render grouped workspace search results into compact, high-density Markdown without deep nested headings. */
export function renderSearchMarkdown(result: WorkspaceSearchResult): string {
  const lines: string[] = ["# 工作区搜索", ""];

  const metaParts: string[] = [];
  metaParts.push(result.summary.query ? `查询：\`${result.summary.query}\`` : "查询：（最近概览）");
  metaParts.push(`范围：${result.summary.scope}`);
  const enginePairs = Object.entries(result.summary.engines).filter(([, v]) => Boolean(v));
  if (enginePairs.length) {
    metaParts.push(`引擎：${enginePairs.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  if (result.summary.messageTimeRange) {
    const { from, to } = result.summary.messageTimeRange;
    metaParts.push(`对话时间窗：${from ?? "…"} ~ ${to ?? "…"}`);
  }
  lines.push(metaParts.join(" · "));

  if (result.summary.warnings.length) {
    lines.push("", ...result.summary.warnings.map(warning => `> 注意：${warning}`));
  }

  // Docs group
  if (result.summary.scope !== "messages" || result.docs.total > 0) {
    lines.push("", `## 文档（${result.docs.items.length} / 共 ${result.docs.total}${result.docs.truncated ? "，已截断" : ""}）`, "");
    if (!result.docs.items.length) {
      lines.push("（无匹配文档）");
    } else {
      result.docs.items.forEach((doc, index) => {
        const loc = doc.line !== undefined ? `${doc.path}:${doc.line}` : doc.path;
        const times: string[] = [];
        if (doc.createdAt) times.push(`创建 ${shortDate(doc.createdAt)}`);
        times.push(`更新 ${shortDate(doc.updatedAt)}`);
        if (doc.collection) times.push(`集合 ${doc.collection}`);
        if (doc.score !== undefined) times.push(`相关度 ${doc.score}`);
        lines.push(`${index + 1}. **${doc.title}** — \`${loc}\`（${times.join(" · ")}）`);
        if (doc.snippet.trim()) {
          lines.push(`  > ${quoteInline(doc.snippet)}`);
        }
      });
    }
  }

  // Conversations group
  if (result.summary.scope !== "docs" || result.conversations.totalSessions > 0) {
    const spanText = result.conversations.timeSpan
      ? `，跨度 ${shortDate(result.conversations.timeSpan.earliest)} ~ ${shortDate(result.conversations.timeSpan.latest)}`
      : "";
    lines.push(
      "",
      `## 历史对话（${result.conversations.items.length} / 共 ${result.conversations.totalSessions} 场会话、${result.conversations.totalExchanges} 轮${spanText}${result.conversations.truncated ? "，已截断" : ""}）`,
      "",
    );
    if (!result.conversations.items.length) {
      lines.push("（无匹配对话）");
    } else {
      result.conversations.items.forEach((conv, index) => {
        const branchTag = conv.branches > 1 ? ` · ${conv.branches} 条分支` : "";
        const statusTag = conv.completed ? "" : " · 未完成";
        const scoreTag = conv.score !== undefined ? ` · 相关度 ${conv.score}` : "";
        lines.push(
          `${index + 1}. **[${conv.host}] ${conv.title}**（${shortTime(conv.from)} ~ ${shortTime(conv.to)} · ${conv.turns} 轮${branchTag}${statusTag}${scoreTag}）`,
        );
        lines.push(`   - 会话 ID：\`${conv.id}\` · 文件：\`${conv.path}\``);
        for (const hit of conv.hits) {
          const forkTag = hit.forkBranches ? ` · 此后分化为 ${hit.forkBranches} 条分支` : "";
          const afterTag = hit.subsequentTurns > 0 ? ` · 后续 +${hit.subsequentTurns} 轮` : "";
          const doneTag = hit.completed ? "" : " · 未完成";
          const lineTag = hit.line !== undefined ? ` · 行 ${hit.line}` : "";
          lines.push(
            `   - 第 ${hit.turn}/${hit.branchTurns} 轮（${shortTime(hit.time)} · 命中: ${hit.speaker}${lineTag}${afterTag}${forkTag}${doneTag} · 轮次 ID: \`${hit.id}\`）`,
          );
          if (hit.snippet.trim()) {
            lines.push(`     > ${quoteInline(hit.snippet)}`);
          }
        }
        if (conv.followUps?.length) {
          const lastHit = conv.hits.at(-1);
          const extraNote = lastHit && lastHit.subsequentTurns > conv.followUps.length
            ? `（共 +${lastHit.subsequentTurns} 轮，显示紧邻与末轮，可用 workspace_thread 展开）`
            : "";
          lines.push(`   - 同分支后续用户轨迹${extraNote}：`);
          for (const item of conv.followUps) {
            lines.push(`     - 第 ${item.turn} 轮（${shortTime(item.time)}）：${item.preview}`);
          }
        }
      });
    }
  }

  return lines.join("\n");
}

/** Render a branch-aligned conversation thread into compact Markdown. */
export function renderThreadMarkdown(result: WorkspaceThreadResult): string {
  const branchLabel = result.unbranched && result.branch === 0
    ? `未归属分支记录（共 ${result.totalBranches} 条分支，当前显示 ${result.branchTurns} 轮）`
    : `分支 ${result.branch}/${result.totalBranches}（共 ${result.branchTurns} 轮${result.unbranched ? "，未分叉记录" : ""}）`;
  const lines: string[] = [
    `# 对话回读：[${result.host}] ${result.title}`,
    "",
    `会话 ID：\`${result.id}\` · 文件：\`${result.path}\` · 视图：${result.view} · ${branchLabel}`,
    `时间跨度：${shortTime(result.from)} ~ ${shortTime(result.to)}`,
  ];

  if (result.warnings.length) {
    lines.push("", ...result.warnings.map(warning => `> 注意：${warning}`));
  }

  if (result.branchesSummary?.length) {
    lines.push("", "## 分支概览", "");
    for (const item of result.branchesSummary) {
      const current = result.branch > 0 && item.branch === result.branch ? "（当前）" : "";
      const anchor = item.containsAnchor ? " · 含锚点" : "";
      const diverge = item.divergedAfterTurn ? ` · 第 ${item.divergedAfterTurn} 轮后分叉` : "";
      lines.push(
        `- 分支 ${item.branch}${current}：${item.turns} 轮 · ${shortTime(item.from)} ~ ${shortTime(item.to)}${diverge}${anchor} · 末轮：${item.lastUserPreview}`,
      );
    }
  }

  lines.push("", "## 分支时间线", "");
  if (result.hasMoreBefore) {
    lines.push("（前方仍有更早轮次）", "");
  }

  for (const turn of result.turns) {
    const anchorTag = turn.isAnchor ? " [锚点]" : "";
    const statusTag = turn.completed ? "" : " [未完成]";
    const lineTag = turn.line !== undefined ? ` · 行 ${turn.line}` : "";
    lines.push(`### 第 ${turn.turn}/${result.branchTurns} 轮${anchorTag}${statusTag}（${shortTime(turn.from)} ~ ${shortTime(turn.to)}${lineTag} · \`${turn.id}\`）`, "");
    if (turn.inputs.length) {
      for (const input of turn.inputs) {
        lines.push(`**用户**：${input}`, "");
      }
    } else {
      lines.push("**用户**：（无新输入，助手续跑）", "");
    }
    if (result.view === "turns" && turn.assistant !== undefined) {
      lines.push(`**助手**：${turn.assistant}`, "");
      if (turn.assistantTruncated) {
        lines.push(`> 助手回复过长已截断，可读取 \`${result.path}${turn.line ? `:${turn.line}` : ""}\` 查看原文。`, "");
      }
    }
  }

  if (result.hasMoreAfter) {
    lines.push(`（后方仍有更多轮次，可传 fromTurn=${result.nextTurn} 或调大 after 继续向后展开）`);
  }

  return lines.join("\n").trimEnd();
}
