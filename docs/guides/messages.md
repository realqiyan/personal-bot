# 工作区搜索与对话消息

在已启用的工作区中，Pi、dsh、Claude Code、Antigravity、Codex 和 Qoder CLI 会把主会话问答以可读的多行 YAML 归档到 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`（用户输入与助手回答分别存于独立字段 `inputs` 与 `assistant`），并与工作区知识文档一起通过统一的 `workspace_search` 检索、通过 `workspace_thread` 按真实分支时间线回读。`features.messages: false` 停用消息采集、消息检索与 `workspace_thread`；`features.search: false` 停用 `workspace_search`、`workspace_thread` 与 `pbot search` 命令。[工作区配置](workspace-configuration.md)

## 搜索工作区文档与历史对话

所有宿主（Pi、dsh 原生工具以及 Claude Code、Antigravity、Codex、Qoder 的 MCP）统一提供 `workspace_search`（单一搜索入口）与 `workspace_thread`（按分支回读单场对话）。

`workspace_search` 将结果清晰分为 `summary`、`docs` 与 `conversations` 三组：

- **文档组（`docs`）**：返回工作区相对路径（`path`）、行号（`line`）、片段与文件系统客观时间（`createdAt`、`updatedAt`，不解析文件名日期；跨机器检出仓库后文件系统时间反映本地检出时间），直接用宿主原生读文件工具查看原文。
- **历史对话组（`conversations`）**：按会话聚合、按最新活动时间倒序呈现；每场会话列出最具代表性的命中轮次（标明 `speaker` 命中角色、所在分支轮次 `turn/branchTurns`、后续轮数 `subsequentTurns` 与分叉数 `forkBranches`），并在存在后续轮次时自动附带同分支后续用户轨迹（`followUps`），帮助第一时间发现同一会话内的推翻或变更。

终端可在工作区根目录执行以下命令（其他目录加 `--workspace <目录>`）：

```sh
pbot search "评审决定" --json
pbot search "Tailscale 出口节点" --scope docs --json
pbot search "invalid_grant" --scope messages --exact --host dsh --limit 10 --json
pbot message thread pi-18-01a28a1d --view user_only --json
pbot message index --json
```

如需为历史对话启用语义混合检索（复用本机已配置的 `qmd` 与本地嵌入服务），可执行 `pbot message index` 在仓外受限目录增量构建隔离消息索引（不触碰仓库文件与正式文档 `qmd` 索引）；未构建索引时自动使用词法检索。构建后，新写入尚未同步的对话仍通过热尾实时补扫即时可见。可用 `pbot message index --status` 查看索引状态、`--rebuild` 重建、`--no-embed` 仅建 BM25，或 `--clear` 一键清理仓外缓存。

| `workspace_search` 参数 | 说明 |
| --- | --- |
| `query` | 关键词或自然语言问题。省略时列出近期文档或最近会话概览 |
| `scope` | `all`（默认，同时检索文档与对话）、`docs`（仅文档）、`messages`（仅对话）；传单类筛选条件时自动收窄 |
| `from`、`to` | 对话发生时间区间（含边界，ISO 日期或时间；纯日期按当天 UTC 零点计）。仅筛选历史对话，不过滤文档 |
| `pathPrefix` / `--path` | 按工作区相对路径前缀筛选文档，如 `projects/` 或 `knowledge/` |
| `host` | 按对话来源宿主筛选，如 `pi`、`antigravity`、`dsh`、`claude` |
| `exact` / `--exact` | 默认 `false`（文档走 `qmd` 混合检索并自动降级，对话走中英文分词与角色加权检索）；`true` 时严格字面子串匹配 |
| `limit` | 每组返回上限（默认文档 8 条、对话 6 场，最多 50） |

文档检索自动发现本机 `qmd` 配置中属于当前工作区根目录的集合，默认使用带 `lex:`/`vec:` 前缀与 `--no-rerank` 的 `qmd query`，不触发本地改写模型下载；当集合仅覆盖子目录时，并行对集合外文件（如根目录 `AGENTS.md`）做轻量 `rg` 补查并合并；`qmd` 不可用或未配置集合时自动降级到遵循 `.gitignore`/`.rgignore` 的 `rg` 与 Node 遍历。

## 按分支回读历史对话

当搜索结果提示某场对话存在后续轮次（`subsequentTurns > 0`）或多条分支时，使用 `workspace_thread`（或终端 `pbot message thread <ID>`）沿真实分支顺序展开，避免按行号读多分支 YAML 造成串分支：

| `workspace_thread` 参数 | 说明 |
| --- | --- |
| `id` | 会话 ID（`archiveId`）或命中轮次 ID（`exchangeId`），来自 `workspace_search` 结果 |
| `view` | `turns`（默认，返回完整问答）或 `user_only`（仅返回用户发言轨迹，适合快速扫读长会话反转） |
| `branch` | 多分支会话的 1-based 分支序号；省略时默认选最新活动分支，并在 `branchesSummary` 返回全部分支概览与分叉点 |
| `before`、`after` | 以 `exchangeId` 为锚点时的前后展开轮数，默认 `before: 1`、`after: 6`（优先向后核验） |
| `fromTurn`、`limit` | 按 `archiveId` 浏览长会话时的 1-based 起始轮次与返回条数（`turns` 默认 10、`user_only` 默认 50） |

Pi 和 dsh 聊天框提供 `/pbot search` 与 `/pbot message search | thread`，dsh 另可从 Web 工作台的消息页浏览对话记录。

## 检查状态与迁移旧归档

执行 `pbot message status`（或在 Pi、dsh 中输入 `/pbot message status`）查看消息归档数与待迁移文件数。若存在 0.4 遗留的 `.pbot/history/raw/` 原文，启动提示和搜索结果 `warnings` 会提醒迁移。在工作区根目录先预览，再执行迁移：

```sh
pbot message migrate --dry-run
pbot message migrate
```

迁移会把旧 `.pbot/history/raw/` 中的 `.json`/`.yaml`（拆分 `用户：\n` / `助手：\n` 为结构化 `inputs` 与 `assistant` 字段）转换为 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`，且不删除任何源文件；已迁移过的会话再次执行迁移会自动跳过（幂等），遇到目标同名但归属不同的文件时跳过并报告冲突。架构与数据契约见[消息归档与工作区搜索设计](../architecture/messages.md)。
