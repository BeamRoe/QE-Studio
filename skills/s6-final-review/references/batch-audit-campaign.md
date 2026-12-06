# Batch Audit Campaign — 批量审核工作流

## Purpose

When auditing a large number of reports (10+) using the oos-investigation-review skill, use this structured approach to dispatch efficiently and track completion.

## Workflow

### Step 1: Inventory All Reports

```bash
find /path/to/search -type f \( -name "*报告*.md" -o -name "*报告*.html" -o -name "*对比*.md" \) 2>/dev/null | grep -v ".git" | sort
```

### Step 2: Group by Document Type

Map each report to its original skill/profile and assign a review mode:

| Report Type | Skill Mode | Weight Vector |
|-------------|-----------|---------------|
| Self-inspection defect analysis | qc-defect-analysis V0.2.0 | S1-S5 checklist |
| OOS/Deviation/Quality Event | oos-investigation-review | [1,1,1,1,1,1] |
| Pharmacopoeia comparison | oos-investigation-review | [0.6,0,1,1.2,1,0] |
| CMO audit report | oos-investigation-review | [0.8,0.5,0.4,0.8,1.2,0.8] |
| Work summary | oos-investigation-review | [0.6,0.8,0.8,0.4,0.5,1.0] |
| Audit report itself (meta-review) | qc-defect-analysis V0.2.0 | Completeness check |

### Step 3: Dispatch Parallel Subagents

Group reports by skill mode and dispatch one subagent per group:

```
Subagent A: qc-defect-analysis → self-inspection + invalid test (2-3 reports)
Subagent B: oos [1,1,1,1,1,1] → quality events (3-4 reports)
Subagent C: oos [0.6,0,1,1.2,1,0] → pharmacopoeia comparisons (8-10 reports)
Subagent D: oos [0.8,0.5,0.4,0.8,1.2,0.8] → CMO audits (2 reports)
Subagent E: Meta-review → audit reports themselves (2-3 reports)
```

**Context you MUST provide to each subagent:**
- Exact file paths of reports to review
- Which skill mode and weight vector to apply
- Output filename convention: `审核意见_<原文件名>_<日期>.md`
- Target directory for output (same as source report directory)
- Skill path to load

### Step 4: Verify Completion

After dispatching, verify all files were created:

```bash
find /path -name "审核意见_*_YYYYMMDD*" -type f 2>/dev/null | wc -l
```

Expected count = number of source reports audited.

### Step 5: Generate Summary Report

Create a summary file listing:
- Total reports audited / total audit opinions generated
- Distribution by document type
- Score distribution (🟢合格 / 🟡需补充 / 🔴需重写)
- Common weaknesses identified
- File locations for all outputs

## Calibrated Score Benchmarks (from 2026-07-19 batch audit)

These benchmarks help calibrate expectations when reviewing similar documents:

| Document Type | Typical Score Range | Common Weaknesses |
|--------------|-------------------|-------------------|
| Pharmacopoeia comparison | 7.16–9.54/12 | D4 risk expression over-interpreted; D1 emoji vs text inconsistency |
| Quality event report | 7.1–9.3/12 | D4 absolute language ("无效""严重"); D5 GMP framework gaps |
| CMO audit report | 4.75–5.93/12 | D5 severe GMP framework gaps; D6 action items lack control-level layering |
| Self-inspection report | 1.30–1.80/12 | S4 CAPA all short-term; S5 repeat closure missing; D5 no SOP citations |

**Interpretation:** Scores below 6.0 indicate systemic issues requiring structural rewrite. Scores 6.0–7.9 need targeted fixes. Scores ≥8.0 are generally acceptable with minor tweaks.

## Pitfalls

1. **Don't dispatch too many reports per subagent.** Pharmacopoeia comparisons (10 reports) take ~350s. Split into groups of 5 if possible to avoid token limits.
2. **Always verify file creation after dispatch.** Subagents may fail silently or hit token limits. Check file counts match expectations.
3. **Use consistent date suffix.** Format: `_YYYYMMDD` (execution date). Avoid ambiguity with version numbers.
4. **Original reports must NEVER be overwritten.** Audit opinions are always separate files with `_审核意见_` prefix.
5. **Profile skill sync is NOT automatic.** If auditing via gmp profile, ensure updated SKILL.md is copied to the gmp profile 的 skills 目录（按本机实际位置替换）. Global skill changes don't propagate automatically.

## Example: Full Batch Audit Command Chain

```bash
# 1. Inventory
find ~/文档 ~/桌面 -type f \( -name "*报告*.md" -o -name "*报告*.html" -o -name "*对比*.md" \) 2>/dev/null | grep -v ".git" | sort > /tmp/report_inventory.txt

# 2. Group and dispatch (via delegate_task)
#   - Group A: qc-defect-analysis → self-inspection + invalid test (2 reports)
#   - Group B: oos [1,1,1,1,1,1] → quality events (3 reports)
#   - Group C: oos [0.6,0,1,1.2,1,0] → pharmacopoeia comparisons (10 reports)
#   - Group D: oos [0.8,0.5,0.4,0.8,1.2,0.8] → CMO audits (2 reports)
#   - Group E: Meta-review → audit reports themselves (2 reports)

# 3. Verify
find ~ -name "审核意见_*_2026071*" -type f 2>/dev/null | wc -l
# Expected: 19 (one per original report)

# 4. Summary
# Create Kanban_历史报告升级审核_执行总结_V{N}.md with final counts and findings
```
