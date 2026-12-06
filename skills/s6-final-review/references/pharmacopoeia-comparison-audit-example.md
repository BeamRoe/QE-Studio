# Pharmacopoeia Comparison Audit Example

## Source Document
《中国药典》2025版 检验标准操作规范变更对标与影响分析_V2.0.md
(10个通则方法: 砷盐0822, 重金属0821, 铁盐0807, 澄清度0902, 硫酸盐0802, 氯化物0801, 溶液颜色0901, pH值0631, 红外0402, 一般鉴别0301)

## Audit Result

| 维度 | 原始分 | 权重 | 加权分 | 评级 |
|------|--------|------|--------|------|
| D1 差异分类完整性 | 1/2 | 0.6 | 0.6/1.2 | 🟡 |
| D3 数据桥接 | 2/2 | 1.0 | 2.0/2.0 | 🟢 |
| D4 风险表述严谨性 | 1/2 | 1.2 | 1.2/2.4 | 🟡 |
| D5 GMP框架嵌入 | 1/2 | 1.0 | 1.0/2.0 | 🟡 |
| **加权总分** | | **ΣW=2.8** | **4.8/7.6** | **🟡 需补充** |

## Key Findings

### D1 差异分类完整性 (1/2)
- 变更类型标签扁平化，未区分"实质性变更"与"文字性变更"
- 建议增加二级分类：检测方法变更、操作条件变更、判定标准变更、仪器要求变更、记录要求变更

### D3 数据桥接 (2/2) ✅
- 逐条原文对照追溯性极佳
- 第11节跨方法关联分析体现系统性思维
- 人员培训需求汇总和实施优先级建议具有高度可操作性

### D4 风险表述严谨性 (1/2)
- "紧迫程度"分级缺乏判定依据（为何是"高"而非"中"？）
- 将"事实陈述"与"风险评估"混为一谈
- 建议为每项风险评估补充判定依据列

### D5 GMP框架嵌入 (1/2)
- 引用了药典章节号但未引用公司SOP编号
- 未关联CAPA编号
- 未引用相关指导原则（ICH Q2/Q14, PIC/S PI 006）
- 未提及注册文件影响（CTD模块3.2.P.5）

## Must-Fix Items (Red)
1. 建立"紧迫程度"分级判定标准
2. 增加变更类型二级分类框架
3. 补充公司SOP编号和注册影响评估

## Lesson for Future Sessions
When auditing pharmacopoeia comparison reports:
- D4 (risk expression) gets highest weight (1.2) — scrutinize every "高/中/低" urgency claim
- D1 (difference classification) needs hierarchical structure, not flat labels
- D5 (GMP framework) requires company SOP numbers, not just pharmacopoeia chapter references
- Cross-method analysis section (like 11.1-11.6) is a strong point if present
