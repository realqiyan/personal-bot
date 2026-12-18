# 架构维护

模块关系和文档归属见[技术设计](../architecture/design.md)。修改对外行为时，从实际入口追踪到产生结果的服务、存储或外部进程，更新负责模块的设计和受影响的使用指南。

## 检查依赖

`npm run check` 检查版本同步、TypeScript 类型和依赖边界。规则覆盖生产入口可达性、循环依赖、层间导入和宿主 SDK 隔离。用以下命令从当前源码导出包含类型边的 Graphviz 文件。

```sh
mkdir -p dist/architecture
npm exec -- depcruise --include-only '^src/' --config .dependency-cruiser.cjs -T dot src > dist/architecture/dependencies.dot
```

## 验证跨模块行为

| 改动 | 观察结果的入口 |
| --- | --- |
| 工作区绑定、配置、角色或技能 | 在启用、停用和无配置的目录分别检查宿主工具与模型上下文。开关组合见 `tests/integration/feature-combinations.test.mjs` |
| 宿主装配或共享 MCP | 在对应宿主加载当前 checkout 的插件，通过 stdio 客户端或原生工具核对发现、执行、错误和会话关闭 |
| ACP 会话与控制文件 | 从创建实例开始，用同一协调者派发任务、应答授权、读取输出和关闭实例，核对返回的标识与归属 |
| 消息采集与工作区搜索 | 从宿主事件写入 `.pbot/messages/` YAML，经 `workspace_search` 检索文档与消息归档并核对相对路径和行号，验证旧归档迁移 |
| 安装、升级和分发 | 在隔离的用户目录、工作区与宿主 profile 安装候选包。核对实际加载的版本、路径和作用域 |

全量本地验收使用 `npm test`。插件与 tarball 的原生校验、消费检查以及发布步骤见[维护脚本](../../scripts/README.md)和[发布指南](release.md)。
