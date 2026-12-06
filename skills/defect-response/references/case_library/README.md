# 案例库（L3 层）

> 定位：pharma-defect-response 的判断校准锚点。案例回答"这种情况上次是怎么判断的"，判据（criteria.md）回答"遇到这种情况怎么判断"。
> 覆盖两类：**缺陷回复类**（外部提出的缺陷，8 段线）与**报告类**（OOX/偏差/无效的调查报告，三段式线）。
> 检索规则：按三标签索引（类型 × 文件类型 × 质疑对象），每次判断只加载最相似的 1–2 个，不全读。

## index.yaml

```yaml
- id: case_取样标签记录方式_2026
  kind: 缺陷回复类
  tags: [操作记录类, 记录方式不统一, 追溯性]
  filing_type: 操作记录类
  superior_coverage: 上位已覆盖（SMP-QA-0002 如实填写）
  root_cause_depth: L3（本环节补齐，未深挖体系层）
  conclusion_target: 可追溯（落点=质疑对象，未外推到结果）
  evidence_scope: 机打路径（组氨酸 6125908001）
  not_investigated:
    - item: 手写方式批次
      reason: 手写不具备"提前填写未来日期"的物理条件，不在本缺陷质疑路径上，故未排查
  verdict_by_reviewer: 审核人确认 L3 终点与核实范围充分
  source: 取样标签缺陷回复 V5.2（2026-09）
  notes: 本案例为 L3 终点 + J3 路径外不排查 + J2 落点=质疑对象 三条判据的联合参照

- id: case_OOS2606011_电极管理_2026
  kind: 报告类  tags: [电位滴定, 电极状态, 多因素共同作用, 变量分解]
  filing_type: 操作记录类（电极清洁/活化操作）
  superior_coverage: 上位已分别覆盖（E07-5.0 清洁 + 活化），但未串联为强制步骤 → 系统层断点
  root_cause_depth: 三层并存（直接原因 + 系统原因 + 深层追问）
  conclusion_target: 物料因素排除 + 历史数据可靠性 + 其他检项不受影响
  evidence_scope: 仅组氨酸含量测定项目
  not_investigated:
    - item: 其他检验项目
      reason: 电极状态影响路径只在电位滴定含量测定，其他项目不在本质疑路径上，故未排查
  verdict_by_reviewer: C 式审核 V1.0→V2.0（六项修订：累积效应分析/根因深化/推断性语言/CAPA 四层/影响评估链）
  source: OOS2606011_组氨酸含量异常调查报告_V2.0（2026-07-23）+ 调查方案原文
  notes: 报告类首案。迁移点=变量分解驱动排除 · 确认方法表含"需要进一步调查"分支 · RD 结构变异证明非随机误差 · INDIRECT 指标互证 · CAPA 顺序依赖

- id: case_内毒素标准不一致
  kind: 定性示范类
  tags: [标准制定类, 标准依据, 供应商标准]
  filing_type: 标准制定类
  verdict_by_reviewer: 原 quality-defect-diagnosis 案例 1（2026-09-25 并入）
  source: 原 quality-defect-diagnosis 案例节
  notes: 定性路径示范（分类→符合性→风险→根因→CAPA 草案）；等级最终由 S3 输出

- id: case_OOS调查不完整
  kind: 定性示范类
  tags: [偏差调查类, 调查充分性, 历史批次影响]
  filing_type: 偏差调查类
  verdict_by_reviewer: 原 quality-defect-diagnosis 案例 2（2026-09-25 并入）
  source: 原 quality-defect-diagnosis 案例节
  notes: 两条硬线示范：必须调查到根因才能关闭（GMP 258）· 必须评估历史批次影响（GMP 260）
```

## 案例正文（按需读取，不塞进 SKILL.md 主文）

每个案例一个独立文件，正文包含：
- 场景摘要（缺陷条款原文 + 核实事实）
- 判据调用记录（J1/J2/J3 各走了哪个分支、参照了哪条判据）
- 审核人定夺结果（哪些判断被保留、哪些被修改、修改理由）
- 与 skill 规则的偏差说明（若审核人推翻技能判断，偏差原因入库，作为判据修订的输入）

## 维护规则

1. 每份定稿的缺陷回复，经审核人确认后，入库一条案例。
2. 审核人修改了技能输出的判断（如 L5→L3、落点对象变更）→ 该偏差**必须**写入案例 notes，累计同类偏差 ≥5 次 → 触发判据修订评审（反膨胀原则 4）。
3. 单标签下保留 3–5 个案例即可，超出的归档，不无限堆积。
