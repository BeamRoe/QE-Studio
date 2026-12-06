# 闸门交互协议（defect-response 实例化）

> **来源**：`pharma-qe-orchestrator/references/gate-interaction-protocol.md`
> **拆分依据**：D-43 规则包来源标注如实化（DEC-3）。正文只留一句硬约束，细则在本文件。
> **性质**：本节点对该通用协议的实例化要求，与正文冲突时以本文件为准。

## 本节点闸门要求

缺陷线的**缺陷事实取证**与 **Phase 8 交付闸门**同样受铁律 10 约束——缺事实须用使用者输入工具问（WorkBuddy = `AskUserQuestion`），**不得只甩一张清单让使用者自己翻目录找文件**；交付前须核交互痕迹存在。**只产出文件、不触发交互 = 闸门失败。**

