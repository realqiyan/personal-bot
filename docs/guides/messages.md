# 工作区搜索与对话消息

在已启用的工作区中，Pi、dsh、Claude Code、Antigravity、Codex 和 Qoder CLI 会把主会话问答以可读的多行 YAML 归档到 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`（用户输入与助手回答分别存于独立字段 `inputs` 与 `assistant`），并与工作区知识文档一起通过统一的 `workspace_search` 检索。`features.messages: false` 停用消息采集与消息检索；`features.search: false` 停用 `workspace_search` 工具与 `pbot search` 命令。[工作区配置](workspace-configuration.md)

## 搜索工作区文档与消息

所有宿主（Pi、dsh 原生工具以及 Claude Code、Antigravity、Codex、Qoder 的 MCP）统一提供 `workspace_search`。命中结果返回工作区相对路径（`path`）、1-based 行号（`line`）与正文片段（`snippet`），模型直接用宿主原生读文件工具读取对应位置，无需额外 `read` 工具。

终端可在工作区根目录执行以下命令（其他目录加 `--workspace <目录>`）：

```sh
pbot search "评审决定" --json
pbot search "Tailscale 出口节点" --scope docs --mode hybrid --json
pbot search "invalid_grant" --scope messages --mode exact --host dsh --limit 10 --json
```

| 参数 | 说明 |
| --- | --- |
| `query` | 搜索关键词或自然语言问题。省略时列出最近会话消息或文档 |
| `scope` | `all`（默认，同时检索工作区文档与对话消息）、`docs`（仅文档）、`messages`（仅对话消息） |
| `mode` | `auto`（默认，文档优先 `qmd query` 混合检索并自动降级为 `qmd search` / `rg` / Node）、`hybrid`、`bm25`、`exact`（强制 `rg` 精确子串匹配） |
| `pathPrefix` / `--path` | 按工作区相对路径前缀筛选文档，如 `projects/` 或 `knowledge/` |
| `host`、`sessionId`、`from`、`to` | 按来源宿主、原生会话 ID 与 ISO 时间区间（含边界）筛选对话消息 |
| `offset`、`limit` | 分页参数，默认每页 20 项，最多 50 项；续页传上页的 `nextOffset` |

文档检索自动发现本机 `qmd` 配置中属于当前工作区根目录的集合，默认使用带 `lex:`/`vec:` 前缀与 `--no-rerank` 的 `qmd query`，不触发本地改写模型下载；`qmd` 不可用、未配置当前工作区集合或零命中时自动降级到遵循 `.gitignore`/`.rgignore` 的 `rg` 与 Node 遍历。Pi 和 dsh 聊天框也提供 `/pbot search`，dsh 另可从 Web 工作台的消息页浏览对话记录。

## 检查状态与迁移旧归档

执行 `pbot message status`（或在 Pi、dsh 中输入 `/pbot message status`）查看消息归档数与待迁移文件数。若存在 0.4 遗留的 `.pbot/history/raw/` 原文，启动提示和搜索结果 `warnings` 会提醒迁移。在工作区根目录先预览，再执行迁移：

```sh
pbot message migrate --dry-run
pbot message migrate
```

迁移会把旧 `.pbot/history/raw/` 中的 `.json`/`.yaml`（拆分 `用户：\n` / `助手：\n` 为结构化 `inputs` 与 `assistant` 字段）转换为 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`，且不删除任何源文件；已迁移过的会话再次执行迁移会自动跳过（幂等），遇到目标同名但归属不同的文件时跳过并报告冲突。架构与数据契约见[消息归档与工作区搜索设计](../architecture/messages.md)。
