---
name: pbot
description: 初始化或检查 Personal Bot 工作区，检索、汇总或迁移历史归档。
disable-model-invocation: true
---

用 `run_command` 从当前 Antigravity 工作区根目录执行用户选择的命令。将本技能路径末尾的 `/skills/pbot/SKILL.md` 去掉，即得 `<plugin-root>`。无参数时执行 `status`。

- 查看状态用 `node "<plugin-root>/lib/plugin.js" antigravity status`。
- 初始化用同一命令将 `status` 换成 `init`。它会启用工作区，补建缺失的资料目录和根 `AGENTS.md`。
- 历史操作使用随插件提供的 CLI，保留用户指定的参数。`summary` 更新各维度，`summary monthly` 汇总已有会话摘要。迁移预览用 `migrate --dry-run`，其他用法见 `history --help`。

```sh
node "<plugin-root>/lib/extension/cli.js" history summary --workspace "<workspaceRoot>"
```

`<workspaceRoot>` 取当前会话的工作区根目录。
