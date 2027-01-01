---
name: tool-connections
description: 接入或排查 CLI 和 MCP，维护工作区工具索引与手册时使用。
disable-model-invocation: true
---

在当前会话上下文已注入的 `# Personal Bot 技能索引` 中查找名为 `tool-connections` 的条目，不要检索磁盘或宿主原生技能列表。找到后按条目列出的路径读取技能正文并执行；若上下文中没有该索引或没有此条目，直接告知用户该技能在当前会话未启用并结束本次技能调用。
