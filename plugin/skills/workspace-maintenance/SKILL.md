---
name: workspace-maintenance
description: 评估或实施跨项目工作区整理、归并零散项目并重建导航与引用时使用。
disable-model-invocation: true
---

在当前会话上下文已注入的 `# Personal Bot 技能索引` 中查找名为 `workspace-maintenance` 的条目，不要检索磁盘或宿主原生技能列表。找到后按条目列出的路径读取技能正文并执行；若上下文中没有该索引或没有此条目，直接告知用户该技能在当前会话未启用并结束本次技能调用。
