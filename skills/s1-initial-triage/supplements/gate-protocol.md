# 闸门交互协议（s1-initial-triage 实例化）

> **来源**：`pharma-qe-orchestrator/references/gate-interaction-protocol.md`
> **拆分依据**：D-43 规则包来源标注如实化（DEC-3）。正文只留一句硬约束，细则在本文件。
> **性质**：本节点对该通用协议的实例化要求，与正文冲突时以本文件为准。

## 本节点闸门要求

本节点两处闸门必须交互——**① 取数闸门**：回填模式 **A/B/C 必须摆成选项让使用者选**（不得默认 A），并给出 `01b_info_request.md` 绝对路径与回填方法；**② 出口**：补齐回判 or 带缺推进二选一。

**只产出文件、不触发交互 = 闸门失败**（使用者被迫自己翻目录找文件）。工具映射见协议 §二：WorkBuddy = `AskUserQuestion`（≤4 问），Hermes/CLI = `clarify`（≤5 问）。
