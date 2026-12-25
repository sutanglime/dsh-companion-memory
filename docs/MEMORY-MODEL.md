# 记忆体结构与模型（P1-4）

- 日期：2026-12-25
- 状态：**模型 v2 已落地；类型深入与实体索引待做**
- 实现：`lib/model.js`、`lib/store.js`、`lib/extract.js`、`lib/transfer.js`
- 关联：[docs/ROADMAP.md](ROADMAP.md) P1-4；[docs/ADR-001-memory-scope-isolation.md](ADR-001-memory-scope-isolation.md)（作用域）

> 先把「记忆体」本身的地基做稳，再谈与 Q群大肥鱼合并（P4-1）。总原则：**升级只做加法，旧数据可迁移，未来版本不降级。**
> 版本号：`MEMORY_SCHEMA_VERSION = 2`。这里描述的是**内部记录模型**；灵魂导出仍用 `format_version = 1` 的兼容信封（字段可向后增加，旧文档仍可读）。

## 1. 记忆的四个层次

| 层 | 存在哪里 | 作用 | 是否进入默认快照 |
|---|---|---|---|
| 连续性状态 `continuity` | `state.json` → `entity` | 基础人格、当前相处状态、版本号 | 是（固定小预算） |
| 记忆卡 `records` | `records.json` | 提炼出的事实、偏好、事件、做事方法 | 活跃/固定卡的预算内 |
| 原文归档 `archive` | `archive.jsonl` | 用户与助手的原始对话轮次，按线索召回 | 否；冷召回时按 3 条 / 480 tokens 取回 |
| 摘要层 `session summaries` | 内存派生（可从归档重建） | 按 40 条切窗的会话路由，只选会话、不替代原文 | 否；受控补位，注入仍是原文 |

未来预留（尚未作为独立存储表）：
- **教导层 `teaching`**：行为原则/边界/正反例，优先级高于普通记忆，可版本化、试运行、回滚（P4-1 M2，暂缓）；
- **实体索引**：从 facets 建立 people / places / objects / topics 的轻量实体表（P1-4 后续）；
- **教学过程/反馈**：用于校准热度与门控的决策记录（P2-2）。

## 2. 记忆卡记录模型（schema_version = 2）

一条记忆卡是一个 JSON 对象，字段分七组：

| 组 | 字段 | 说明 |
|---|---|---|
| 身份 | `id`、`owner_id`、`scope_id`、`schema_version`、`memory_type` | `id` 稳定、同库唯一；`schema_version` 当前 2；`memory_type` ∈ semantic / episodic / procedural；作用域目录由 `MemoryCenter` 的 store 绑定（P4-1 M1），记录里 `scope_id` 仍是旧兼容字段 |
| 内容 | `summary`、`fact_key`、`topic_id`、`keywords`、`facets` | `summary` 给模型/人看；`facets.types` 保留旧类型标签；`facets.occurred_time` 记录发生时间与精度 |
| 来源 | `source_refs[{event_id, excerpt}]`、`origin`、`created_at` | 自动提炼必须通过原话逐字校验；`excerpt` 是唯一可追溯证据 |
| 生命周期 | `status`（valid/superseded）、`tier`（pinned/hot/cold）、`stage`（detail/summary/cold）、`pinned`、`recall_only`、`ongoing_until` | 冷热分层与手动限制；`status` 决定是否可召回 |
| 热度 | `heat`、`heat_at`、`last_user_mention_at`、`mention_events` | 现有热度公式的输入（权重仍是工程初值） |
| 时间有效边 | `valid_from`、`valid_to`、`supersedes`、`superseded_by`、`superseded_at` | 状态更新后旧卡保留历史但退出召回；`valid_to` 指向替代时间 |
| 关联与扩展 | `links`、`extensions` | `links` 是 A-MEM 式双向关联（已知 id）；`extensions` 是预留的 JSON 对象命名空间 |

**`memory_type` 映射（兼容旧数据）**：
- `facets.types` 含 `howto` / `procedure` / `skill` → `procedural`（做事方法/技能）；
- 否则含 `event` / `experience` → `episodic`（有时间的经历/事件）；
- 否则 → `semantic`（事实/偏好/概念）。

新卡可以显式给 `memory_type`（合法值优先）；旧的只有 `facets.types` 的卡在加载时自动补齐。

**`extensions` 约定**：
- 必须是普通 JSON 对象；不要放无法序列化的值/循环引用；当前不强制写入；
- 未来能力（教导、跨作用域桥接、外部引用、置信度等）优先放在 `extensions.<feature>` 或新增**可选**顶层字段，不改变既有字段语义；
- 导出/导入会原样保留；遇到未知 `extensions` 键不得丢弃或报错。

## 3. 状态模型（state.json）

`state.json`（`version: 1`）保存：
- `entity`：`base_persona`、`current_state`、`state_version`、`updated_at`——连续性状态，旧版本只通过 `state_version` 递增表达，不在这里存历史全文；
- `counters`、`recall_permits`、`pin_overflow`、`archive_watermarks`、`extract_watermark`、`extract_count`、`last_extract_at`、`last_lifecycle_at`、`updated_at` 等运行态；
- 状态文件不参与记忆卡迁移；若未来字段变化，沿用同样的「新增可选 + 默认值」策略，并单独升级 state 版本。

## 4. 生命周期与时间有效边

```
写入（valid / hot）→ 持续提及、热度维持 → 新事实同 fact_key 写入 → 旧卡 superseded + valid_to
                                      └→ 长期未用 → 冷存（tier=cold），原文归档保留
冷存后：用户线索召回 → 仍可返回；事实更新 → 旧版本保留在历史，不参与当前事实
```

不变式（测试锁定）：
- 只有 `status === 'valid'` 的卡参与召回/快照/当前事实；`superseded` 只作历史与导出保留；
- 同一稳定 `fact_key` 最多一张 `valid` 卡（事件/带日期键除外，见 P1-1）；
- 被替代的卡必须有 `superseded_by` 与 `valid_to`；新卡指向 `supersedes`；
- 删除（显式用户要求）才会移除卡与归档副本；更新只做标记，不静默丢历史。

## 5. 作用域（P4-1 M1，可独立使用）

- 作用域字符串：`private:<owner>` / `group:<id>` / `shared:<owner>` / `persona:<id>`；
- 一个作用域 = 一个独立 `MemoryStore` + 独立目录；默认 `private:local-user` 继续使用 dataDir 根目录；
- 记录本身不承担跨作用域路由；适配器只拿自己作用域的 store；
- 详见 ADR-001。后续教导卡也会按作用域存放，不混入其他作用域。

## 6. 升级与迁移规则

1. **模型版本**：`MEMORY_SCHEMA_VERSION` 当前为 2；每条记录带 `schema_version`，`records.json` 文档带 `version`。
2. **旧文档兼容**：`version: 1` 或缺省 version 的 `records.json` 加载时：
   - 缺 `schema_version` 的记录补为 2；
   - 缺 `memory_type` 的按 `facets.types` 推导；
   - 其他字段原样保留；迁移幂等；下一次 `saveRecords` 以 `version: 2` 落盘；
   - 迁移只在内存加载时发生，不主动改写旧文件；需要落盘时由正常写入触发。
3. **未来版本不降级**：`schema_version > 2` 的记录、`version > 2` 的文档保留原版本与字段，不强行改写/降级；读未来版本插件应优先于旧版运行。
4. **灵魂兼容**：`format_version` 仍为 1；新增的 `schema_version` / `memory_type` / `extensions` 字段随记录深拷贝保留；旧灵魂导入时补模型字段；新增可选顶层 `scope` 已在 M1 支持（旧文档可无 scope）。
5. **测试要求**：新增字段/迁移必须有旧数据 → 新数据 → 再读写 → 导出/导入往返的测试；不改变既有字段语义；`npm test` 与 `dynamics-eval --strict` 不回归。
6. **回退**：迁移只加字段，旧版代码读取新记录时会忽略未知字段（导出/导入会保留）；若需要回退插件版本，保留迁移前 records.json 备份即可恢复旧结构（字段为额外信息）。

## 7. 扩展空间（预留给后续能力）

| 未来能力 | 预留位置 | 约定 |
|---|---|---|
| 教导模式（原则/正反例/回滚） | 独立 `teaching` 表/文件 + 作用域；记录可带 `extensions.teachingRefs` | 不改普通记忆卡语义，不删历史 |
| 实体索引（人/地/物/话题） | 从现有 `facets` 派生轻量索引，或新表 | facets 是事实源，索引可重建 |
| 置信度 / 重要性 / 来源权重 | 记录可选字段或 `extensions` | 先加可选字段并给默认值，再进入召回公式 |
| 跨作用域共享（shared） | `MemoryCenter` + 授权/审计；记录可带 `extensions.sharedFrom` | 默认拒绝，显式授权，逐条可撤回 |
| 外部归档/多模态引用 | `extensions.refs` 存 URI/哈希/位置 | 不在卡片正文存二进制；可重建 |

## 8. 验收 / 当前测试

- `tests/model.test.mjs`：记忆类型推导、单条规范化、未来版本不降级、records 文档 v1→v2 迁移、内存/落盘/重读、`MemoryStore.put` 规范化、`buildExtractionRecord` 新字段、灵魂导出/导入与旧灵魂补全（9 项）。
- `tests/memory-center.test.mjs`：作用域隔离与按作用域导入导出（11 项，P4-1 M1）。
- `selfcheck.mjs`：模型迁移 + store 升级固定用例（当前 67 项）；`npm test` 全过。
- `dynamics-eval --strict` 仍通过（P1-1 冲突/时间逻辑不受模型字段影响）。

## 9. 后续（按优先级）

1. **类型深化**：semantic / episodic / procedural 在召回排序、快照展示和手动工具中的差异（当前只在模型字段与导出中体现）；
2. **实体索引**：从 facets 建轻量实体表与实体召回（不急着上图数据库）；
3. **反馈与置信度**：为 `confidence / importance` 预留字段并接入 P2-2 校准；
4. **P4-1 合并计划（低优先级）**：等模型稳定后再启动 M2 教导层、M3 Q群适配、M4 桥接；M0/M1 已完成的部分作为通用基础保留。
