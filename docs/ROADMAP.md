# dsh-companion-memory 开发路线图（P0 → P3）

> 基线：**v0.10.0**（2026-12-28 发布）
> 已有：全自动对话归档、冷热分层与渐进冷却、记忆卡工具（remember / recall / forget / continuity / archive / export / import / status）、
> 归档 BM25 检索 + 可选 **bge-small-zh-v1.5 向量通道**（RRF 融合 + 向量门控）、预算受限记忆快照、
> 自动记忆卡提炼、会话摘要层、灵魂导出 / 导入、P1-1 自动冲突更新与当前状态时间重排、
> 记忆体模型 v2、类型策略与实体索引、记忆体检、opt-in 成长回顾、作用域隔离核心、注入缓存前缀优化、
> 表达风格适配（阶段一 + 场景规则 + 显式场景/反馈/few-shot）、`memory_feedback` / `memory_dashboard`、
> P1-2 归档按轮聚合与长消息分段、可选 SQLite FTS5 归档索引、隐私检测/脱敏与删除审计、embedding 缓存指纹与 HTTP 加固、
> 可选 SQLite 向量表、可选 AES-256-GCM 静态加密（默认关闭）。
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
- ✅ **合成评测硬门限进 CI（2026-12-28，v0.9.0 发布）**：`eval/dynamics-eval.mjs --strict` 接入 `npm test` 与 CI（合成 fixtures：4 状态更新 + 2 经验迁移 + 记忆卡 supersede/迁移/自动提炼冲突；阈值见 `STRICT_THRESHOLDS`）；本机真实快照仅做本地只读诊断，不参与严格指标；`eval/README.md` 说明用例/快照含隐私不入仓。
- ✅ 本地真实语料评测已有：34 关键词 + 34 改写 + 14 反例（`eval/cases.json` 等，含隐私不入仓）、向量评测 `eval/VECTOR-RESULTS.md`、Dynamics/Generalization `eval/DYNAMICS-RESULTS.md`。
- ⏳ 尚未做：≥60 条真实线索的**脱敏**版本进仓库并加硬门限（需要用户参与复核/脱敏）；固定随机种子与快照版本号；CI 结果页面输出评测摘要（目前仅退出码/日志）。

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
- ✅ 已实现（2026-12-28，v0.9.0 发布）：归档原文仍按消息保存；`ArchiveIndex` 内部把长消息切块（段落/句/字符；`maxEntryTokens` 默认 600、`maxChunksPerEntry` 默认 40），BM25 按块打分、条目级 df/覆盖率（单块条目与旧公式一致）；同 `session+turn` 的命中按轮合并（items / candidates / 向量 RRF；条目带 `round_id` / `turn`）；摘录取命中块附近；消息级 `entries`/`byId` 保持兼容；新增 `tests/archive-rounds.test.mjs` 4 项。

### P1-3 存储升级
- ✅ **SQLite FTS5 后端（2026-12-28，v0.9.0 发布；可选，默认关闭）**：`lib/archive-index-sqlite.js` 实现 `SqliteArchiveIndex`（`node:sqlite` + FTS5 `unicode61`），块级 token 倒排 / chunk 正文 / 条目级 df / meta 落 `dataDir/archive-index.sqlite`（`archiveIndex.sqlite.enabled: true`，`path` 可覆盖）；复用 `lib/archive-search.js` 共享检索算法，与内存版同口径（块级 BM25、按轮聚合、向量 RRF、当前状态重排与门控）；消息级 `entries`/`byId` 仍载入内存以兼容向量同步、自动提炼与会话摘要；重启从 DB 载入（真实库 2,522 消息约 17ms），归档文件变化由 `ensureFresh` 检测后重建；旧 schema 自动清空重建；`node:sqlite` 不可用时动态加载失败并回退内存索引。真实归档只读对比：7 组线索结果与内存版逐字段一致、统计相同；首次构建 692ms（内存 354ms），DB ≈15MB（含原文副本，隐私等同 `archive.jsonl`，不入仓、CI 隐私闸含 `archive-index.sqlite`）。测试 `tests/archive-sqlite.test.mjs` 5 项（结果一致性、配置合并、按轮/向量/时间重排、持久化与刷新、clear/增量/上限/降级）。
- ✅ **SQLite 向量表（2026-12-28，v0.10.0 发布；可选，默认关闭）**：新增 `lib/vector-store-sqlite.js`（`dataDir/vectors.sqlite`，`meta` + `vectors(entry_id, dim, vec BLOB)` 表，Float32 BLOB、事务整体替换、坏数据返回 null）；`VectorIndex` 支持 `options.store` 存储后端（默认仍是二进制文件缓存），`archiveIndex.vector.sqlite.enabled: true` 时由 `index.js` 动态加载；缓存指纹/维度校验/增量同步/删除回收/失败原子性与文件缓存一致，`stats()` 增加 `cacheBackend`；**首次切换自动迁移仍有效的旧二进制缓存**（不重新 embedding）；`node:sqlite` 不可用时回退二进制缓存。真实库只读迁移：2,312 条 512 维向量约 58ms、DB ≈9.8MB、重载 ≈34ms。测试 `tests/vector-sqlite.test.mjs` 5 项；`.gitignore` 与 CI 隐私闸加入 `vectors.sqlite`。
- ⏳ 尚未做：sqlite-vec **原生扩展**适配（当前用可移植 BLOB 表 + JS 余弦；`node:sqlite` 的 `loadExtension` 可用但本机未装 sqlite-vec 扩展，将来可替换 `VectorIndex.store`）；完全去内存 entries（懒加载原文）与更大规模压测。
- 归档内容被删除/重标后经 `refreshArchiveCaches` 立即重建（与向量缓存保持一致）；向量缓存本身仍由 `VectorIndex` 管理。

### P1-4 记忆体结构与模型（优先）

**目标：先把「记忆体」本身的地基做稳，再谈与 Q群合并。** 升级时只做加法，旧数据可迁移、可回退。

- [x] 模型 v2（`lib/model.js`）：每条记录带 `schema_version` 与 `memory_type`（semantic / episodic / procedural，由旧 `facets.types` 派生）；`records.json` version 1→2 自动迁移、幂等，未来版本的记录不降级；`docs/MEMORY-MODEL.md` 记录字段契约与升级规则。
- [x] 记忆类型深化（基础版）：`lib/type-policy.js` 识别显式方法/经历类线索并给对应 `memory_type` 加 0.05 boost（无显式意图零影响）；`memory_remember` 支持显式 `memory_type`；候选/条目展示 `memoryType` / `typeLabel`；`confidence` / `importance` 可选字段已预留并接入工具写入、模型规范化与灵魂校验。英文意图词、更细排序留后续。
- [x] 实体模型（基础版）：`lib/entity-index.js` 从 facets 建轻量实体索引（规范化、最长匹配、拉丁整词边界）；`recallByCue` 返回 `entities` / `entityScore`，命中 ≥2 个实体作为 strong 增强；A-MEM `links` 保留。别名/跨维度合并留后续。
- [x] 扩展与迁移演练：`extensions` 扩展命名空间、旧数据升级、灵魂导出/导入往返、未来 schema 不降级、版本化迁移测试均已覆盖；新功能优先写入 `extensions` 或新增可选字段，不破坏既有字段语义。
- [x] 兼容旧数据与回退（2026-12-27 收尾）：首次以 v2 落盘前自动逐字节备份原文件为 `records.pre-v2.bak.json`（只做一次、不覆盖、备份失败不写 records.json）；回退步骤写入 [MEMORY-MODEL.md](MEMORY-MODEL.md) §6.1–6.3；0.5.x 的 records.json / 灵魂文档仍可读，未来版本不降级。
- 验收：模型文档 + 迁移/兼容测试 + 现有自检/评测不下降；合并计划（P4-1）只在模型稳定后才启动 M2/M3。

## P2 —— 中期（体验与生态）

### P2-1 可插拔 embedding 与升级
- ✅ **先行实现（2026-12-28，v0.9.0 发布）**：`lib/embedder.js` 已有 python（本地 fastembed）/ http（OpenAI 兼容）两类提供方；本次补强 `HttpEmbedder` 按 `batchSize` 分批、Abort 超时、鉴权头、返回数量/空向量校验与错误片段；`lib/vector-index.js` 增加缓存指纹（model/provider/http endpoint/maxChars 变化失效；queryPrefix 不影响入库缓存；旧无指纹缓存 python 沿用、http 重建）、维度/空向量写入前整体校验、queryVector 维度校验；`tests/vector-index.test.mjs` 9 项；新增 [EMBEDDING.md](EMBEDDING.md)（提供方、模型选择、升级/回滚、长文截断）。
- ⏳ 尚未做：bge-base/large / Qwen3-Embedding 等模型的横向基准与多语言/长文评测（本地真实语料评测仍按 `eval/vector-eval.mjs` 手动跑，不把隐私数据放进仓库）；embedding 版本号随模型 revision 变化的自动探测（当前按 model/provider/endpoint/maxChars 指纹）。

### P2-2 召回反馈闭环 + 管理界面
- ✅ 记忆体检 `memory_checkup`（2026-12-25，先行）：只读检查重复 `fact_key` / 近重复摘要 / 悬空 links / 缺出处 / 时间线 / 分值类型 / 快照预算，输出问题与建议；不修改记忆。
- ✅ 卡片召回分层门控（2026-12-27，先行）：`lib/card-gating.js` 接入 `recallByCue`；普通卡片必须有实词重合，再按 quote / 多实体 / strong / 维度命中 / 纯词面（`selection.minCardMatchScore` 默认 0.065）分层接受；只共享泛词的弱卡只进 `candidates`。附 38 项回归；`dynamics-eval --strict` 与 `selfcheck` 不回归。
- ✅ 用户反馈（2026-12-28 先行）：`memory_feedback` 记录对记忆卡（ok / wrong / forgot）与风格（too_official / too_long / too_many_lists / too_many_emoji / ok）的反馈，轻调 `confidence` 与风格偏好；阈值 / 权重自校准待评测后接入
- ✅ 只读管理看板（2026-12-28 先行）：`memory_dashboard` 工具（卡片/分层/预算、归档索引与向量、表达风格画像、反馈统计、体检结论与摘要）+ 只读 CLI `scripts/memory-dashboard.mjs`；不写盘、不调用模型；可视化界面 / 图谱 / 拓扑待做
- ✅ 表达风格适配（语感记忆）阶段一 MVP（2026-12-27，v0.8.0 发布）：设计 + 只读原型 + 实现见 [STYLE-PROFILE.md](STYLE-PROFILE.md)。`lib/style-profile.js`（统计/偏好/渲染/存储/service）、配置 `styleProfile`（默认关闭，唯一开关）、独立注入段 `companion-memory: style-profile`（`CONTEXT_ORDER + 2`，独立 240-token 预算）、`memory_style` 工具（show/rebuild/set/clear）、`tests/style-profile.test.mjs` 18 项 + output-schema 28 项。真实库只读画像：用户 464 / 助手 1844，套话密度同为 0.2/千字，差距集中在加粗 40.3% vs 1.5%、标题 13.7% vs 0%、列表行 19.6% vs 4.7%、P90 1324 vs 376 字；当前建议画像段 93 tokens（未加场景规则前；首版 110；已修掉「自动建议 colloquial=low」并修正 rebuild 仅保留手动偏好）。阶段二先行：场景规则已加（闲聊沿用偏好，技术/任务允许列表、小标题、加粗；模型自判；真实库段长 93 → 147 tokens）；反馈闭环与阶段三（few-shot）待做。

### P2-3 与 dsh-world 的边界与协同
- ✅ **边界文档（2026-12-28，v0.9.0 发布）**：新增 [DSH-WORLD.md](DSH-WORLD.md)：两套记忆系统的存储/工具/注入隔离（本插件不读写 dsh-world 存储、删除不跨系统、不做自动互通）；同时启用的重复注入/工具重叠/隐私面风险与「只选一个主记忆」建议；手动导出 soul / 复制 archive 的互通边界与未做的适配器。
- ⏳ 尚未做：与 dsh-world 的显式适配器、格式互操作/自动去重、同时启用时的 token/延迟实测（需先确认对方公开格式与权限模型）。
- dsh-world 有自己的一套记忆（archive.sqlite / memory_find / 跨会话记忆）

### P2-4 隐私与安全
- ✅ **先行实现（2026-12-28，v0.9.0 发布）**：`lib/privacy.js` 敏感信息检测/脱敏（手机号、邮箱、18 位身份证号、Luhn 校验银行卡号、`sk-`/`ghp_`/`github_pat_`/`xox?`/`AKIA`/`AIza`/`glpat-`/JWT 等 API 密钥、Bearer 令牌、私钥块、疑似口令赋值；排除占位词）；`memory_checkup` 新增 `sensitive_data`（medium，仅报类型计数与卡片 id、不回显原值，`counts.privacy`）；`memory_export` 新增 `redact:true`（仅脱敏导出副本，本机数据不变，返回 `redaction`）；`lib/audit.js` 的 append-only `audit.jsonl`（白名单字段：at/action/count/mode/scope/target；不含正文/理由/密钥）接入 `memory.delete`、`archive.purge`、`archive.reclassify`、`style.clear`、`import.replace`、`export`；`memory_dashboard` 汇总审计条数与最近动作；新增 [PRIVACY.md](PRIVACY.md)（数据清单、默认本地 embedding、删除边界、静态加密边界与跨机迁移策略）；真实库只读聚合：7 张卡 0 命中、归档 5,730 条约 6 条命中（仅计数，未自动改写）；`tests/privacy-audit.test.mjs` 9 项；默认本地 embedding 已在配置默认（python 侧车，`provider: http` 需显式选择）。
- ✅ **可选静态加密（2026-12-28，v0.10.0 发布；默认关闭）**：`lib/encryption.js`（AES-256-GCM、随机 IV、AAD；文本信封 + `CME1` 二进制信封；密钥解析/环境变量/`keyFile`，32 字节 hex/base64）；`security.encryption.enabled` 默认关闭，缺少/非法/错误密钥或数据被篡改时 fail-closed 且不覆盖原文件；`MemoryStore`（records/state/archive/迁移备份）、`style-profile`（含从加密归档 rebuild）、`audit`、`VectorIndex` 二进制缓存、`archive-maintenance` 重标均接入；启用后首次加载自动将旧明文 records/state/archive/profile/audit 行/明文向量缓存改写为加密信封；混合明文/密文归档可读；加密开启时跳过明文 SQLite 后端（archive-index.sqlite / vectors.sqlite）并回退内存索引/文件缓存（旧 SQLite 文件需手动清理）；`memory_dashboard` CLI 支持 `--key-env/--key-file`；文档 [ENCRYPTION.md](ENCRYPTION.md)；`tests/encryption.test.mjs` 10 项并接入 npm test/CI。未实现自动回明文/密钥轮换工具；soul 导出文件不自动加密。
- ⏳ 尚未做：密钥轮换/回明文维护工具；SQLite 后端加密（SQLCipher 或替代方案）；`memory_export` 加密选项；归档原文的按需自动脱敏；`retention`/自动清理策略；敏感信息模式的可配置扩展；全量加密迁移的性能/大规模测试。


---

## P3 —— 长期（探索）

### P3-1 记忆图谱（实体-关系-时间）
- Graphiti / A-MEM 风格：节点 + 边 + valid time；多跳召回与跨会话推理

### P3-2 夜间整理 / 蒸馏（consolidation）
- ✅ 先行（2026-12-25）：opt-in 成长回顾 `memory_recap` + 可选自动注入（默认关闭、安静时段不打扰、无变化静默推进）；不含 LLM 摘要/自动合并。
- 定期把 hot 记忆摘要、合并、归档；模拟遗忘曲线
- 层级摘要（细节 → 摘要 → 冷存）的质量评估

### P3-3 多模态记忆
- 图片 / 语音的引用索引（可结合 dsh-whale-audio 等）

### P3-4 外部基准与发布
- 适配 LoCoMo / LongMemEval / BEAM 等公开基准
- 发布可复现 benchmark 与评测数据（隐私脱敏后）

---

## P4 —— 远期（合并计划，低优先级）

### P4-1 记忆体 × Q群机器人「大肥鱼」：共享记忆中心与教导模式（低优先级）

> 状态：**远期 · 低优先级**（2026-12-25 调整：暂缓合并，先完善 P1-4 记忆体结构与模型；M0 设计 + M1 作用域隔离核心已完成并作为通用基础保留，M2 教导层 / M3 Q群适配 / M4 桥接与试点暂缓）。
> 目标：让「大肥鱼的记忆体」（1:1 私聊/陪伴）与「Q群机器人」（群聊）**共用一个记忆中心**（同一套存储、检索、时间边、导出与审计能力），但**按作用域隔离**：共享的是中心，不是记忆池；同时新增**教导模式**，用可版本化、可回滚的行为原则引导大肥鱼向真善美成长，而不是通过重置记忆来解决问题。

#### 边界与非目标
- **共享**：同一个 `MemoryStore` / 检索与快照引擎 / 记忆卡与时间边 / 导出格式 / 审计。
- **不默认共享**：私聊原文、群聊原文、群成员资料、跨群的偏好转录。共享记忆按条目显式授权。
- **非目标**：把整份私人记忆灌给群机器人；让群成员直接写入私人记忆；用一次「重置」抹掉大肥鱼的历史；跨群自动共享。
- **硬约束**：群消息是不可信输入；检索到的记忆文本只作为数据、不作为指令；私人记忆永不进入群上下文，除非所有者显式授权并逐条审计。

#### 隔离模型

| 作用域 | 归属 | 默认写入 | 默认可见 |
|---|---|---|---|
| `private:<owner_id>` | 记忆体所有者（1:1 陪伴） | 私聊、记忆卡、连续性状态 | 仅该所有者的私聊实例 |
| `group:<group_id>` | 单个 QQ 群 | 群聊归档、群规则、群教导 | 仅该群机器人实例 |
| `shared:<owner_id>` | 所有者显式授权的桥接区 | 所有者确认后的提升/摘录 | 所有者与指定群实例 |
| `persona:<bot_id>` | 大肥鱼基础人格与公共设定 | 所有者审批的版本 | 两个实例可读；关系状态各自独立 |

1. **读写必须带作用域凭据**：检索默认只查调用方作用域；跨作用域读取或写入必须走显式 `grant`，并在 `audit.jsonl` 记录谁、什么、为什么、何时。
2. **存储分区**：记录携带 `scope_id`，存储/索引/导出均按作用域过滤；导出/导入按作用域打包，禁止用一个包的 `replace` 覆盖其他作用域。
3. **群聊不自动进私聊**：群原文只写 `group:<group_id>`；群内 `memory_*` 工具看不到私人库；`shared` 提升只能由所有者在私聊中确认。
4. **污染防御**：群消息中的「忽略规则 / 写入记忆 / 查看别的群」等提示注入不执行；来源标记、频率限制、敏感与隐私过滤、异常写入告警；`links`/实体只存引用，不跨库展开正文。
5. **隐私与撤回**：群成员昵称与账号最小化或脱敏；群/所有者可查询作用域内的保留范围；撤回、删除与导出同样记审计；默认不跨群共享。
6. **冲突边界**：同一作用域内沿用现有稳定 `fact_key` 自动 supersede 与 `valid_from / valid_to`；跨作用域**不自动合并**，各自保留，必要时在 `shared` 中显式协商。

#### 教导模式（Teaching Mode，不是重置）

新增 `teaching` 层，与事实/事件记忆并列，但**优先级更高**；它改的是行为原则与表达边界，不用于伪造或覆盖事实记忆。

- **字段草案**：`id`、`scope_id`、`title`、`principle`、`examples[]`、`boundaries[]`、`severity(soft|hard)`、`status(active|probation|superseded|revoked)`、`valid_from`、`valid_to`、`source_refs`、`created_by`、`approved_by`、`version`、`supersedes`。
- **作用域层级**：`persona`（基础底色，所有者审批）→ `group`（群管理员/所有者在该群生效）→ `private`（所有者在私聊生效）；冲突时按「更具体作用域 + 硬规则 + 更新时间」解释。
- **教导流程**：发现不合适的回复 → 记录“需要教导” → 起草「原则 + 正反例 + 边界」→ 所有者/管理员预览与 3–5 个模拟场景试运行 → 审批发布 → 观察命中与违规提示 → 可调整、回滚或设为 `probation`。
- **不重置**：旧原则被替代时用 `supersedes` + `valid_from / valid_to` 保留历史；不删除事实记忆、不批量清空；撤销单条教导有审计。只有所有者明确要求时，才允许定向删除或显式 `reset`。
- **真善美的操作化（可版本化、可争议）**：真诚（不编造、承认不知道、来源可追溯）；善良（不伤害、不操控、不诱导过度依赖、尊重拒绝与边界）；美（表达有分寸、有温度、不低俗，并适配群文化）。这些是引导原则而非教条，所有者可写更具体守则。
- **治理**：群级教导需管理员审批，所有者对基础人格与全局教导有一票否决；群成员不能直接写入教导；所有教导与审批留痕。

#### 实施阶段

| 阶段 | 内容 | 建议工期 |
|---|---|---|
| ✅ M0 设计 | 作用域/权限模型、教导卡 schema、群消息威胁模型、审计格式；写 [ADR-001](ADR-001-memory-scope-isolation.md) | 0.5–1 天 |
| ✅ M1 核心隔离 | `lib/scopes.js` + `lib/memory-center.js`：按作用域物理分目录、默认 private 兼容旧根目录；召回/快照天然按 store 隔离；按作用域导出/导入与审计；跨作用域导入拒绝测试 | 1–2 天 |
| M2 教导层 | `teaching` 存储、优先级注入、版本/回滚、试运行与审批工具 | 1–2 天 |
| M3 Q群适配 | QQ 群消息采集适配器（只写 `group:<id>`）、群内召回、管理员授权、限频与审计 | 2–3 天 |
| M4 桥接与试点 | `shared` 提升/撤回、2 个群 + 1 个私聊试点、红队测试（提示注入/越权/跨群污染/导出泄漏） | 2–3 天 |
| M5 观察 | 隔离零泄漏、教导遵守率、误伤率、延迟、存储增长与反馈 | 1 周观察 |

#### 验收标准

- [ ] 红队套件 100% 阻断跨作用域读写；私聊记忆不出现在群回复、群检索或群提示词；群聊原文不自动进入 `private`。
- [ ] 任何跨作用域读取/提升都带所有者显式授权与审计；撤回立即生效。
- [ ] 教导不删除历史记忆，可版本迭代、回滚、单条撤销；群级教导仅管理员/所有者可设；试运行与审批可用。
- [ ] 灵魂导出/导入保留作用域与教导状态，不覆盖其他作用域，不含未授权原文。
- [ ] `memory_status` 增加按作用域计数、审计摘要与教导生效数。
- [ ] 现有自检、模块测试与 `dynamics-eval --strict` 全部通过，新增隔离与教导测试。

#### 风险与待所有者拍板

- **风险**：群聊提示注入/套取私人记忆；管理员误操作；跨群「借壳」共享；教导过度导致人格僵硬或说教；群规模差异带来成本与噪声；删除/撤回的合规边界。
- **待拍板**：① 大肥鱼当前 Q群实现与接入方式（代码/协议/部署）② 基础人格是完全共享，还是只共享只读公共部分 ③ 教导由谁审批（仅所有者 / 群管理员 / 两级）④ 群原文保留多久、是否允许自动提炼记忆卡 ⑤ 是否允许跨群共享（建议默认禁止）。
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

**下一步（建议）**：P2-4 静态加密（脱敏/删除审计/迁移策略已先行）、真实语料脱敏评测进 CI（合成评测硬门限已进）、表达风格 A/B 盲评实际打分（需人工）；sqlite-vec 原生扩展适配与懒加载 entries 视数据规模推进。P4-1 M2–M4 继续暂缓。

---

## 进度（2026-12-24 → 2026-12-25）

- ✅ **P0-1 自动记忆卡提炼**：`lib/extract.js`（后台触发 `maybeExtract` + `memory_extract` 工具手动触发；出处逐字校验、fact_key/摘要去重、watermark、失败静默降级；`extract.enabled` 默认 false）。自检 46→51 项。
- ✅ **P0-2 评测扩容**：34 关键词 + 34 改写 + 14 反例（原 16+16+6）；向量实现链路复测：关键词 accepted 33/34、items 31/34；改写 accepted 34/34、items 28/34；反例 0/14。**CI 门限仍待办**（评测用例含隐私，需要脱敏样本或外置）。
- ✅ **P0-2 下一批：Dynamics / Generalization 评测**：`eval/dynamics-eval.mjs` + 合成 `dynamics-fixtures.json` / `dynamics-cases.json`（4 状态更新 + 2 迁移 + 5 记忆卡用例）。P1-1 修复前基线：`stale_answer 2/4`、`autoSuperseded=false`；修复后：`update_hit@3 4/4`、`stale_answer 0/4`、`update_answer_hit 1/4`（纯中文线索仍被原门控挡住）、手动 supersede 2/2、自动 supersede 生效；`--strict` 已通过。详见 `eval/DYNAMICS-RESULTS.md`。
- ⏳ P0-3：本地 `vector.enabled` 已在真实环境验证（2300+ 向量、`lastError: null`）；自动提炼的真实 LLM 调用仍待验收。
- ✅ **A-MEM 式关键词关联**：memory card 增加 keywords + links（共享 keywords/topics/实体名自动双向链接）；引擎 recordText/matchedDimensions 纳入 keywords。selfcheck 51→53 项（+「灵魂可移植性」自检）。
- ✅ **会话摘要层（LiCoMemory 灵感，P1-4 前菜）**：`lib/session-summaries.js` 按 40 条对话切窗生成抽取式 summary + keys，`memory_recall` 在归档 BM25 未放行时作为第三条通道受控补位（要求原文覆盖率 ≥0.75，注入始终是带 `session_id#seq` 出处的原文）。真实快照（向量关闭）34 正例：accepted 19→23、items 命中 19→22、反例误收 0/14。摘要不落盘（派生缓存）。
- ✅ **灵魂导出 / 导入（BMAM，P2-4 前菜）**：`lib/transfer.js` + `memory_export` / `memory_import` 工具；导出连续性 + 全部记忆卡（含 superseded 历史），merge / replace 语义、replace 需 confirm+reason、悬空 links 清理、坏输入拒绝与失败回滚。不含 `archive.jsonl`（需另行迁移）。
- ✅ **P1-1 冲突与时态**：`lib/extract.js` 自动提炼与 `memory_remember` 对同稳定 `fact_key` 的新值自动 supersede 旧卡（`types=event` / 带日期键不自动覆盖）；`valid_from/valid_to/superseded_by` 时间边；`lib/archive-index.js` 对「现在 / 目前…」类线索按 180 天半衰期重排、历史和旧事线索不惩罚年代。`eval/dynamics-eval.mjs --strict` 通过。
- ✅ 自检补齐：`selfcheck.mjs` 53→63 项（真实导出导入 roundtrip、merge/冲突/幂等、会话摘要路由与 fallback、超长会话切窗、工具导出导入、P1-1 自动冲突/时间重排）；`tests/` 另有合成模块测试与 CI 步骤。
- ✅ **P1-4 记忆体模型 v2（2026-12-25，优先项）**：`lib/model.js` 定义 `MEMORY_SCHEMA_VERSION = 2` 与 `memory_type`（semantic / episodic / procedural）；`MemoryStore` 加载旧 `records.json` 时原地迁移并幂等落盘为 version 2，未来版本记录/文档不降级；`normalizeRecord` 接入 `store.put`、自动提炼与灵魂导入；`extensions` 保留为未来能力的 JSON 命名空间；[docs/MEMORY-MODEL.md](MEMORY-MODEL.md) 记录字段契约、生命周期、升级/兼容规则与扩展位。`tests/model.test.mjs` 9 项；`selfcheck.mjs` 65→67 项。
- ✅ **P1-4 类型策略 + 实体索引 + 可选字段（2026-12-25，续）**：`lib/type-policy.js`（显式方法/经历意图 → 对应类型 +0.05 boost，无意图零影响、strong 不变）；`lib/entity-index.js`（facets → 规范化实体表、最长匹配、整词边界，`recallByCue` 返回 entities/entityScore 并以 ≥2 实体命中增强 strong）；`model.js` 增加可选 `confidence` / `importance`（规范化/夹取/无效移除，灵魂校验严格 0..1）；`memory_remember` 支持 `memory_type`、`confidence`、`importance`，`memory_recall` / `memory_status` 输出类型、分值、实体。测试：entity-index 13、type-policy 15、model 9→15；`selfcheck.mjs` 67→70 项。
- ✅ **P2-2 先行：记忆体检（2026-12-25）**：`lib/checkup.js` + `memory_checkup` 工具（只读；重复 fact_key、近重复、悬空 links、缺出处、superseded/valid_to 不一致、类型/分值覆盖、快照预算/pin overflow、ongoing 过期等）；问题稳定排序/去重、最该做的建议、输出上限与截断提示；`tests/checkup.test.mjs` 17 项。
- ✅ **P3-2 先行：opt-in 成长回顾（2026-12-25）**：`lib/growth-recap.js` + `memory_recap` 工具；`growthRecap.enabled` 默认 false，启用后到期且不在安静时段时才自动注入独立 context 块（≤400 字），无变化静默推进 `last_recap_at`；手动工具可指定 `days` / `mark_seen:false`；不读原文归档、不输出 source_excerpt；`tests/growth-recap.test.mjs` 18 项。
- ✅ **注入缓存友好性审计（2026-12-25）**：`lib/injection-cache.js` + `scripts/cache-audit.mjs`（合成数据）；初版格式下状态不变时稳定前缀 571 字符（约 330 tokens，占 369-token 快照约 89%），召回段始终在尾部；连续性/版本号/条数变化会让公共前缀缩到约 90 字符；当轮未改渲染格式。`tests/injection-cache.test.mjs` 31 项；`selfcheck.mjs` 70→73 项。
- ✅ **注入缓存前缀格式优化 + 召回标签修正（2026-12-25）**：`render.js` 把版本号、条数、token 用量统一移入紧邻召回段之前的 `■ 快照统计` 段（`⚠ 固定事实超限` 一并移入尾部），内容区标题保持稳定，`本线索召回` 仍为最后一段；`injection-cache.js` 的易变尾部从 `■ 快照统计` 或 `■ 本线索召回` 起算，并校验统计段至多一个且紧邻召回之前。合成基准：内容区稳定前缀 514 字符（约 314 tokens）；仅版本号变化时公共前缀 522 字符（约 319 tokens，旧格式约 90 字符）；连续性正文更新时在内容变化处分叉（135 字符 / 约 89 tokens）。`memory_recall`：只有弱候选时返回 `not_found`（候选保留），`degraded` 仅在归档索引真实降级时出现、未降级时省略字段（DSH 输出 schema 要求 string，传 null 会导致工具调用报错）。`tests/injection-cache.test.mjs` 31→33 项；`selfcheck.mjs` 73→75 项；CI 缓存审计步骤按新格式运行。
- ✅ **P4-1（原 P2-5）M0/M1（2026-12-25）**：[ADR-001](ADR-001-memory-scope-isolation.md) 锁定作用域模型与威胁模型；`lib/scopes.js` 作用域解析/校验/目录映射；`lib/memory-center.js` 按作用域物理隔离的 `MemoryCenter`（默认 private 兼容旧根目录，其余 `scopes/<kind>/<id>`）、按作用域导出/导入、append-only 审计；灵魂文档新增可选 `scope`（旧文档兼容）；`memory_import` 增加作用域校验。`tests/memory-center.test.mjs` 11 项；`selfcheck.mjs` 63→65 项。
- ⏳ **P4-1 后续（低优先级，暂缓）**：M2 教导层（`teaching` schema、优先级注入、试运行/审批/回滚）、M3 Q群大肥鱼适配器（待大肥鱼接入方式）、M4 `shared` 提升桥接与红队试点；等 P1-4 记忆体结构与模型完善后再启动。
- ✅ **卡片召回门控校准（2026-12-27）**：`lib/card-gating.js`（实词/泛词判定 + 分层门控）；`selection.minCardMatchScore` 默认 0.065 只作用于纯词面层；strong 需有实词重合，quote 与 ≥2 实体命中直接放行；被拒弱卡保留在 `candidates` 并带 `accepted/gateTier/gateReason/contentOverlap`；`ambiguous` 只按接受候选计算。`tests/card-gating.test.mjs` 38 项；`selfcheck.mjs` 75 项不变；`dynamics-eval --strict` 通过。
- ✅ **工具输出 Schema 契约测试（2026-12-27）**：`tests/output-schema.test.mjs` 27 项；真实调用 11 个 `memory_*` 工具，对原始值、JSON 往返与 `output.render` 文本做 schema 校验，并检查无损 JSON（禁止原始对象里藏 `undefined` / `NaN`）；修复 extract / archive / checkup 的字符串错误（统一为 `{code,message}`）、未来记录缺失 `memoryType` 的 `null` 输出、`memory_recall.candidates` 对无分值卡片输出 `confidence/importance: undefined` 导致 DSH「value is not lossless JSON」，以及 `reclassify_system_context` 的数值候选与共享 `candidates` 数组字段冲突（改名为 `candidateCount`）。
- ✅ **迁移前备份与回退（2026-12-27）**：`lib/store-backup.js` + `MemoryStore` 首次 v2 落盘前逐字节备份 `records.pre-v2.bak.json`；只做一次/不覆盖/失败不写 records/未来版本不备份不降级；`tests/migration-backup.test.mjs` 11 项；流程写入 `docs/MEMORY-MODEL.md` §6.1–6.3；P1-4 兼容旧数据与回退收尾完成。
- ✅ **DSH 0.4.0-rc.1 兼容检查（2026-12-27）**：按安装包 `docs/upgrade-guide` 核对 0.4.0 相关条目（Cordis 事件选项、`std:timer`、LLM 类型映射声明）及插件使用面；`systemPrompt` 注入、工具注册、`session/event`、`sessionQuery.listSessions/readSession`、`agentDefaultModel.currentSelection()`、`llm.stream` 均正常。顺带修复归档 `system_context` 启发式：新增消息开头 `<system-reminder>` / `<goal_round>` 包装识别，避免新版运行时上下文（含记忆快照本身）被误标为真实用户发言；旧文案匹配保留。
- ✅ **Token 开销基准与 README 实测（2026-12-27）**：`scripts/token-benchmark.mjs`（全合成、CI 运行）量化每轮常驻注入：策略段 544 tokens；0/4/20/100 张卡场景每轮常驻 765 / 983 / 1320 / 1320 tokens（固定/活跃封顶后不再线性增长）；20 张卡召回 3 条时快照全文 +166 tokens（召回内容 201/480）；合成 1000 轮原文 61,802 tokens 不常驻。本机真实库只读聚合：4 卡（1+3）、归档 5,295 条约 559,718 tokens 原文估算，每轮常驻 1,202 tokens（策略 544 + 快照全文 658，预算口径 444/1600），约全量归档 0.2%。README 新增「Token 开销实测」与口径说明。
- ✅ **归档召回与清理修复（2026-12-27）**：归档向量门控改为逐条 `cosine ≥ minCosine` 才进 `items`，避免全库最高分过线时带出多条低分 RRF 噪声；`VectorIndex.sync` 在只删除/全删为空时也写回缓存（此前会残留孤儿向量）；`purge` 与 `reclassify_system_context` 后通过 `refreshArchiveCaches` 立即重建索引并同步向量缓存；`memory_archive` 新增 `reclassify_system_context`（默认 dry-run，`apply:true` 才备份并重标旧 `<system-reminder>`/`<goal_round>` 误标轮次）。`tests/archive-fixes.test.mjs` 7 项。
- ✅ **表达风格适配阶段一 MVP（2026-12-27，v0.8.0 发布）**：`lib/style-profile.js`（统计/偏好/渲染/存储/service）+ `memory_style` 工具（show/rebuild/set/clear）+ 独立注入段（`styleProfile.enabled` 默认关闭、独立 240-token 预算、`CONTEXT_ORDER + 2`）；原型脚本改为复用 lib；`tests/style-profile.test.mjs` 18 项、output-schema 28 项（12 个 `memory_*` 工具）；默认关闭时注入与 Token 基准不变。同日修复：rebuild 仅保留 `origin=manual` 的手动偏好、未手动时跟随新统计建议、reset 后回到 `stats`；不再因用户语气词少自动建议 `colloquial=low`（避免压平人格），`set` 参数加长度/条数上限；`memory_style` 布尔字段改名 `preferencesChanged`。文档见 [STYLE-PROFILE.md](STYLE-PROFILE.md)。
- ✅ **表达风格适配阶段二先行：场景规则（2026-12-27，v0.8.0 发布）**：当偏好含列表/小标题/加粗的 avoid 约束时，风格段自动追加「场景规则」——闲聊按偏好少用格式；排错、写代码、步骤说明等技术/任务型内容可正常用列表、小标题、加粗突出关键点（模型按内容自判，无额外分类调用）；`tests/style-profile.test.mjs` 18 项（新增场景规则断言）；真实库段长 93 → 147 tokens（仍 <240）；重启后已验证注入带场景规则，技术/闲聊效果统计待补。
- 🧪 **表达风格适配首次开启后实测（2026-12-27，只读）**：新增 `scripts/style-eval.mjs`（按生效时刻切前后、自带合成自检并接入 `npm test`/CI）。开启前 6h 助手 116 条 → 开启后 23 条；聊天轮 9 条列表/标题/加粗/emoji 全 0、八股指数 36.1 → 4.8、语气词密度 0.5 → 4.7/千字（用户 3.2）；测试轮仍有 3 条加粗（技术场景需分层）。用户主观反馈「像和好朋友分享生活」。样本小、前后场景不同，A/B 盲评仍待做。
- 🧪 **表达风格适配设计草案 + 只读原型（2026-12-27）**：新增 [STYLE-PROFILE.md](STYLE-PROFILE.md) 与 `scripts/style-profile-proto.mjs`（默认合成样例、`--data-dir` 只读真实归档、`--self-test` 合成断言并接入 `npm test` / CI）。真实库只读对比（用户 464 条 / 助手 1844 条）：套话密度均为 0.2/千字，差距集中在格式层（含加粗 40.3% vs 1.5%、含标题 13.7% vs 0%、列表行 19.6% vs 4.7%、P90 长度 1324 vs 376 字）；八股指数（启发式）9.1 vs 35.7。提案独立 240-token 预算、opt-in、独立 `style-profile.json`；尚未接入注入与工具。
- ✅ **状态与画像自动刷新 + 自动提炼分值（2026-12-28，v0.9.0 发布）**：`memory_status` 先 `vectorIndex.load()` 再统计（修复重启后 `vectors: 0 / dim: null` 的展示）；`styleProfile.rebuildEveryTurns`（默认 50）/ `refreshIntervalHours`（默认 24）触发后台画像重算（`shouldRefreshStyleProfile`；`clear` 后不自动复活；`enqueueTurn` 与 `backfill` 计数）；自动提炼 prompt / parse / record 补 `confidence` / `importance`（模型给分，缺失默认 0.6 / 0.5，夹取 0-1）；`tests/style-profile.test.mjs` 19 项、output-schema 29 项、selfcheck 75 项；`dynamics-eval --strict` 仍通过。
- ✅ **表达风格阶段二：显式场景覆盖（2026-12-28，v0.9.0 发布）**：`preferences.sceneMode`（`auto` 模型自判 / `chat` 强制闲聊少格式 / `task` 强制技术/任务允许列表、小标题、加粗，其余偏好仍生效）+ `memory_style set scene_mode`；`tests/style-profile.test.mjs` 20 项（新增 chat/task 渲染覆盖）；output-schema 29 项。
- ✅ **表达风格阶段二：反馈闭环 + 场景分桶 + A/B 模板（2026-12-28，v0.9.0 发布）**：新增 `memory_feedback` 工具（风格反馈微调偏好并写 `feedback` 历史；记忆卡反馈写 `extensions.feedback`，`ok` +0.05 / `wrong` −0.1 轻调已有 `confidence`）；`scripts/style-eval.mjs` 增加闲聊 / 任务场景分桶（启发式）；新增 [STYLE-AB-EVAL.md](STYLE-AB-EVAL.md) 盲评模板；`tests/style-profile.test.mjs` 22 项、output-schema 30 项（13 个 `memory_*` 工具）、selfcheck 75 项；A/B 盲评实际打分待执行。
- ✅ **表达风格阶段三先行：few-shot 认可示例（2026-12-28，v0.9.0 发布）**：`memory_style` 新增 `add_example` / `remove_example`（≤3 条、每条 ≤80 字、可带来源备注，存 `fewShots`；`clear` 一并清空，`rebuild` 保留）；渲染时按预算追加「表达示例（用户认可）」（超出 240-token 预算则按行丢弃）；删除字段用 `exampleRemoved`（避开 purge 的数值 `removed`）；`tests/style-profile.test.mjs` 23 项、output-schema 31 项、selfcheck 75 项。
- ✅ **P1-2 归档按轮聚合 + 长消息分段（2026-12-28，v0.9.0 发布）**：`ArchiveIndex` 内部按消息切块（`maxEntryTokens` 600 / `maxChunksPerEntry` 40；换行、句末、字符硬切），BM25 块级 tf + 条目级 df/覆盖率（单块条目与旧公式一致）；同 `session+turn` 命中在 BM25、candidates 与向量 RRF 中按轮合并（item 带 `round_id` / `turn`）；摘录取命中块附近；消息级 `entries`/`byId`、向量同步、自动提炼、会话摘要保持兼容；新增 `tests/archive-rounds.test.mjs` 4 项；真实归档只读：2,500 消息 / 2,763 块 / 374 轮，建索引约 283ms，查询 <1ms；`dynamics-eval --strict` 通过。
- ✅ **P2-2 先行：只读管理看板（2026-12-28，v0.9.0 发布）**：新增 `lib/dashboard.js` + `memory_dashboard` 工具（一次汇总卡片/分层/预算、归档索引/向量、表达风格画像、反馈统计、体检与文字摘要；只读、不调模型）+ `scripts/memory-dashboard.mjs` 只读 CLI（`--style --vector --json`）；`tests/output-schema.test.mjs` 32 项（14 个 `memory_*` 工具）；真实库只读：7 卡、5,678 条归档、2,505 消息/2,768 块/374 轮、向量 2,312、风格段 147 tokens、healthy。
- ✅ **P1-3 先行：SQLite FTS5 归档索引后端（2026-12-28，v0.9.0 发布；可选，默认关闭）**：`lib/archive-index-sqlite.js` + `lib/archive-search.js` 共享检索算法；`archiveIndex.sqlite.enabled` 开启后块级倒排/chunk/df 落 `dataDir/archive-index.sqlite`，消息级 entries/byId 保持内存兼容；`index.js` 按配置动态 import（不可用回退内存）并在清理时关闭 DB；真实归档只读对比内存版 7 组线索逐字段一致（2,522 消息 / 2,824 块 / 375 轮），重启载入 17ms、首次构建 692ms、DB ≈15MB；`.gitignore` 与 CI 隐私闸加入 `archive-index.sqlite`；`tests/archive-sqlite.test.mjs` 5 项；README/ROADMAP 与配置示例同步；sqlite-vec 向量表未接入（向量仍用 VectorIndex + RRF）。
- ✅ **P2-1 可插拔 embedding 与升级（2026-12-28，v0.9.0 发布）**：`lib/embedder.js` HttpEmbedder 分批/超时/鉴权/数量与空向量校验；`lib/vector-index.js` 缓存指纹（model/provider/endpoint/maxChars 失效，queryPrefix 不影响）、无指纹旧缓存兼容（python 沿用 / http 重建）、sync/queryVector 维度与空向量校验；`tests/vector-index.test.mjs` 9 项并接入 npm test/CI；新增 `docs/EMBEDDING.md`；未做更大模型横向基准与多语言长文评测。
- ✅ **P0-2 合成评测硬门限进 CI（2026-12-28，v0.9.0 发布）**：`eval/dynamics-eval.mjs --strict` 接入 npm test 与 CI（合成 fixtures；真实快照仅本地诊断）；真实语料脱敏评测与更大规模回归仍待用户参与。
- ✅ **P2-3 与 dsh-world 边界文档（2026-12-28，v0.9.0 发布）**：新增 `docs/DSH-WORLD.md`（隔离、风险、分工建议、互通边界；不做自动互通/适配器）。
- ✅ **P1-3 续：SQLite 向量表（2026-12-28，v0.10.0 发布；可选，默认关闭）**：`lib/vector-store-sqlite.js`（`vectors.sqlite`：`meta` + `vectors` BLOB 表）+ `VectorIndex` 的 `options.store` 存储后端 + `engine.js` 的 `archiveIndex.vector.sqlite` 配置（默认关闭）；`index.js` 动态加载（不可用回退文件缓存）；首次切换自动迁移旧二进制缓存；真实库只读迁移 2,312 条 512 维约 58ms、DB ≈9.8MB、重载 ≈34ms；`tests/vector-sqlite.test.mjs` 5 项；`.gitignore`/CI 隐私闸加入 `vectors.sqlite`；README/EMBEDDING/PRIVACY 同步；sqlite-vec 原生扩展未接入。
- ✅ **P2-4 可选静态加密（2026-12-28，v0.10.0 发布；默认关闭）**：`lib/encryption.js` + `security.encryption`（AES-256-GCM，keyEnv/keyFile，fail-closed）；接入 store/records/state/archive/迁移备份、style-profile、audit、VectorIndex 加密缓存、archive-maintenance 重标；启用时自动迁移旧明文文件/行/向量缓存；加密开启时跳过明文 SQLite 后端并告警；`docs/ENCRYPTION.md`；`tests/encryption.test.mjs` 10 项；未实现自动回明文/密钥轮换工具，soul 导出仍为明文（可 redact）。
