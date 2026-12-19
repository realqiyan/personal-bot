# 消息归档与工作区搜索设计

消息模块把同一工作区各宿主的主会话问答保存为结构化 YAML 文件，供工作区搜索与分支回溯使用。绑定工作区的宿主和命令入口检查 `features.messages`（采集、消息检索与分支回读）与 `features.search`（统一搜索工具与分支回读工具），再把根目录传给服务。消息归档与锁均归该工作区所有。[宿主事件映射](extensibility.md) · [配置和使用](../guides/messages.md)

## 从事件到消息归档

[采集服务](../../src/services/messages/message-capture.ts)接受三种观察。输入与回复携带宿主和原生会话 ID，可附原生回合 ID。服务优先用回合 ID 关联追加输入、纯附件输入和最终回复。缺少回合 ID 时，回复关联最近未完成的输入，续跑回复直接更新已有 `assistant` 字段。会话快照直接传入原生消息 ID、结构化问答和已知分支。

[索引](../../src/services/messages/message-index.ts)为同一宿主、同一原生会话生成并保留稳定的归档 ID（`<host>-<dd>-<sessionId>`，无时间时为 `<host>-<sessionId>`）。每条问答以最后一个原生条目识别，分支数组保存已观察的顺序。后续快照扩展已有分支，适配器可指出被完整问答取代的未完成条目。Antigravity 仅能提供最后一次输入时，先记录为未完成观察。取得 transcript 后，按上次已知原生回合的位置和新增输入的次序核对这些观察，仅替换对应条目。相同问题的不同原生回合保留各自的 ID。每条问答将用户输入（`inputs: string[]`）与助手回答（`assistant?: string`）拆分为独立字段，另存起止时间及完成状态。

## 文件归属与存储路径

[MessageFiles](../../src/storage/message-files.ts)在当前根的 `.pbot/messages/` 下管理归档，通过 [atomic-yaml](../../src/storage/atomic-yaml.ts) 以多行块标量 YAML（`CORE_SCHEMA`）原子写入，避免单行 JSON 转义并保持 `rg` 与人工阅读友好。采集服务在宿主写锁内读取现状、合并观察并原子写入。同进程按宿主和目录排队，跨进程遇到已有写锁时有限重试。列表跳过个别无法解析的记录并报告诊断，其他会话仍可写入。

| 记录 | 相对 `.pbot/messages/` 的路径 | 归属 |
| --- | --- | --- |
| 对话消息归档 | `<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml` | 每个宿主写自己的主会话问答，跨日或跨月追加仍用原文件 |

归档按最早有效输入时间选择 UTC `<yyyy>/<mm>` 目录与 `<dd>` 日期段，缺少时间时使用 `unknown/<host>-<sessionId>.yaml`。用户显式执行迁移时，服务在迁移锁内逐项校验来源，将旧版 `.pbot/history/raw/` 中的 `.json`/`.yaml` 无损拆分并重命名写入 `.pbot/messages/` 目标路径；迁移只做复制写入、不删除原文件，重复执行保持幂等，遇到目标同名但归属不同的文件时跳过。[迁移实现](../../src/services/messages/message-migrate.ts)

## 工作区统一搜索与分支回读（外合内拆）

对外提供一对职责正交的只读工具，在 Pi/dsh 原生工具、MCP 和 CLI 共享同一套契约（[契约](../../src/tools/search/contract.ts)）；Pi 与 dsh 原生工具使用专用紧凑 Markdown 渲染（[渲染](../../src/tools/search/render.ts)），MCP 与 CLI 输出结构化 JSON：

- **`workspace_search`**：唯一搜索入口，参数精简为 `query`、`scope`、`from`、`to`、`pathPrefix`、`host`、`exact`、`limit`。返回结构按 `summary`、`docs` 与 `conversations` 分组，不再使用扁平混排数组。
- **`workspace_thread`**：按 `archive.branches` 真实分支时间线回读单场历史对话，接受 `archiveId` 或 `exchangeId`，支持 `view: "turns" | "user_only"`、分支切换与锚点前后展开（默认 `before: 1`、`after: 6`，偏向向后核验），多分支会话同时返回各分支概览与分叉点，避免直接按行号读多分支 YAML 导致的串分支问题。

对内采用模块化组合，支持横向新增数据源（`SearchSourceAdapter`）和纵向替换检索引擎（`MessageSearchBackend`）：

- **[统一编排门面](../../src/services/search/workspace-search.ts)**：校验范围、时间窗与上限，当非 `exact` 且工作区已构建有效语义索引时先调用一次 [semantic-index.ts](../../src/services/search/semantic-index.ts) 计算查询向量并检索文档与消息两类非过期候选，再并行调度各检索子模块组装分组结果。`from` / `to` 仅按问答时间筛选历史对话，不过滤文档；仅传 `pathPrefix` 自动收窄为 `docs`，仅传 `host`/`from`/`to` 自动收窄为 `messages`。
- **[内置语义向量索引](../../src/services/search/semantic-index.ts)与[向量存储](../../src/storage/vector-index.ts)**：零第三方依赖，仅通过 Node 原生 `fetch` 调用工作区 `.pbot/config.json` 中可选配置的 OpenAI 兼容 `/v1/embeddings` 服务，在仓外受限目录（`0700`/`0600`，按工作区真实路径哈希隔离并带排他文件锁）原子落盘 `vectors.bin`（L2 归一化 `Float32Array` 矩阵）与 `meta.json`。索引同时覆盖工作区文档（按标题与长度分块，保留精确起始行号）与 `.pbot/messages/` 归档（按单轮 `exchange` 切块，用户输入置顶、长回答分段），增量同步时按文件 `mtime`/`size` 跳过未改文件并按分片 `contentHash` 复用已嵌入向量；查询时先按 `lstat` 剔除已修改或已删除文件的旧向量，再通过内存点积扫描召回语义候选，服务不可用或配置变更时透明降级为纯词法搜索。
- **[文档检索子模块](../../src/services/search/docs-search.ts)**：执行遵循 `.gitignore`/`.rgignore` 的 `rg` 词法检索（缺失时自动降级 Node 扫描）；当非 `exact` 且存在语义向量候选时，对命中文档实时读盘生成片段并与词法排序经 RRF（`k = 60`）融合。所有命中文档通过文件系统 `stat` 注入客观 `createdAt`（支持时）与 `updatedAt`，不从文件名解析日期。
- **[对话检索子模块](../../src/services/search/conversation-search.ts)**：通过 `MessageSearchBackend` 接收候选命中。统一后端在 `exact: true` 时执行严格子串匹配，默认模式基于 Node 内置 `Intl.Segmenter("zh")` 与 [lexical.ts](../../src/services/search/lexical.ts) 做中英文分词、停用词降权、`rg` 多词 OR 预筛、字段加权（`inputs`/`title` 高于 `assistant`）及会话级跨轮词项覆盖；当存在语义向量候选时，逐条核对当前 YAML 归档、`host` 与 `[from, to]` 时间边界后与词法候选经 RRF 融合，新修改归档通过并行词法扫描实现零延迟可见。上层负责按会话聚合、计算命中角色（`speaker`）与分支坐标（`turn`、`branchTurns`、`subsequentTurns`、`forkBranches`）、沿同一分支抽取后续用户轨迹（`followUps`，并严格遵守 `to` 历史截点）、对空标题会话以首轮用户原话兜底，以及采用“相关性主力 + 候选最新保障”筛选后按会话时间倒序、会话内轮次正序呈现。
- **[分支回读子模块](../../src/services/search/conversation-thread.ts)**：严格沿 `archive.branches` 展开单条分支并返回 `branchesSummary`，绝不跨分支拼接。

dsh Web 工作台的消息页内部继续沿用 [查询服务](../../src/services/messages/message-query.ts) 提供的只读分页与读取接口，与统一搜索解耦。数据契约见[消息模型](../../src/model/message.ts)与[搜索模型](../../src/model/search.ts)。
