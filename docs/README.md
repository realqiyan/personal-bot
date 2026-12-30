# 文档索引

升级已有工作区时，先看[更新日志与工作区迁移提示词](../CHANGELOG.md)。

Personal Bot 文档按使用场景与职责分为四类，根目录 [README.zh-CN.md](../README.zh-CN.md) / [README.md](../README.md) 提供项目概览与快速安装，[CONTEXT.md](../CONTEXT.md) 定义领域术语。

## 宿主使用指南（`docs/hosts/`）

| 文档 | 适用对象与内容 |
| --- | --- |
| [Pi 使用指南](hosts/pi.md) | `pbot install pi` / 原生安装、`/pbot init\|status\|search\|message\|worker`、通过 `pbot` MCP 搜索、回读与委派 |
| [dsh 使用指南](hosts/dsh.md) | profile 与插件管理、工作区/消息 Web 工作台、`/pbot` 聊天命令、自动挂载 MCP `worker_*` |
| [Claude Code 使用指南](hosts/claude-code.md) | 原生插件安装、command hooks、技能门控、MCP `worker_*` 与原生 Agent/团队互补 |
| [Codex 与 Qoder](hosts/codex-qoder.md) | Git 市场安装与更新、Qoder 桌面导入、工作区启用、消息归档与 MCP 工具 |
| [Antigravity 使用指南](hosts/antigravity.md) | npm 一键安装、hooks、技能门控、MCP `worker_*` 与原生 `invoke_subagent`/`/swarm` 互补 |

## 通用使用指南（`docs/guides/`）

| 文档 | 内容 |
| --- | --- |
| [工作区配置](guides/workspace-configuration.md) | 共用 `.pbot/config.json` 启用规则、自定义 ACP Harness（含可选 `env`）与配置生效方式 |
| [跨 Harness 专家调度](guides/cross-harness-workers.md) | 统一 MCP `worker_*` 工具集、与宿主原生 subagent 互补边界、ACP 生命周期与交互转发 |
| [工作区搜索与消息归档](guides/messages.md) | 全宿主统一消息采集（YAML）、`workspace_search`（词法与可选内置语义混合检索）与旧归档迁移 |
| [工具与执行能力](guides/capabilities.md) | 原生 CLI/MCP、工作区共享 MCP 与运行环境责任划分 |

## 架构与扩展设计（`docs/architecture/`）

| 文档 | 内容 |
| --- | --- |
| [架构原则](architecture/principles.md) | 两根核心支柱、统一 MCP 调度、宿主原生 subagent 的边界、扩展方式与资料归属 |
| [技术设计](architecture/design.md) | 系统职责、七个模块的依赖、跨模块流程与源码分层 |
| [工作区与模型上下文](architecture/model-context.md) | 配置、角色、材料与技能索引的来源及加载时机 |
| [宿主接入](architecture/extensibility.md) | Pi、dsh 生命周期和插件宿主适配器 |
| [MCP 服务与工具桥接](architecture/mcp.md) | stdio、工具分派、共享服务连接与关闭 |
| [ACP worker](architecture/acp.md) | 模板与后端选择、工作区、任务设置、交互与恢复 |
| [消息归档与搜索](architecture/messages.md) | 从宿主事件到 YAML 消息归档、统一搜索与迁移 |
| [CLI 与安装管理](architecture/cli.md) | 命令路由、作用域、版本选择和诊断 |
| [构建与分发](architecture/distribution.md) | npm、插件、启动器及宿主加载入口 |

## 维护与发布（`docs/maintainers/`）

| 文档 | 内容 |
| --- | --- |
| [npm 发布与验收](maintainers/release.md) | 候选包准备、CI/本机发布、消费检查与发布后验收 |
| [维护脚本](../scripts/README.md) | 构建顺序、原生插件校验与消费检查脚本说明 |
| [架构维护](maintainers/architecture-governance.md) | 依赖检查与跨模块验证入口 |
