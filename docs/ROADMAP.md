# dsh-companion-memory 开发路线图（P0 → P3）

> 基线：**v0.5.0**（2026-12-24 发布）
> 已有：全自动对话归档、冷热分层与渐进冷却、记忆卡工具（remember / recall / forget / continuity / archive / export / import / status）、
> 归档 BM25 检索 + 可选 **bge-small-zh-v1.5 向量通道**（RRF 融合 + 向量门控）、预算受限记忆快照、
> 自动记忆卡提炼、会话摘要层、灵魂导出 / 导入、P1-1 自动冲突更新与当前状态时间重排。
> 评测：`eval/`（34 关键词题 + 34 改写题 + 14 反例；冻结快照 `eval-snapshot-2026-12-24.jsonl`；另有合成 Dynamics / Generalization 评测 `dynamics-eval.mjs`）。
> 参考资料目录：`..\dsh-companion-memory-refs\`

---

## P0 —— 下一步就做（闭环 + 可信度）

### P0-1 自动记忆卡提炼（记忆卡写入闭环）
现状：`records.json` 至今是 **0 条**，`memory_remember` 没被真实用过，所有召回都依赖归档原文。
- 从新归档轮次里抽取候选记忆卡：`fact / preference / event / howto`
- 每条必须带来源（`source_seqs` + 原话片段），无源不写
- 去重/合并同义、同实体条目；冲突处理留给 P1-1
- 低置信度不写卡（宁缺毋滥）；单次调用与频率有预算（如每 N 轮或日终）
- 验收：`records.json` 出现真实卡片；`memory_recall` 的 cards 通道有产出；评测 items 命中不下降

### P0-2 评测集扩容 + 回归进 CI
现状：只有 16+16 手工题、6 条反例（其中 `hello world` 那条不干净），评测没有进 CI。
- 扩到 ≥60 条：真实线索 + 未改写口语线索 + 难负例（同名不同事 / 时间错位 / 泛词）
- 指标：accepted、hit@3、误收、tokens、时延；写入 `eval/` 并加 CI 门限
- 固定随机种子 + 快照版本；用例与快照仍然排除在版本库外（含隐私）
- 验收：CI 里能看到评测结果与回归告警

### P0-3 向量通道落地与观测
- DSH 重启后确认本地 `archiveIndex.vector.enabled` 生效；记录降级原因（Python 缺失 / 模型缺失 / 超时）
- `memory_status.vector` 输出：上次同步条数、最近错误、耗时
- 真实对话验证一轮：召回命中率、误报、耗时
- 验收：一次真实 `memory_recall` 过程中 vector 通道可用且不报错

---

## P1 —— 近期（质量）

### P1-1 冲突与时态：让旧事实自动失效
- `supersede` 已有手动版；需要自动发现冲突
- 双时态（有效时间 + 记录时间）参照 Zep/Graphiti
- 召回时对过期事实降权或标注
- ✅ **已完成（2026-12-24）**：稳定 `fact_key` 自动 supersede（提取与 `memory_remember`）；`valid_from` / `valid_to` / `superseded_by` 时间边；`ArchiveIndex` 对「现在 / 目前…」类线索做时间重排，问旧事仍不惩罚年代；`dynamics-eval --strict` 通过。

### P1-2 归档按轮聚合 + 长消息分段
- 现在归档单位是 message（助手条目远多于用户）
- 用已有 `turn` / `step` 聚合为交互轮；长消息 chunk
- 摘录窗口围绕命中位置（已有 `excerptOf` 可复用）

### P1-3 存储升级
- 内存倒排索引 1824 条约 28MB；50k 有上限保护但内存线性
- 迁移到 SQLite FTS5 + 向量表（如 sqlite-vec）；增量更新；删除即时生效
- 向量缓存与归档清理保持一致

### P1-4 记忆类型与实体索引
- semantic / episodic / procedural 三类
- 实体表（people / places / objects）→ 实体检索
- 记忆间链接（A-MEM 风格）

---

## P2 —— 中期（体验与生态）

### P2-1 可插拔 embedding 与升级
- 模型选择：bge-small-zh → bge-base-zh / bge-large-zh / Qwen3-Embedding-0.6B / HTTP 端点
- embedding 版本化与重算策略；模型切换时的缓存失效
- 多语言/长文支持评估

### P2-2 召回反馈闭环 + 管理界面
- 用户对回忆的反馈（对 / 不对 / 不记得）→ 门控阈值自校准
- 记忆管理：查看、编辑、忘记（UI 或工具）
- 现状只有 6 个 memory_* 工具，无可视化

### P2-3 与 dsh-world 的边界与协同
- dsh-world 有自己的一套记忆（archive.sqlite / memory_find / 跨会话记忆）
- 明确分工、避免重复；考虑数据互通或让用户二选一

### P2-4 隐私与安全
- 默认本地 embedding；敏感信息检测与脱敏
- 静态加密；删除审计；跨机迁移策略

---

## P3 —— 长期（探索）

### P3-1 记忆图谱（实体-关系-时间）
- Graphiti / A-MEM 风格：节点 + 边 + valid time；多跳召回与跨会话推理

### P3-2 夜间整理 / 蒸馏（consolidation）
- 定期把 hot 记忆摘要、合并、归档；模拟遗忘曲线
- 层级摘要（细节 → 摘要 → 冷存）的质量评估

### P3-3 多模态记忆
- 图片 / 语音的引用索引（可结合 dsh-whale-audio 等）

### P3-4 外部基准与发布
- 适配 LoCoMo / LongMemEval / BEAM 等公开基准
- 发布可复现 benchmark 与评测数据（隐私脱敏后）

---

## 度量与里程碑

| 指标 | 基线 | 目标 |
|---|---|---|
| 关键词题 hit@3 | 14/16 (v0.4.0) | 不下降 |
| 改写题 hit@3 | 11/16 | → 14/16 |
| 反例误收 | 1/6（旧 BM25 门控） | → 0 |
| 评测题量 | 16+16+6 | ≥60+20 |
| 记忆卡数 | 0 | 真实对话中自动积累 |
| 全量向量构建 | ~15s / 1824 条 | 增量 < 100ms |

**下一步（建议）**：P0-1 自动记忆卡提炼 + P0-2 评测扩容并行 —— 前者补上最大的功能空白，后者让后续每一步都有量化基准。

---

## 进度（2026-12-24）

- ✅ **P0-1 自动记忆卡提炼**：`lib/extract.js`（后台触发 `maybeExtract` + `memory_extract` 工具手动触发；出处逐字校验、fact_key/摘要去重、watermark、失败静默降级；`extract.enabled` 默认 false）。自检 46→51 项。
- ✅ **P0-2 评测扩容**：34 关键词 + 34 改写 + 14 反例（原 16+16+6）；向量实现链路复测：关键词 accepted 33/34、items 31/34；改写 accepted 34/34、items 28/34；反例 0/14。**CI 门限仍待办**（评测用例含隐私，需要脱敏样本或外置）。
- ✅ **P0-2 下一批：Dynamics / Generalization 评测**：`eval/dynamics-eval.mjs` + 合成 `dynamics-fixtures.json` / `dynamics-cases.json`（4 状态更新 + 2 迁移 + 5 记忆卡用例）。P1-1 修复前基线：`stale_answer 2/4`、`autoSuperseded=false`；修复后：`update_hit@3 4/4`、`stale_answer 0/4`、`update_answer_hit 1/4`（纯中文线索仍被原门控挡住）、手动 supersede 2/2、自动 supersede 生效；`--strict` 已通过。详见 `eval/DYNAMICS-RESULTS.md`。
- ⏳ P0-3：待 DSH 重启后验证本地 `vector.enabled` + 自动提炼的真实 LLM 调用。
- ✅ **A-MEM 式关键词关联**：memory card 增加 keywords + links（共享 keywords/topics/实体名自动双向链接）；引擎 recordText/matchedDimensions 纳入 keywords。selfcheck 51→53 项（+「灵魂可移植性」自检）。
- ✅ **会话摘要层（LiCoMemory 灵感，P1-4 前菜）**：`lib/session-summaries.js` 按 40 条对话切窗生成抽取式 summary + keys，`memory_recall` 在归档 BM25 未放行时作为第三条通道受控补位（要求原文覆盖率 ≥0.75，注入始终是带 `session_id#seq` 出处的原文）。真实快照（向量关闭）34 正例：accepted 19→23、items 命中 19→22、反例误收 0/14。摘要不落盘（派生缓存）。
- ✅ **灵魂导出 / 导入（BMAM，P2-4 前菜）**：`lib/transfer.js` + `memory_export` / `memory_import` 工具；导出连续性 + 全部记忆卡（含 superseded 历史），merge / replace 语义、replace 需 confirm+reason、悬空 links 清理、坏输入拒绝与失败回滚。不含 `archive.jsonl`（需另行迁移）。
- ✅ **P1-1 冲突与时态**：`lib/extract.js` 自动提炼与 `memory_remember` 对同稳定 `fact_key` 的新值自动 supersede 旧卡（`types=event` / 带日期键不自动覆盖）；`valid_from/valid_to/superseded_by` 时间边；`lib/archive-index.js` 对「现在 / 目前…」类线索按 180 天半衰期重排、历史和旧事线索不惩罚年代。`eval/dynamics-eval.mjs --strict` 通过。
- ✅ 自检补齐：`selfcheck.mjs` 53→63 项（真实导出导入 roundtrip、merge/冲突/幂等、会话摘要路由与 fallback、超长会话切窗、工具导出导入、P1-1 自动冲突/时间重排）；`tests/` 另有合成模块测试与 CI 步骤。
