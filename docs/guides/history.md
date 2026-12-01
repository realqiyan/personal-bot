# 历史对话

在已启用的工作区中，Pi、dsh、Claude Code、Antigravity、Codex 和 Qoder CLI 可把主会话问答归档到 `.pbot/history/`，供其他宿主查询。历史默认开启。在 `.pbot/config.json` 中设置 `features.history: false` 可停用采集、检索和摘要。[工作区配置](workspace-configuration.md)

## 查找并回读问答

在工作区根目录执行以下命令。第一条返回匹配记录及其 `id`，把所需的 ID 填入第二条即可读取正文。其他目录可加 `--workspace <目录>` 指定目标根。

```sh
pbot history search "评审决定" --dimension raw --limit 10 --json
pbot history read "<节点ID>" --json
```

| 操作 | 宿主内的入口 | 参数和返回值 |
| --- | --- | --- |
| 搜索或列出记录 | Pi/dsh 的 `pbot_history` 使用 `action: "search"`，其他宿主用 MCP 的 `history_search` | 传 `query` 匹配连续文本，忽略大小写。省略关键词列会话，指定摘要维度则列该维度的摘要。可按 `host`、`sessionId`、`dimension`、`from`、`to` 筛选。默认每页 20 项，最多 50 项 |
| 回读节点 | Pi/dsh 使用 `action: "read"`，其他宿主用 `history_read` | 传匹配结果的 `id`。正文默认每页 12000 个 UTF-16 单元，最多 24000。子节点每页 20 项，按返回的 ID 可以继续回读 |
| 继续翻页 | 使用同一查询或读取入口 | 把 `nextOffset` 作为下次的 `offset`，把 `nextChildrenOffset` 作为 `childrenOffset`。终端对应 `--offset`、`--children-offset` |

终端搜索用 `--session-id` 指定原生会话 ID。`--dimension raw` 查原文，`--dimension session` 和 `--dimension monthly` 查对应摘要。搜索关键词时省略维度会查询全部维度。`--from`、`--to` 包含边界，建议使用带时区的 ISO 时间。结果中的 `warnings` 可包含损坏记录或其他布局下未纳入查询的记录。dsh 也可从 Web 工作台的历史页查看。

## 生成摘要

先执行 `pbot history status` 查看当前布局、原始会话数、已就绪和待处理项。需要整理时执行 `pbot history summary`。Pi 和 dsh 聊天框中的 `/pbot history status` 和 `/pbot history summary` 提供相同操作。

```sh
pbot history list
pbot history summary session
pbot history summary --backend pi --model provider/model --thinking low
```

`list` 列出可用维度。省略维度时，默认年月布局依次整理会话摘要和月度摘要。`--force` 强制重建所选维度。摘要使用已安装、已认证的 ACP 后端，默认是 Pi，模型沿用后端设置。持久配置可指定 `summary.backend`、`model`、`thinking` 和 `concurrency`（默认 3，可设 1–8）。终端参数可以覆盖本次执行的后端、模型和思考级别。[配置示例](workspace-configuration.md)

CLI 默认输出缩进 JSON，`--json` 输出单行 JSON，进度和诊断写入 stderr。有摘要项失败时，终端退出码非零，报告列出失败项。按 Ctrl-C 取消后可重新运行，已发布的结果可复用。原文已积累至少七天、近七天没有更新摘要且仍有待处理项时，宿主启动时会提示整理历史。

## 迁移旧的平铺归档

新工作区默认按 UTC 年月读写历史。若有旧的平铺归档，启动提醒或查询结果会标明待迁移的文件数。在工作区根目录先预览，再执行迁移。

```sh
pbot history migrate --dry-run
pbot history migrate
```

报告分别列出已移动、目标冲突和出错的文件。有冲突或错误时，终端退出码非零。若继续使用平铺归档，设置 `history.layout: "flat"`。布局、数据归属及摘要扩展接口见[历史设计](../architecture/history.md)。终端版本选择与安装见 [CLI 与安装管理](../architecture/cli.md)。
