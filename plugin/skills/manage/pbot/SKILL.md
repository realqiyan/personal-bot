---
name: pbot
description: 初始化或检查 Personal Bot 工作区，检索、汇总或迁移历史归档。
disable-model-invocation: true
---

用当前会话的工作区根目录替换 `<workspaceRoot>`。无参数时执行 `status`。用户要求初始化时执行 `init`，启用工作区并补建缺失的资料目录和根 `AGENTS.md`。

```sh
pbot status --workspace "<workspaceRoot>"
```

若终端未找到 `pbot`，用 `npx --yes --ignore-scripts personal-bot` 替换上例中的 `pbot`。

历史操作将 `status` 替换为 `history` 和用户指定的子命令、参数。`history summary` 更新各维度，`history summary monthly` 汇总已有会话摘要。迁移预览用 `history migrate --dry-run`，其他用法见 `history --help`。
