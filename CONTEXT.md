# Personal Bot 领域术语

## 资料与接入

**项目**：围绕明确任务保存的目标、资料、结论与交付物。研究项目还包括假设和实验。

**长期事务**：持续维护的目标、约束、决策依据与复盘，可关联多个项目。

**专业方法**：按任务选择的研究、计算、分析或复核方法，包含适用条件与判断依据。

**Personal Bot 宿主**：用户直接与 Personal Bot 主会话交互的 AI 助手环境（如 Pi、dsh、Claude Code、Antigravity、Codex、Qoder CLI 或自定义插件宿主）。

**工作区**：组织资料和开展工作的目录范围。所有宿主共享业务资料与 `.pbot/config.json` 启用配置，各自管理原生会话和运行状态；已启用历史的宿主将主会话问答写入工作区归档。

**对话消息归档**：宿主保存的主会话问答与已知原生分支顺序（`.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`，独立 `inputs` 和 `assistant` 字段），不含工具调用、推理与中间过程。

**工作区搜索（`workspace_search`）**：统一检索工作区文档（本地词法与可选内置语义向量 RRF 融合）和跨宿主对话消息归档，按 `docs` 与 `conversations` 分组返回结果，对话按分支展示命中、前后文和省略区间。模型可读取文档原文或通过 `workspace_thread` 在同一时间窗内按分支回读。

**工具手册（`tools/`）**：工作区根目录下的工具导航和使用说明。`tools/AGENTS.md` 记录各工具的用途和选用约定，`tools/<id>/GUIDE.md` 记录对应 CLI、MCP 服务或其他工具的用法与数据口径。

**Personal Bot 启用**：用户通过 `.pbot/config.json` 为当前工作区显式开启 Personal Bot 业务能力。

## 专家与跨 Harness 调度

**协调者（coordinator）**：主会话助手，负责分析、任务组织、按工作区偏好选用宿主原生子代理或跨 Harness worker，并汇总交付。

**宿主原生子代理 / 团队**：由当前宿主原生管理的同宿主子任务与多成员协作（如 Claude `Agent`/团队、Antigravity `invoke_subagent`/`/swarm`、dsh `subagent`）。Personal Bot 不拦截、不覆盖，与跨 Harness 调度互补。

**跨 Harness worker（`worker_*`）**：由统一 stdio MCP 服务（`lib/extension/mcp.js` / `pbot mcp`）经 ACP v1 启动与管理的独立对端 Harness 会话，以 `workerId` 标识，通过 `worker_create` / `worker_close` / `worker_send` / `worker_reply` / `worker_result` / `worker_discover` 操作；Pi/dsh 另提供 `/pbot worker` 命令入口。

**工作周期（cycle）**：worker 一次受管工作，以 `cycleId` 标识。用 `worker_result` 读取最近一轮结果，长报告用返回的 `cycleId` 续读同一轮。

**消息请求（request）**：以 `requestId` 标识的一条输入，按接纳、消费和完成记录状态。

**通用专家职责（general-purpose）**：ACP worker 加载的共享独立执行职责（叠加工作区 `agents/general-purpose.md` 补充）。

## 外部任务与操作

**Task Conductor**：通过宿主原生 MCP 使用的独立任务系统，管理周期任务、重复流程、DAG 与持久执行状态。

**用户授权**：用户请求或明确确认的操作范围与条件。硬性权限边界由只读凭据、服务端控制或执行沙箱提供。
