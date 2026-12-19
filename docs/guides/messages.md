# 工作区搜索与对话消息

工作区启用后，Pi、dsh、Claude Code、Antigravity、Codex 和 Qoder CLI 将主会话问答保存在 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`。各宿主通过 `pbot` MCP 服务提供 `workspace_search` 和 `workspace_thread`。在 Pi 的 `/mcp` 中查看 `pbot`，工具名带有 `mcp__pbot__` 前缀。

`features.messages: false` 只停止记录新对话。已有对话仍可搜索、回读和建立语义索引。`features.search: false` 停用检索、回读和建库，保留归档状态查询、手动迁移和缓存清理。[工作区配置](workspace-configuration.md)

## 从搜索结果查到原话

`workspace_search` 分组返回文档和历史对话。文档按路径和行号打开原文。对话按会话和分支展示，`speaker` 标记命中字段，没有该标记的轮次是附近的上下文。`completed` 表示这轮问答是否完成。

例如，用户提出用 Orion 合并手册，随后说“先停一下”，后来又问起 Orion。搜索 `Orion` 时，结合前后发言核对暂停的对象和范围。要找其他会话里的后续讨论，可以改搜“手册”，或省略关键词按时间浏览。

| 想查看的内容 | MCP 调用方法 |
| --- | --- |
| 最近的文档或会话 | 调用 `workspace_search`，只传 `{"scope":"docs"}` 或 `{"scope":"messages"}` |
| 下一批匹配会话 | 保留原来的搜索参数，把 `nextSessionOffset` 的值填入 `sessionOffset` |
| 某条分支的问答 | 把该分支的 `read` 对象直接作为 `workspace_thread` 的参数，续读时改用返回的 `next` 对象 |
| `gaps` 中省略的第 4 至 7 轮 | 在该分支的 `read` 参数中去掉 `expectedTurnId`，设置 `fromTurn: 4` 和 `limit: 4`。只看用户发言时加 `view: "user_only"` |
| 某次命中的前后文 | 用那一轮的 `id`，保留原分支和时间范围。用 `before`、`after` 指定前后轮数，省略 `fromTurn`、`expectedTurnId` 和 `limit` |

## 搜索工作区文档与对话

文档默认包括 Markdown、纯文本、reStructuredText、AsciiDoc 和 Org 文件。可在[工作区搜索配置](workspace-configuration.md#工作区搜索配置search)里用 `search.extensions` 覆盖文件类型。

在工作区根目录运行以下命令，或用 `--workspace <目录>` 指定工作区。

```sh
pbot search "Orion" --json
pbot search --scope docs --json
pbot search "Orion" --to 2026-12-19T10:45:00+08:00 --json
pbot search --from 2026-12-19T10:30:00+08:00 --to 2026-12-19T12:00:00+08:00 --json
pbot search "出口节点" --scope docs --path projects/ --json
pbot search "invalid_grant" --scope messages --host dsh --exact --json
```

只有紧跟 `search` 的 `index` 和 `setup` 才是管理子命令。例如，`pbot search index --json` 更新索引，`pbot search --json index` 搜索关键词。脚本传入任意查询词时，将选项放在 `--` 前面，例如 `pbot search --json -- "$query"`。

| `workspace_search` 参数 | 说明 |
| --- | --- |
| `query` | 关键词或自然语言问题。省略可浏览近期内容 |
| `scope` | `docs` 查文档，`messages` 查对话，`all` 同时查两类。省略时按筛选条件选择。无筛选时，有关键词默认查两类（`all`），无关键词默认列最近会话 |
| `from`、`to` | 对话起止时间，含边界。建议用带时区的 ISO 时间，纯日期按当天 UTC 零点计。文档始终显示当前内容 |
| `pathPrefix` / `--path` | 按工作区相对路径前缀筛选文档 |
| `host` | 按来源宿主筛选对话，例如 `pi`、`dsh`、`codex` |
| `exact` / `--exact` | 按字面子串匹配，忽略大小写，跳过向量请求。对话中分别匹配每次输入、回复或标题 |
| `limit` | 每组最大条数，默认 8 篇文档、6 场会话，最多 50 |
| `sessionOffset` / `--session-offset` | 会话搜索的起始偏移量，默认 0 |

`summary` 列出查询范围、使用的引擎与诊断。`docs` 提供相对路径、行号、片段和文件系统时间。文档标题超过 160 个字符时显示省略号，可按路径查看完整原文。`conversations` 按会话聚合，每条时间线按分支顺序列出轮次。会话起止时间覆盖当前时间窗内的可见活动。默认检索兼顾相关性和最近的用户命中，页内按命中时间倒序排列。

`conversations.truncated` 表示还有未展示的会话、分支、命中、轮次或被截短的片段。每场会话的 `matchedTurns` 和 `omittedMatches` 分别给出命中轮数和未展示的命中数。只有返回 `nextSessionOffset` 时才有下一批会话。

## 按分支回读

在终端使用 `pbot message thread`，把以下示例中的会话 ID 或轮次 ID 换成搜索结果中的值。按 `read` 或 `next` 回读时，`id` 放在命令后，`fromTurn` 对应 `--from-turn`，`expectedTurnId` 对应 `--expected-turn-id`，其他字段使用同名选项。保留原来的分支和时间范围。若分支变化导致定位失效，请重新搜索。

```sh
pbot message thread pi-19-example --branch 1 --from-turn 4 --limit 4 --view user_only --json
pbot message thread pi-19-example:0:e7 --before 2 --after 3 --to 2026-12-19T10:45:00+08:00 --json
```

| 参数 | 说明 |
| --- | --- |
| `id` | 会话 ID 或轮次 ID |
| `from`、`to` | 与搜索使用相同的时间窗。分支号和轮次号按这个窗口内的记录计算 |
| `view` | `turns`（默认）返回问答，`user_only` 只看用户输入 |
| `branch` | 从 1 开始的分支号。默认选择含指定轮次且最近活跃的分支。多分支时查看 `branchesSummary` 中的分叉点和末次用户发言 |
| `before`、`after` | 传轮次 ID 时展开前后文，默认向前 1 轮、向后 6 轮 |
| `expectedTurnId` / `--expected-turn-id` | 使用 `read` 或 `next` 时保留，校验起始轮次。手动跳页或按命中 ID 展开上下文时省略 |
| `fromTurn` / `--from-turn`、`limit` | 按会话分页，或传轮次 ID 和 `fromTurn` 定位分支后分页。从第 1 轮起算，默认问答 10 轮、用户输入 50 轮，最多 100 轮。分页与前后文参数分开使用 |

一次问答可以有多次用户输入。`inputTimes` 与 `inputs` 按位置对应。多次输入命中时，按其中最新的有效时间排序。实时采集缺少原生时间时可使用首次采集时间，无法确定的历史时间保留为空。时间窗跨过一轮问答时，只显示可确定落在窗口内的发言。缺少独立时间的追加输入只有在整轮都落入窗口时才可见。分页可能因内容长度提前结束，以 `next` 为准。助手回复被截短时有 `assistantTruncated` 标记。

Pi 与 dsh 聊天框可使用 `/pbot search`、`/pbot message search` 和 `/pbot message thread`。dsh 也可以从 Web 工作台的消息页浏览归档。设置时间范围后，会话预览和关键词搜索都只显示范围内的发言。

## 可选语义检索

新对话写入归档后即可按原文搜索。需要查找同义表达时，可以配置嵌入服务。终端执行 `pbot status` 或在 Pi、dsh 中执行 `/pbot status` 查看当前模式。

在工作区根目录按以下步骤启用本机 Ollama。

1. 用 `ollama list` 查看模型。运行 `pbot search setup` 预览建议配置。首次默认使用本机 `qwen3-embedding:4b`，可以用 `--model` 指定已安装的其他模型。预览不联网、不写文件。
2. 核对服务地址和数据范围。建库会发送所选类型的工作区文本和已有对话片段，包括被 Git 忽略的文档和停止记录前的对话。语义检索会发送查询文本。资料含有私人信息时，请选用可信的本机服务。
3. 运行 `pbot search setup --apply`。如果预览时指定了其他选项，请保留它们。命令用固定测试文本试连，成功后保存设置。只想手动更新时加 `--manual`。
4. 下次启动会话时后台建立或更新索引。要立即索引全部资料，可运行 `pbot search index`。用 `pbot search index --status` 查看状态。

| 常见操作 | 终端命令 |
| --- | --- |
| 预览轻量模型 | `pbot search setup --model qwen3-embedding:0.6b` |
| 手动更新或中断后继续 | `pbot search index`。复用已有向量，只计算缺少的分块 |
| 查看进度 | `pbot search index --status`。可在另一个终端查看后台或手动任务 |
| 全量重建 | `pbot search index --rebuild` 确认工作区、服务和模型后丢弃检查点，从头计算。输入 `y` 或 `yes` 继续，回车取消。脚本须使用 `--rebuild --yes` |
| 清理索引缓存 | `pbot search index --clear` 同时清除正式索引和检查点。开启启动刷新时，下次会话会重新建库 |

手动更新时，终端显示已完成的分块数和总数，首批计算完成后显示速度和预计剩余时间。加 `--json` 时只输出最终结果。状态中的 `refreshing` 表示任务正在运行，`progress.completedChunks` 和 `progress.totalChunks` 表示这次构建的进度。顶层 `totalChunks` 是已生效的分块数，首次建库完成前为零。

每批最多 16 块，计算成功后自动保存。普通更新或全量重建中断后，执行 `pbot search index` 或等下次启动刷新即可继续。再次指定 `--rebuild` 会从头计算。更新报告中的 `reusedChunks` 包含从检查点恢复的 `resumedChunks`，`embeddedChunks` 是本次新计算的数量。完整更新后自动清理检查点。

启动刷新在后台运行。宿主提供会话 ID 时跳过当前对话，等另一场会话启动时再更新它的向量。已修改的文件在刷新前仍可按原文检索。并发启动时已有刷新任务会继续执行。状态中的 `lastStartupFailure` 表示最近一次未解决的启动刷新失败。遇到失败可直接运行手动更新命令查看具体原因。单份归档不可读时，搜索会跳过该归档并返回警告。恢复读取权限后运行 `pbot search index` 即可重试。

[其他服务和手工设置](workspace-configuration.md#工作区搜索配置search)

## 检查状态与迁移旧归档

执行 `pbot message status`（或在 Pi、dsh 中输入 `/pbot message status`）查看消息归档数与待迁移文件数。若存在 0.4 遗留的 `.pbot/history/raw/` 原文，启动提示和搜索结果 `warnings` 会提醒迁移。在工作区根目录先预览，再执行迁移：

```sh
pbot message migrate --dry-run
pbot message migrate
```

迁移会把旧 `.pbot/history/raw/` 中的 `.json`/`.yaml`（拆分 `用户：\n` / `助手：\n` 为结构化 `inputs` 与 `assistant` 字段）转换为 `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`，且不删除任何源文件；已迁移过的会话再次执行迁移会自动跳过（幂等），遇到目标同名但归属不同的文件时跳过并报告冲突。架构与数据契约见[消息归档与工作区搜索设计](../architecture/messages.md)。
