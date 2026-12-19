# 工作区搜索与对话消息

工作区启用后，Pi、dsh、Claude Code、Antigravity、Codex 和 Qoder CLI 将主会话问答保存在 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`。`workspace_search` 可查文档和历史对话，`workspace_thread` 可沿单条分支回读。

`features.messages: false` 停用消息采集和对话检索，仍可查文档。`features.search: false` 停用搜索和回读，消息采集由 `features.messages` 独立控制。[工作区配置](workspace-configuration.md)

## 从命中查看上下文

例如，用户先提出用 Orion 合并两份手册，稍后说“先停一下”，又问起 Orion。搜索 `Orion` 时，命中附近没有重复这个名称的发言也可能出现在摘要中。查看这些发言可以帮助判断暂停的对象和范围。

1. 在 `conversations.items[].timelines` 中按分支顺序读。`speaker` 标记命中字段，没有这个字段的轮次提供上下文。`completed` 表示该轮问答是否完成。
2. 将 `read` 传给 `workspace_thread` 回读问答。要补看某个 `gaps` 区间，把 `fromTurn` 设为该区间的起始轮次。只需浏览用户发言时，设 `view: "user_only"`。
3. 如果其他会话改用了不同的称呼，可以从原文选取“手册”等主题词再次搜索，或省略关键词按时间浏览。回顾过去时用 `to` 限定对话。文档展示当前内容，文件修改时间不能说明某项决定何时生效。

## 搜索工作区文档与对话

在工作区根目录运行以下命令，或用 `--workspace <目录>` 指定工作区。

```sh
pbot search "Orion" --json
pbot search "Orion" --to 2026-12-19T10:45:00+08:00 --json
pbot search --from 2026-12-19T10:30:00+08:00 --to 2026-12-19T12:00:00+08:00 --json
pbot search "出口节点" --scope docs --path projects/ --json
pbot search "invalid_grant" --scope messages --host dsh --exact --json
```

| `workspace_search` 参数 | 说明 |
| --- | --- |
| `query` | 关键词或自然语言问题。省略时浏览最近会话，指定 `scope: "docs"` 可浏览近期文档 |
| `scope` | `all`、`docs` 或 `messages`。默认 `all`，只传文档或对话筛选条件时自动收窄 |
| `from`、`to` | 对话事件时间范围，含边界。建议使用带时区的 ISO 时间，纯日期按当天 UTC 零点计 |
| `pathPrefix` / `--path` | 按工作区相对路径前缀筛选文档 |
| `host` | 按来源宿主筛选对话，例如 `pi`、`dsh`、`codex` |
| `exact` / `--exact` | 按字面子串匹配，忽略大小写，跳过向量请求。对话中分别匹配每次输入、回复或标题 |
| `limit` | 每组最大条数，默认文档 8 条、对话 6 场，最多 50 |
| `sessionOffset` / `--session-offset` | 仅翻对话页，保留原查询条件并传入 `conversations.nextSessionOffset` |

`summary` 列出查询范围、使用的引擎与诊断。`docs` 提供相对路径、行号、片段和文件系统时间，用宿主的读文件工具查看原文。`conversations` 按会话聚合，每条时间线按分支顺序列出轮次。会话起止时间覆盖当前时间窗内的可见活动。默认检索兼顾相关性和最近的用户命中，页内按命中时间倒序排列。

`conversations.truncated` 表示还有未展示的会话、分支、命中、轮次或被截短的片段。每场会话的 `matchedTurns` 和 `omittedMatches` 分别给出命中轮数和未展示的命中数。即使摘要没有截断，它也只覆盖召回的内容。

## 按分支回读

`workspace_thread` 接受搜索结果中的 `read` 或上页的 `next`。两者都保留原时间窗和分支定位信息。若分支变化导致定位失效，请重新搜索。终端使用 `pbot message thread`，将 ID 换成实际返回值。

```sh
pbot message thread pi-19-example --view user_only --branch 1 --from-turn 1 --json
pbot message thread pi-19-example --to 2026-12-19T10:45:00+08:00 --json
```

| 参数 | 说明 |
| --- | --- |
| `id` | 会话 ID 或轮次 ID |
| `from`、`to` | 与搜索使用相同的时间窗。分支号和轮次号按这个窗口内的记录计算 |
| `view` | `turns`（默认）返回问答，`user_only` 只看用户输入 |
| `branch` | 从 1 开始的分支号。默认选择含指定轮次且最近活跃的分支。多分支时查看 `branchesSummary` 中的分叉点和末次用户发言 |
| `before`、`after` | 传轮次 ID 时展开前后文，默认向前 1 轮、向后 6 轮 |
| `fromTurn` / `--from-turn`、`limit` | 按会话分页，或传轮次 ID 和 `fromTurn` 定位分支后分页。从第 1 轮起算，默认问答 10 轮、用户输入 50 轮，最多 100 轮。分页与前后文参数分开使用 |

一次问答可以有多次用户输入。`inputTimes` 与 `inputs` 按位置对应。时间窗跨过一轮问答时，只显示可确定落在窗口内的发言。缺少独立时间的追加输入只有在整轮都落入窗口时才可见。分页可能因内容长度提前结束，以 `next` 为准。助手回复被截短时有 `assistantTruncated` 标记。

Pi 与 dsh 聊天框可使用 `/pbot search`、`/pbot message search` 和 `/pbot message thread`。dsh 也可以从 Web 工作台的消息页浏览归档。

## 可选语义检索

本地词法检索即可使用上下文和分支回读。需要查找同义表达时，在工作区[配置 `search.embedding`](workspace-configuration.md#工作区搜索配置search)，执行 `pbot search index` 构建仓外索引。索引过程会将待嵌入的文档和对话片段发送给配置的服务。使用语义检索时，查询也会发给该服务。

新增或修改的资料立即参与词法检索，再次运行 `pbot search index` 更新向量。使用 `--status` 查看状态、`--rebuild` 重建、`--clear` 清理缓存。

## 检查状态与迁移旧归档

执行 `pbot message status`（或在 Pi、dsh 中输入 `/pbot message status`）查看消息归档数与待迁移文件数。若存在 0.4 遗留的 `.pbot/history/raw/` 原文，启动提示和搜索结果 `warnings` 会提醒迁移。在工作区根目录先预览，再执行迁移：

```sh
pbot message migrate --dry-run
pbot message migrate
```

迁移会把旧 `.pbot/history/raw/` 中的 `.json`/`.yaml`（拆分 `用户：\n` / `助手：\n` 为结构化 `inputs` 与 `assistant` 字段）转换为 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`，且不删除任何源文件；已迁移过的会话再次执行迁移会自动跳过（幂等），遇到目标同名但归属不同的文件时跳过并报告冲突。架构与数据契约见[消息归档与工作区搜索设计](../architecture/messages.md)。
