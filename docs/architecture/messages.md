# 消息归档与工作区搜索设计

消息模块把同一工作区各宿主的主会话问答保存为结构化 YAML 文件，供工作区搜索与回溯使用。绑定工作区的宿主和命令入口检查 `features.messages`（采集与消息检索）与 `features.search`（统一搜索工具），再把根目录传给服务。消息归档与锁均归该工作区所有。[宿主事件映射](extensibility.md) · [配置和使用](../guides/messages.md)

## 从事件到消息归档

[采集服务](../../src/services/messages/message-capture.ts)接受三种观察。输入与回复携带宿主和原生会话 ID，可附原生回合 ID。服务优先用回合 ID 关联追加输入、纯附件输入和最终回复。缺少回合 ID 时，回复关联最近未完成的输入，续跑回复直接更新已有 `assistant` 字段。会话快照直接传入原生消息 ID、结构化问答和已知分支。

[索引](../../src/services/messages/message-index.ts)为同一宿主、同一原生会话生成并保留稳定的归档 ID（`<dd>-<host>-<sessionId>`，无时间时为 `<host>-<sessionId>`）。每条问答以最后一个原生条目识别，分支数组保存已观察的顺序。后续快照扩展已有分支，适配器可指出被完整问答取代的未完成条目。Antigravity 仅能提供最后一次输入时，先记录为未完成观察。取得 transcript 后，按上次已知原生回合的位置和新增输入的次序核对这些观察，仅替换对应条目。相同问题的不同原生回合保留各自的 ID。每条问答将用户输入（`inputs: string[]`）与助手回答（`assistant?: string`）拆分为独立字段，另存起止时间及完成状态。

## 文件归属与存储路径

[MessageFiles](../../src/storage/message-files.ts)在当前根的 `.pbot/messages/` 下管理归档，通过 [atomic-yaml](../../src/storage/atomic-yaml.ts) 以多行块标量 YAML（`CORE_SCHEMA`）原子写入，避免单行 JSON 转义并保持 `rg` 与人工阅读友好。采集服务在宿主写锁内读取现状、合并观察并原子写入。同进程按宿主和目录排队，跨进程遇到已有写锁时有限重试。列表跳过个别无法解析的记录并报告诊断，其他会话仍可写入。

| 记录 | 相对 `.pbot/messages/` 的路径 | 归属 |
| --- | --- | --- |
| 对话消息归档 | `<yyyy>/<mm>/<dd>-<host>-<sessionId>.yaml` | 每个宿主写自己的主会话问答，跨日或跨月追加仍用原文件 |

归档按最早有效输入时间选择 UTC `<yyyy>/<mm>` 目录与 `<dd>` 日期前缀，缺少时间时使用 `unknown/<host>-<sessionId>.yaml`。用户显式执行迁移时，服务在迁移锁内逐项校验来源，将旧版 `.pbot/history/raw/` 中的 `.json`/`.yaml` 无损拆分并重命名写入 `.pbot/messages/` 目标路径；迁移只做复制写入、不删除原文件，重复执行保持幂等，遇到目标同名但归属不同的文件时跳过。[迁移实现](../../src/services/messages/message-migrate.ts)

## 工作区统一搜索

[工作区搜索服务](../../src/services/search/workspace-search.ts)同时服务 MCP 工具 `workspace_search`、Pi/dsh 原生工具 `workspace_search` 以及 `pbot search` CLI。搜索默认覆盖工作区文档与对话消息（`scope: "all"`），返回工作区相对路径、1-based 行号与内容片段，由模型使用宿主原生文件读取工具按需阅读完整内容。

文档检索按环境自动适配引擎：若 `search.engine` 未限定为 `rg` 且非 `exact` 模式，服务读取本机 `qmd` 配置中路径位于当前 `workspaceRoot` 内的集合，默认执行结构化 `qmd query`（`lex:` + `vec:` + `--no-rerank` + `--full-path` + `--format json`），不可用时自动降级为 `qmd search`（BM25），再降级为遵循 `.gitignore`/`.rgignore` 的 `rg`，最终回退 Node 扫描。`auto` 模式下 `qmd` 返回零命中时也会自动补查 `rg`，避免遗漏集合外的根目录文件或脚本。

消息检索由 [查询服务](../../src/services/messages/message-query.ts)提供，默认通过 `rg` 预筛 `.pbot/messages/**/*.yaml` 候选文件并在解析后做多词匹配与时间/宿主/会话筛选，定位出对应问答在 YAML 中的精确行号。dsh Web 工作台的消息页内部沿用只读会话/问答回读接口，不再向模型暴露独立的 `read` 工具。数据契约见[消息模型](../../src/model/message.ts)与[搜索模型](../../src/model/search.ts)。
