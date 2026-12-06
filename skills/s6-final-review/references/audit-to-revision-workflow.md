# Audit-to-Revision Workflow — Session Case Study

## Session Context
**Date**: 2026-07-19
**Report**: 无效测试台账分析报告 — 物料小组专项 V2.0 (HTML)
**Document Type**: work-summary (数据分析类)
**Audit Result**: 加权总分 3.6/8.2 → V3.0 produced

## Key Learning: D5 Weight Correction

**Before**: work-summary D5 weight = 0.5 (low priority)
**After**: work-summary D5 weight = **1.0** (critical)

**Rationale**: In pharma QC context, even work summaries and trend reports MUST embed GMP framework references. A data analysis report that doesn't cite relevant SOPs, pharmacopoeia clauses, or CAPAs is non-compliant regardless of document type. The previous weight underestimated this requirement.

## Revision Pattern Applied (Mode B)

When user requests revision after audit, follow these steps:

1. **Preserve all original data** — tables, charts, numbers, batch IDs, personnel names
2. **Add GMP framework section** — new Section VII with:
   - Regulatory standard citations (《中国药典》9205, ICH Q10, GMP)
   - SOP number mapping (one per analysis section)
   - CAPA cross-reference
   - ALCOA++ compliance assessment
3. **Deepen root cause analysis** — for each "systemic risk" finding, add:
   - Specific SOP to trace
   - Training record to verify
   - Management gap identification
4. **Layer action items** — split into short (1月)/mid (3月)/long (6月) with:
   - Verification metrics (e.g., "Q4复查目标：无效测试率下降20%")
   - Control level specification (training/SOP/engineering/system)
5. **Enhance causal bridges** — add transition paragraphs between data and conclusions
6. **Quantify risk language** — replace "优于""优秀" with comparative percentages
7. **Update revision history table** — new row with version, date, reviewer, content summary

## File Naming Convention

- Original: `无效测试台账_物料小组分析_V2.0.html`
- Revised: `无效测试台账_物料小组分析_V3.0.html` (NEW FILE, never overwrite)
- Audit opinion: `审核意见_无效测试台账物料小组分析_V2.0_20260719.md`
