# 文件目录迁移后的路径更新验证清单

当知识库或项目目录结构发生变动时，必须执行以下验证步骤，确保所有引用同步更新。

## 验证步骤

### Step 1: 扫描所有旧路径引用

```bash
# 在知识库内搜索
grep -rl '旧目录名\|旧路径模式' /path/to/kb/ \
  --include='*.md' --include='*.py' --include='*.yaml' --include='*.json' \
  --exclude-dir='.venv' --exclude-dir='__pycache__' --exclude-dir='.git'

# 在 Skill 中搜索（特别是 pharmacopoeia/ 相关）
grep -rl '旧目录名\|旧路径模式' ~/.hermes/skills/pharmacopoeia/ \
  --include='*.md' --include='*.py'
```

### Step 2: 批量替换文件内容

对所有引用旧路径的文件执行替换：
- 绝对路径引用：`/home/openclaw/桌面/xxx` → `/home/openclaw/文档/yyy`
- Obsidian WikiLink 引用：`[[旧路径/...]]` → `[[新路径/...]]`
- YAML config 中的路径字段
- Python 脚本中的硬编码路径变量

### Step 3: 检查 Skill 文件

更新全局 Skills 和所有 profile 的 Skills：
```bash
# 全局 Skills
grep -n '旧路径' ~/.hermes/skills/pharmacopoeia/pharmacopoeia/SKILL.md
grep -n '旧路径' ~/.hermes/skills/pharmacopoeia/revision-check/SKILL.md
grep -n '旧路径' ~/.hermes/skills/pharmacopoeia/reference-standard-monitoring/SKILL.md

# gmp profile
grep -n '旧路径' ~/.hermes/profiles/gmp/skills/pharma/*/SKILL.md
```

### Step 4: 检查 Obsidian vault 配置

确认只有一个 `.obsidian/` 实例在 vault 根目录：
```bash
find /path/to/vault -name '.obsidian' -type d
# 应只返回一个结果
```

### Step 5: 最终验证

```bash
# 确认零残留
grep -r '旧路径' /path/to/kb/ --include='*.md' --include='*.py' | wc -l
# 应返回 0
```

## 常见陷阱

1. **只更新了 SKILL.md 但忘了 references/ 子文件** — 每个 reference 文件都可能包含独立的路径引用
2. **Obsidian wikilink 语法不同** — 内部链接用 `[[路径]]` 而非绝对路径，也需要批量替换
3. **gmp profile 不会自动同步** — 每次 patch 全局 SKILL.md 后必须手动 cp 到 gmp profile
4. **YAML 中的路径可能用不同格式** — `~/桌面/`、`/home/openclaw/桌面/`、`C:\Users\桌面\` 都要覆盖
5. **隐藏文件** — `.~filename` 备份文件、`.obsidian/workspace.json` 可能包含路径引用
