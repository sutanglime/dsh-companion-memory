# 记忆体结构与模型（P1-4）

- 日期：2026-12-25
- 状态：**模型 v2 已落地；类型策略、实体索引基础版与 `confidence / importance` 字段已落地；更深的类型/实体行为待评估**
- 实现：`lib/model.js`、`lib/store.js`、`lib/store-backup.js`、`lib/extract.js`、`lib/transfer.js`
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
- **实体索引**：从 facets 建立 people / places / objects / topics 的轻量实体表（P1-4 基础版已实现）；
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

**可选分数字段（v2 内扩展，尚未进入排序公式）**：
- `confidence`、`importance`：0..1 的有限数；缺失时不添加，旧记录不膨胀；自动提炼卡由模型给出 0-1 分值（提示词已要求），模型未给出时补保守默认 `0.6` / `0.5`，越界夹取；`memory_feedback` 对已有 `confidence` 的卡片按 `ok` +0.05 / `wrong` −0.1 轻调；
- `normalizeRecord` 对越界数夹取到 0..1，对非数字/NaN/Infinity 删除字段（宽容加载，避免坏数据崩溃）；
- 灵魂 `validateSoul` 遇到存在的非法分值会抛 `SoulError('BAD_RECORD')`（严格导入）；导入/导出保留有效值；
- 当前仅写入/导出/展示，不参与热度或召回打分，留给 P2-2 反馈校准使用；自动提炼卡已产出分数字段（模型给分或默认 0.6 / 0.5），`memory_feedback` 轻调已有 `confidence`。

**`memory_type` 映射（兼容旧数据）**：
- `facets.types` 含 `howto` / `procedure` / `skill` → `procedural`（做事方法/技能）；
- 否则含 `event` / `experience` → `episodic`（有时间的经历/事件）；
- 否则 → `semantic`（事实/偏好/概念）。

新卡可以显式给 `memory_type`（合法值优先）；旧的只有 `facets.types` 的卡在加载时自动补齐。

**类型在召回/展示上的当前行为（轻量、保守）**：
- 写入：`memory_remember` 可显式传 `memory_type`；自动提炼与旧卡沿用 `facets.types` 推导；
- 召回：只在 cue 有**显式类型意图**时给小 boost（`TYPE_MATCH_BOOST = 0.05`）：方法类（怎么/如何/步骤/方法…）只给 `procedural` 卡、经历类（什么时候/那次/当时/日期…）只给 `episodic` 卡；无显式意图（如普通“房间布置”）boost=0，原分数不变；
- `strong` 判定保持原规则（维度命中 ≥2 或原文引用），但实体索引命中 ≥2 个不同实体也会视为 strong 增强；boost 只影响同一 strong 桶内的排序；
- 展示：召回候选/条目与 `memory_status` 输出 `memoryType`、`typeLabel`（事实 / 经历 / 方法）；快照行暂不改变格式以控制 token 预算。

**实体索引（轻量，P1-4）**：
- `lib/entity-index.js` 从 facets 的 people / places / objects / topics 建立实体表（`kind:norm`）；
- 纯 CJK 子串匹配、拉丁/数字整词边界、最长优先不重叠、默认忽略 <2 字符实体名；
- `recallByCue` 返回 `entities` 与 `entityScore`（记录拥有的命中实体 / 线索命中的去重实体），实体命中作为 strong/排序增强信号；不把实体表整表写入快照。

**`extensions` 约定**：
- 必须是普通 JSON 对象；不要放无法序列化的值/循环引用；当前不强制写入；
- 未来能力（教导、跨作用域桥接、外部引用、置信度等）优先放在 `extensions.<feature>` 或新增**可选**顶层字段，不改变既有字段语义；
- 导出/导入会原样保留；遇到未知 `extensions` 键不得丢弃或报错。
- 记忆反馈记录写在 `extensions.feedback`（`ok` / `wrong` / `forgot` 计数、`lastVerdict`、`lastAt`）；不参与召回权重，供后续校准。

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
   - 迁移只在内存加载时发生，不主动改写旧文件；需要落盘时由正常写入触发；
   - 首次以 v2 落盘前，先逐字节备份原文件为 `records.pre-v2.bak.json`（见 6.1）。
3. **未来版本不降级**：`schema_version > 2` 的记录、`version > 2` 的文档保留原版本与字段，不强行改写/降级；读未来版本插件应优先于旧版运行。
4. **灵魂兼容**：`format_version` 仍为 1；新增的 `schema_version` / `memory_type` / `extensions` 字段随记录深拷贝保留；旧灵魂导入时补模型字段；新增可选顶层 `scope` 已在 M1 支持（旧文档可无 scope）。
5. **测试要求**：新增字段/迁移必须有旧数据 → 新数据 → 再读写 → 导出/导入往返的测试；不改变既有字段语义；`npm test` 与 `dynamics-eval --strict` 不回归。
6. **回退**：迁移只加字段，旧版代码读取新记录时会忽略未知字段（导出/导入会保留）；自动备份的 `records.pre-v2.bak.json` 可用于恢复迁移前的 v1 文件，步骤与边界见 6.1–6.3。

### 6.1 迁移前备份（自动）

- **备份文件**：与 `records.json` 同目录的 `records.pre-v2.bak.json`（按目标文档版本命名，当前目标是 v2）。数据目录优先取配置的 `dataDir`；未配置时是 `$DSH_HOME/companion-memory`（未设 `DSH_HOME` 时为 `~/.dsh/companion-memory`）。作用域库放在各自作用域目录（`scopes/<kind>/<id>/`），每个库各有一份备份。
- **触发时机**：`MemoryStore.load()` 读到 `version: 1`（或无 `version` 字段）的 `records.json` 时，只在内存中迁移，并把原始文件字节留在内存；**首次 `saveRecords()`（包括 `put` / `remove` / 灵魂导入等任何会写 `records.json` 的路径）把迁移结果落盘之前**，先把原文件逐字节写为备份，再以 `version: 2` 写入 `records.json`。只读加载（没有发生写盘）不创建备份，旧文件保持原样。
- **只做一次、不覆盖**：备份以独占方式落位（先写临时文件并 fsync，再硬链接到备份路径；不支持硬链接的文件系统退回 `open('wx')` 独占创建）。同名备份已存在时原样保留并视为已备份；`records.json` 变成 v2 后重新加载不会再进入待备份状态；同一实例并发首次保存也只产生一份备份。
- **v2 / 未来版本**：只有 v2 的库、空库，以及 `version > 2` 的未来版本文档不创建备份，也不降级——文档 `version` 与未来 `schema_version` 的记录原样保留（同文档里的旧记录仍按现有规则补齐到 v2）。
- **备份失败**：权限不足、磁盘满、备份路径被目录等非普通文件占用等导致备份失败时，`saveRecords()` 抛错且**不会继续写 `records.json`**；原文件保持 v1 原样，待备份状态保留，修复原因后下一次保存会重试。写入中途失败会清理临时文件与半截备份，不会留下会被误认为“已有备份”的残缺文件。

### 6.2 恢复步骤（回到迁移前的 v1 数据）

1. **先停 DSH**：完全退出 DSH 宿主/服务（只关窗口不算），确保没有运行中的 `MemoryStore` 会在恢复文件后回写 `records.json`。
2. **保留现状**：把当前 `records.json` 另存一份（例如 `records.v2-current.json`）；迁移后新增/修改的记忆卡不在这份 v1 备份里。
3. **恢复文件**：把同目录的 `records.pre-v2.bak.json` 复制为 `records.json`（覆盖）。备份文件本身可以保留，下次迁移会识别它为“已有备份”而不再覆盖。
4. **重启 DSH**：加载时 v1 数据在内存中迁移；下一次写入前仍会复用已有备份，再以 v2 落盘。
5. **若目的是回退插件版本**：第 1 步停机后先恢复 `records.json`，再替换/降级插件，最后启动。旧版代码按 v1 结构读取；只要旧版不改写该文件，迁移新增的字段（`schema_version` / `memory_type` / 可选 `confidence` / `importance`）不会丢；若旧版重写过，则回到旧版结构（之后仍可再迁移）。

### 6.3 边界

- 备份只覆盖该库目录下的 `records.json`：不包含 `state.json`、`archive.jsonl`、灵魂导出文件，也不包含其他作用域的库。
- 备份是**首次 v2 落盘前的快照**，不会随之后写入更新；恢复它会丢失迁移之后新增/修改的所有记忆卡。需要持续备份请用灵魂导出或自行定期复制数据目录。
- 备份命名与触发只针对 v1（含缺 `version`）→ v2；未来若 `MEMORY_SCHEMA_VERSION` 升到 3，需按同样规则另设新备份名（如 `records.pre-v3.bak.json`）与触发逻辑。
- 非法 JSON 的 `records.json` 沿用旧行为：加载视为无记录、不创建备份、不改写；下次写入会以当前版本重写。遇到这种文件请先停 DSH 并人工留副本。
- 备份不改变迁移语义：迁移仍幂等，重复加载/保存不会重复改写记录；唯一新增副作用是 v1 首次写盘前多一个备份文件。

## 7. 扩展空间（预留给后续能力）

| 未来能力 | 预留位置 | 约定 |
|---|---|---|
| 教导模式（原则/正反例/回滚） | 独立 `teaching` 表/文件 + 作用域；记录可带 `extensions.teachingRefs` | 不改普通记忆卡语义，不删历史 |
| 置信度 / 重要性 / 来源权重 | 记录可选字段 `confidence` / `importance`（已加；自动提炼卡有默认值 0.6 / 0.5；尚未进入公式） | 先加可选字段并给默认值，再进入召回公式 |
| 实体索引（人/地/物/话题） | `lib/entity-index.js` 从 facets 派生（已加基础版） | facets 是事实源，索引可重建 |
| 跨作用域共享（shared） | `MemoryCenter` + 授权/审计；记录可带 `extensions.sharedFrom` | 默认拒绝，显式授权，逐条可撤回 |
| 外部归档/多模态引用 | `extensions.refs` 存 URI/哈希/位置 | 不在卡片正文存二进制；可重建 |

## 8. 验收 / 当前测试

- `tests/model.test.mjs`：记忆类型推导、单条规范化、未来版本不降级、records 文档 v1→v2 迁移、内存/落盘/重读、`MemoryStore.put` 规范化、`buildExtractionRecord` 新字段、灵魂导出/导入与旧灵魂补全、`confidence` / `importance` 规范化与严格校验（15 项）。
- `tests/migration-backup.test.mjs`：v1（含缺 `version`）首次落盘前逐字节备份与 v2 落盘、只读加载不建备份、再次加载/并发保存/已有同名备份不覆盖、仅 v2 与空库不建备份、未来版本不降级不建备份、备份路径被占用与写入中途失败的保护与重试（11 项）。
- `tests/entity-index.test.mjs`：规范化、facets 提取、valid/superseded 过滤、最长匹配/整词边界、评分与召回（13 项）。
- `tests/type-policy.test.mjs`：显式意图识别、boost 范围与同桶排序、无意图零影响、标签与纯度（15 项）。
- `tests/memory-center.test.mjs`：作用域隔离与按作用域导入导出（11 项，P4-1 M1）。
- `tests/archive-sqlite.test.mjs`：SQLite FTS5 归档索引后端——与内存版检索结果/统计一致、`resolveConfig` 合并、按轮聚合与向量 RRF/当前状态重排、持久化载入/刷新、clear/增量/上限/降级（5 项，Node 无 `node:sqlite` 时自动跳过）。
- `tests/privacy-audit.test.mjs`：敏感信息检测/脱敏与不误报、体检 `sensitive_data` 不回显原值、审计白名单与坏行、工具层 delete/purge/style clear/export(redact) 审计、看板审计汇总（9 项）。
- `tests/vector-index.test.mjs`（P2-1）：缓存指纹与失效（model/provider/endpoint/maxChars）、旧缓存兼容、增量/删除同步、维度/空向量整体校验、HttpEmbedder 分批/鉴权/超时/错误（9 项）。
- `tests/vector-sqlite.test.mjs`（P1-3 续）：SQLite 向量表 Float32 BLOB 往返/替换/重开、`VectorIndex` 增量与删除同步、指纹失效与维度失败不污染 DB、首次切换自动迁移旧二进制缓存、`resolveConfig` 合并（5 项，Node 无 `node:sqlite` 自动跳过）。
- `tests/encryption.test.mjs`（P2-4 静态加密）：密钥解析/环境变量/密钥文件、文本/JSONL/二进制信封与篡改/缺密钥、MemoryStore 加密与 fail-closed 不覆盖、明文→加密迁移与混合归档、迁移备份加密、style 画像与加密归档 rebuild、审计、向量缓存、归档重标与配置合并（10 项）。
- `selfcheck.mjs`：模型迁移 + store 升级 + 类型/实体/工具/体检/回顾集成固定用例（当前 75 项）；`npm test` 全过（另含 checkup 17、injection-cache 33、growth-recap 18、card-gating 38、output-schema 32、vector-index 9、vector-sqlite 5、migration-backup 11、archive-fixes 7、archive-rounds 4、archive-sqlite 5、privacy-audit 9、encryption 10、style-profile 23、dynamics-eval --strict 等模块测试）。
- `dynamics-eval --strict` 仍通过（P1-1 冲突/时间逻辑不受模型字段影响）。

## 9. 后续（按优先级）

1. **类型深化（下一轮）**：评估类型 boost 在真实评测集上的收益与误伤，补充英文/更多中文意图词；按需在快照展示类型标签，但要守住 token 预算；
2. **实体索引（下一轮）**：考虑实体别名/规范化合并（跨维度同名、简称）、与 `keywords` 的关系，以及按实体去重的候选展示；
3. **反馈与置信度**：`confidence / importance` 已预留并可在工具写入；后续接入 P2-2 反馈校准与召回公式（需评测验证）；
4. **P4-1 合并计划（低优先级）**：等模型稳定后再启动 M2 教导层、M3 Q群适配、M4 桥接；M0/M1 已完成的部分作为通用基础保留。
