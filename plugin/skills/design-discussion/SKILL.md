---
name: design-discussion
description: 在多个设计方案间取舍、请其他 Agent 独立评估，或核实影响决定的分歧时使用。
disable-model-invocation: true
---

在当前会话上下文已注入的 `# Personal Bot 技能索引` 中查找名为 `design-discussion` 的条目，不要检索磁盘或宿主原生技能列表。找到后按条目列出的路径读取技能正文并执行；若上下文中没有该索引或没有此条目，直接告知用户该技能在当前会话未启用并结束本次技能调用。
