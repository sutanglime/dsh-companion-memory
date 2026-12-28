# dsh-companion-memory

[![npm version](https://img.shields.io/npm/v/dsh-companion-memory.svg)](https://www.npmjs.com/package/dsh-companion-memory)
[![npm downloads](https://img.shields.io/npm/dm/dsh-companion-memory.svg)](https://www.npmjs.com/package/dsh-companion-memory)
![selfcheck](https://github.com/sutanglime/dsh-companion-memory/actions/workflows/selfcheck.yml/badge.svg)
![license](https://img.shields.io/badge/license-MIT-blue.svg)

陪伴 AI 的**本地长期记忆** DSH 插件：每轮自动归档对话，旧事渐进冷存、按线索想起；需要时只注入一小块有预算的记忆快照，并在事实被更新时让旧记忆自动失效。**不是把上下文窗口撑得更大，而是让该记住的记住、该想起的想起。**

设计思路来自公开方案
[`Companion-AI-Memory-Context-Token-Optimization`](https://github.com/ARCHEON999/Companion-AI-Memory-Context-Token-Optimization)。
本插件是**独立实现**：代码与提示词均为自行编写，未复制上游文本或代码。
上游仓库未声明 LICENSE，再分发时请保留本说明并自行评估。

## 30 秒看懂

- **会记住**：每轮用户与助手的对话自动归档到本地；工具结果、系统消息与推理不入档。
- **不撑爆**：每轮只注入有预算上限的记忆快照（默认 1600 tokens，三桶互不借用）；旧事不会因为年头久被丢掉，需要时按线索从冷库取回。
- **会成长**：记忆卡保存事实、偏好、事件、做事方法；关键词/主题自动建双向链接；同一事实被更新时旧卡自动失效并保留历史。
- **可带走**：人格与全部记忆卡可导出/导入为一份「灵魂」JSON；数据默认只在本机。

## 30 秒演示（合成示例）

> 下面是用合成数据做的示意，实际是否回忆由模型按工具说明调用 `memory_recall` 决定。

```text
会话 A（新会话）
你：帮我记一下，我周末想去海边看日出。
助手：好，记下了。

几天后，会话 B（另一个新会话）
你：我周末原本打算做什么来着？
助手：（调用 memory_recall，命中「周末 / 海边 / 日出」）
     你之前说周末想去海边看日出，原话来自 12 月 20 日的归档。
```

换个会话、过几天再问，旧事仍能按线索取回；正常聊天时不会把整段历史塞进上下文。

## 快速开始

1. 在 DSH 的插件管理里安装 `dsh-companion-memory`（`plugin_manager` 的 `install_bundle`，target 填 `dsh-companion-memory`，或在插件市场搜索启用）。需要 DSH ≥ 0.2.0（已在 0.4.0-rc.1 实测）、Node ≥ 22。
2. 装好后正常聊天即可：对话自动归档；首次可让助手调用 `memory_archive` 的 `backfill` 回填历史轮次（默认关闭，按需执行）。
3. 需要人格与相处状态时，用 `memory_continuity` 写入基础人格与当前状态；需要自动提炼记忆卡时，再开启 `extract`（默认关闭）。

> 默认即可工作：不配置模型也能归档与按线索召回。`extract` 与向量通道默认关闭，按需启用。

## 适合谁

- **适合**：长期使用 AI 陪伴、希望它跨会话记得你的偏好/约定/旧事，又不想每轮把全部历史塞进提示词；重视本地存储与可迁移；使用 DSH 的用户。
- **不太适合**：把它当通用知识库 RAG、多模态记忆或云端多端同步服务；或者期待「零配置自动学会一切」（自动提炼默认关闭，召回由模型按线索调用工具）。

## 它做什么

| 机制 | 实现 |
| --- | --- |
| 全自动归档 | 订阅 `session/event` 提交后事件流，每轮用户与助手原文追加进 `archive.jsonl` |
| 冷热分层 | `pinned` / `hot` / `cold` 三层，`tier` 只决定调用位置，原文归档不动 |
| 热度公式 | `heat = 0.45*F + 0.35*R + 0.20*O`，F 为去重且每日封顶的有效提及频率 |
| 渐进冷却 | 细节(≤72h) → 摘要(≥24h 可用后) → 冷库(候选宽限期 7 天 + 热度 <0.30 或 14 天未提及) |
| 线索召回 | 三通道：记忆卡 `0.80*S + 0.20*C`（自带维度索引）+ 归档原文 BM25 词法检索 + 会话摘要层（40 条切窗关键词路由，仅在归档词法未放行时受控补位）；**都不惩罚年代** |
| 预算约束 | 快照 1600 tokens = 固定 160 / 活跃 960 / 召回 480，互不借用 |

## Token 开销实测（2026-12-28）

> 口径先说清：token 数全部用插件内置的保守估算（`estimateTokens`：中文 1 字≈1 token，拉丁/数字/其他约 4 字符≈1 token），**不是具体厂商 tokenizer 的计费值**。`快照内容` = `buildSnapshot` 的固定 + 活跃（含连续性）预算口径；`快照全文` = `renderSnapshotText` 实际渲染文本的估算（含标题、统计行）；`每轮常驻合计` = 策略段 + 无召回时快照全文，未计服务商前缀缓存，`growthRecap` 默认关闭、不计入。可复现基准：`node scripts/token-benchmark.mjs`（[scripts/token-benchmark.mjs](scripts/token-benchmark.mjs)，全合成数据，不读真实记忆；CI 也会跑）。

**合成基准**（固定策略段 544 tokens；4 种记忆卡规模）：

| 记忆卡总数 | 实际注入（固定 + 活跃） | 快照内容 tokens（预算口径） | 快照全文 tokens（渲染） | 每轮常驻合计（策略 + 快照） |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 0 + 0 | 45 | 221 | 765 |
| 4 | 1 + 3 | 299 | 439 | 983 |
| 20 | 2 + 8 | 681 | 776 | 1320 |
| 100 | 2 + 8 | 681 | 776 | 1320 |

- 记忆卡从 4 张涨到 100 张，每轮常驻注入只从 **983 → 1320 tokens**（+337）；条数与预算封顶后不再线性增长（100 张场景实际只注入 2 条固定 + 8 条活跃）。
- **召回按需付费**：20 张卡场景命中 3 条时，快照全文从 776 → 942 tokens（**+166 tokens**），3 条召回内容成本 201 tokens（在 480 预算内）；不调用 `memory_recall` 就没有这部分。
- **归档不常驻**：合成 1000 轮 / 2000 条消息的全量原文约 61,802 tokens；插件只把它留在本地，按线索取回 ≤3 条 / ≤480 tokens。4 张卡时常驻注入 983 tokens 约相当于这份合成全量归档的 1.6%（只是规模参照）。

**本机真实数据只读聚合**（2026-12-28；只统计数字，不输出任何记忆正文）：

- 真实库：7 张有效卡（1 固定 + 6 活跃）、归档 5,603 条（原文约 645,062 tokens 估算）；
- 策略段 **544 tokens**；快照全文 **876 tokens**（内部预算口径 686 / 1600）；未启用表达风格适配时每轮常驻合计约 **1,420 tokens**；
- 启用表达风格适配并注入当前风格段（147 tokens）时每轮约 **1,567 tokens**，约为该份全量归档原文估算的 **0.24%**；
- `memory_checkup`：`healthy: true`（7 张有效卡、无悬空 links）；卡片门控 38 项回归与 `eval/dynamics-eval.mjs --strict` 仍通过。

**怎么读这张账**：

- 常驻成本 = 固定的策略段（544 tokens）+ 有上限的快照（默认内容预算 ≤1600；渲染文本会略高于内容预算，因为含标题、统计行）。当前真实库未启用风格段时每轮约 1.4k tokens，启用后约 1.57k tokens；上下文预算越小，这段固定成本占比越高。
- 真正省的是「不把全部历史塞进去」：旧事留在本地归档，只有命中线索才取回，单次 ≤3 条 / ≤480 tokens。
- 若服务端支持提示词前缀缓存，前缀格式优化有额外收益：合成缓存审计里内容区稳定前缀约 **314 tokens**、跨轮公共前缀约 **344 tokens**（仅版本号变化时 522 字符 / 319 tokens），实际折扣由服务商缓存策略决定。
- 未计入：`extract` 自动提炼（默认关闭，只有开启后才会触发额外模型调用，费用取决于 provider/model）、`growthRecap` 自动回顾（默认关闭，到期才额外注入 ≤400 字）、`styleProfile` 表达风格适配（默认关闭，开启后真实库当前画像注入段约 147 tokens/轮，独立 240 预算，另计），以及 `memory_recall` 的工具调用本身。

## 工具

- `memory_remember` — 写入/更新一条记忆卡（带来源片段、主题、维度索引、`keywords`；按共享关键词/主题自动建立双向 `links`）。新建卡若同时提供稳定的 `fact_key`，会自动把同键旧卡标记 `superseded`（事件 / 带日期键除外）。可选 `memory_type`（semantic / episodic / procedural）与 `confidence` / `importance`（0–1，预留给反馈校准）。
- `memory_recall` — 按用户线索检索冷库，**三条通道一起查**：记忆卡（带维度索引、强精确匹配优先）、
  归档原文（BM25 词法，返回命中片段）与会话摘要层（归档词法没放行时的受控补位，要求命中原文与线索
  加权覆盖率 ≥0.75）。注入的永远是带出处的原文条目。候选/条目带 `memoryType`、`typeLabel` 与实体匹配信息；
  显式「方法/经历」类线索会给对应类型的卡片 0.05 的 boost（普通线索不变）。普通记忆卡需通过分层门控
  （quote / 多实体 / strong / 维度命中，或纯词面有实词重合且 `matchScore ≥ selection.minCardMatchScore`，默认 `0.065`）
  才会被接受，只共享泛词的弱卡仅留在 `candidates`。返回 `matched` / `ambiguous` / `not_found`，
  **没有任何条目被接受时返回 `not_found`**；`degraded` 只在归档索引真实降级时出现，未降级时省略该字段。
  候选与正文共用 ≤3 条、≤480 tokens。
- `memory_forget` — `delete`（连归档副本一起清）、`supersede`（更正并保留旧版本）、
  `recall_only`（问到再说）、`unpin`、`allow_normal`。
- `memory_continuity` — 写入基础人格与当前相处状态；`reset: true` 在用户明确要求时清空两者。
- `memory_archive` — `stats` 归档量与会话分布、`backfill` 从会话日志回填历史轮次、
  `purge` 清理本插件归档副本（按会话 / 按时间 / 全部，需用户明确依据）、
  `reclassify_system_context` 重标旧版误标的 `<system-reminder>` / `<goal_round>` 归档轮次
  （默认 dry-run，`apply: true` 才备份并写盘）。
- `memory_export` — 导出「灵魂」：连续性状态（基础人格 / 当前相处状态 / state_version）与全部记忆卡
  （含 superseded 历史），可返回 JSON 文本或用 `file_path` 写盘；**不含 `archive.jsonl`**。
- `memory_import` — 从 `memory_export` 的 JSON 文件或文本恢复。`merge`（默认）保留本机、相同 id 跳过、
  空实体字段补齐；`replace` 清空记忆卡与连续性后整份恢复，必须 `confirm: true` 且带用户依据 `reason`。
- `memory_status` — 各层条目数、Top 热度、预算余量、最近一次冷却结果。
- `memory_checkup` — 只读记忆体检：重复 `fact_key`、近重复摘要、悬空 `links`、缺出处、时间线/分值/类型异常、
  快照预算与固定事实超限；返回问题、健康结论与最该做的建议。
- `memory_recap` — 生成「成长回顾 / 周报」：回顾最近新增、更新、更正的记忆与连续性变化（可选 `days`、
  `mark_seen`）；只读记忆卡摘要，不输出原文归档。
- `memory_style` — 表达风格适配（语感记忆，**opt-in，默认关闭**）：`show` 查看画像与偏好、`rebuild` 从归档只读重算统计
  （默认保留手动偏好，`reset_preferences: true` 用统计建议覆盖）、`set` 修改偏好旋钮（回复长度 / 列表 / 标题 / 加粗 /
  emoji / 口语度 / 场景模式 / 禁用说法 / 备注）、`add_example` 添加用户认可的回复示例（≤3 条、每条 ≤80 字）、
  `remove_example` 按 `example_id` 删除、`clear` 清空画像。只调表达方式，不改人格与记忆内容；
  需配置 `styleProfile.enabled: true` 才注入（独立 240-token 预算，见 [docs/STYLE-PROFILE.md](docs/STYLE-PROFILE.md)）。
- `memory_feedback` — 记录用户反馈：`target` 传记忆卡 id（`verdict`: `ok` / `wrong` / `forgot`）或 `"style"`
  （`ok` / `too_official` / `too_long` / `too_many_lists` / `too_many_emoji`），`note` 可选；
  记忆卡反馈记入 `extensions.feedback` 并轻调 `confidence`（`ok` +0.05 / `wrong` −0.1），
  风格反馈记入 `style-profile.json` 的 `feedback` 并微调对应偏好（一步）。
- `memory_dashboard` — 只读记忆管理看板：一次返回卡片/分层/预算、归档索引与向量、表达风格画像与偏好、
  反馈统计、体检结论与一句话摘要；不修改数据、不调用模型。也可用
  `node scripts/memory-dashboard.mjs --data-dir <dataDir> --style --vector` 在命令行只读查看。

删除与更正会**立即**让已授权的召回副本失效，不需要等 30 分钟许可到期。

## 全自动对话归档怎么工作

- 订阅 `session/event`（post-commit 的追加事件流），只取 `user/message` 与 `assistant/message`；
  工具结果、系统消息与推理**不入档**。
- 正文优先用 Session 自带的 `deriveEventMessage(event)` 还原，失败时退回事件 `data`，
  并以 `content` / `blocks` / `parts` 三种命名的容错方式读取文本块。
- **业务上下文会被标记**：harness 把运行时上下文、时间戳与注入块也作为 user 消息写进日志。
  这些条目标记为 `system_context: true`，可与用户真实发言区分（实测在历史日志中约占 user 消息的 1/3）。
- `turn` / `step` 由 `turn/start`、`step/start` 事件推进的游标补齐，用户消息也能正确归属轮次。
- 水印按 `(session_id, seq)` 记录，**写入成功后才推进**，所以同一条不会重复入档；
  进程异常退出漏掉的轮次可以用 `memory_archive` 的 `backfill` 幂等补回。
- 回填通过 `ctx.sessionQuery` 读取历史会话日志；首次建议手动执行一次 `backfill`。

## 归档原文怎么被召回（词法索引）

`archive.jsonl` 会建一份**内存倒排索引**，作为 `memory_recall` 的第二条通道：

- **只索引对话轮次**：`system_context` 注入块、空正文（纯工具轮）、记忆卡条目都不进索引。
- **BM25 + IDF 打分**：稀有词（专有名词、项目名）权重天然高于泛词；
  出现频率超过语料 35% 的 token 直接当噪声忽略。
- **不惩罚年代**：打分完全不读时间字段，同内容不同年代分数相同；同分按 id 升序稳定排序。
- **强度门控**：命中要同时满足「分数 ≥ `minScore`」和「含稀有词（df ≤ 5%）」才当作已定位；
  否则只返回候选卡，请用户补一句线索——避免"自信地错"。
- **长消息分段**：超过 `maxEntryTokens`（默认 600）的消息按换行 / 句末标点切块（单句过长按字符硬切，最多 `maxChunksPerEntry` 默认 40 块）；BM25 按块打分，每个线索 token 取该消息最优块的部分分再求和（短消息与原公式一致），摘录取命中块附近。
- **按轮聚合**：同一 `session_id + turn` 的多条消息命中合并为一个交互轮（条目带 `round_id` / `turn`），避免用户一句 + 助手一串中间说明同时挤进结果；向量 RRF 同样按轮合并。底层 `entries` / `byId` 仍按消息存（向量同步、自动提炼、会话摘要不受影响）。
- **增量与保鲜**：运行期新归档的轮次即时入索引；外部改动按文件大小每 60 秒检测一次后重建。
- **上限保护**：超过 `maxEntries` 后退化为"先到的这些"，并在结果里如实标记 `degraded`。
- **默认只放内存**：内存索引里含原文 token；需要落盘时可选 SQLite FTS5 后端（见下）。

实测（2026-12-28 本机 2,500 条消息 / 2,763 块 / 374 交互轮）：首次建索引约 280 ms，单次查询约 0–1 ms。
词法检索的固有短板见下方「已知边界」。

### 可选：SQLite FTS5 后端（P1-3，默认关闭）

数据规模变大、不想把倒排表常驻内存时，可把块级 token 倒排（FTS5，`unicode61`）、chunk 正文、条目级 df 与 meta
落到 `dataDir/archive-index.sqlite`（`archiveIndex.sqlite.path` 可覆盖路径）：

```yaml
archiveIndex:
  sqlite:
    enabled: true           # 默认 false（内存倒排）
    path: ''                # 留空 = <dataDir>/archive-index.sqlite
```

- 检索口径与内存版完全一致（复用 `lib/archive-search.js`：块级 BM25、按轮聚合、当前状态重排、向量 RRF，含相同门控）；
  消息级 `entries` / `byId` 仍载入内存，向量同步、自动提炼、会话摘要无需改动。
- 重启后直接从 DB 载入（真实库 2,522 条载入约 17ms）；`ensureFresh` 首次立即按归档文件大小校验，变化时全量重建；
  运行期新增轮次增量写入；旧 schema 自动清空重建。
- 需要 Node 自带 `node:sqlite`（Node ≥22.13 / 24 可用）；动态加载失败时自动回退内存索引并告警。
- 代价（本机只读对比 2,522 消息 / 2,824 块 / 375 轮）：首次构建约 692ms（内存版 354ms），单次查询 1–34ms（内存版 <1ms），
  DB 约 15MB。7 组线索的 items / candidates / 分数 / 摘录 / 门控与内存版逐字段一致。
- **隐私**：DB 含归档原文副本与 token，隐私级别等同 `archive.jsonl`；不要提交到版本库（`.gitignore` 与 CI 隐私闸已覆盖）
  或放进公开备份。默认关闭。
- 尚未接入 sqlite-vec 原生扩展：归档索引的向量仍在下面「SQLite 向量表」里可选落 SQLite，检索仍复用同一套向量 RRF。

### 可选：SQLite 向量表（P1-3 续，默认关闭）

向量默认落 `dataDir/vectors-<model>.bin`（二进制缓存）。想统一进 SQLite 时，可开启**可移植的 SQLite 向量表**
（独立文件 `dataDir/vectors.sqlite`，不依赖 sqlite-vec 原生扩展；`vectors(entry_id, dim, vec BLOB)` 存 Float32，余弦仍由 JS 计算）：

```yaml
archiveIndex:
  vector:
    enabled: true
    sqlite:
      enabled: true          # 默认 false（二进制文件缓存）
      path: ''               # 留空 = <dataDir>/vectors.sqlite
```

- 与文件缓存共用同一套指纹失效 / 维度校验 / 增量同步 / 删除回收逻辑（`VectorIndex` 的 `store` 存储后端）；模型切换、`provider` / HTTP `endpoint` / `maxChars` 变化仍会失效重建。
- **首次切换自动迁移**：开启时若发现有效的旧二进制缓存，会自动写入 SQLite 并沿用，不重新 embedding；之后重开从 SQLite 载入。
- 实测（本机只读、临时 DB）：2,312 条 512 维向量迁移/写入约 58ms、DB 约 9.8MB、重载约 34ms；向量统计带 `cacheBackend: sqlite`（`memory_status` / `memory_dashboard`）。
- 需要 Node 自带 `node:sqlite`（同归档 SQLite 后端）；动态加载失败自动回退二进制缓存并告警。
- **隐私**：向量是派生数据但能反映语义，`vectors.sqlite` 与 `vectors-*.bin` 一样不进版本库（`.gitignore` / CI 隐私闸）。
- 尚未接入 sqlite-vec 原生扩展：当前是可移植 BLOB 表 + JS 余弦；将来可通过替换 `VectorIndex.store` 接入扩展而保持上层不变。

## 语义向量通道（可选，v0.4.0 起）

默认关闭；开启后归档检索从纯 BM25 变成 **BM25 + 向量余弦的 RRF 融合**，
门控也从「必须命中稀有拉丁词」放宽为「原门控 或 向量最高余弦 ≥ `minCosine`」——
纯中文线索终于也能被判定为已定位。

```yaml
archiveIndex:
  vector:
    enabled: true
    provider: python            # python（本地 fastembed 侧车）或 http（OpenAI 兼容 /embeddings）
    model: BAAI/bge-small-zh-v1.5
    python: 'C:\path\to\python.exe'   # 装了 fastembed 的 Python
    cacheDir: 'C:\path\to\fastembed_cache'   # 可选
    endpoint: ''                # provider=http 时的 OpenAI 兼容 /embeddings
    apiKeyEnv: ''               # provider=http 时从该环境变量读密钥（不写进配置）
    minCosine: 0.56
    rrfK: 60
```

- 本地提供方：`pip install fastembed onnxruntime`，插件会常驻拉起 `scripts/embed_worker.py`；
  模型首次会下载（可设 `env: { HF_ENDPOINT: 'https://hf-mirror.com' }`）。
- HTTP 提供方：OpenAI 兼容 `POST { model, input }`，按 `batchSize` 分批、带超时；返回数量/空向量/维度不符都会报错并退回 BM25。
- 向量缓存落 `dataDir/vectors-<model>.bin`（派生数据，删掉会自动重建；只给新条目算增量）；
  缓存带 **指纹**：`model` / `provider` / HTTP `endpoint` / `maxChars` 任一变化都会失效重建，`queryPrefix` / `apiKey` 不影响。
  旧缓存（无指纹）默认 `python` 可沿用，HTTP 会重建详见 [docs/EMBEDDING.md](docs/EMBEDDING.md)。
- **失败即降级**：没配置、Python 没装、模型下载失败，都退回纯 BM25，不影响其他功能。
- 实测（i7-14700HX / CPU / 1824 条）：全量 15s、单条查询 1.7ms、内存 ~300MB、512 维。
- 评测（`eval/VECTOR-RESULTS.md`）：关键词题 top3 15/16、改写题 top3 11/16、反例 1/6 误收；
  补同义召回，但不替代 BM25。
- 与 dsh-world 的边界（不自动互通、同时启用的建议）见 [docs/DSH-WORLD.md](docs/DSH-WORLD.md)。

## 自动记忆卡提炼（v0.5.0 起）

`extract` 开启后，会用当前模型从**新归档轮次**里自动提炼记忆卡（默认关闭）：

- 触发：每写入一轮归档后检查；新归档 ≥ `minEntries`（默认 8）且距上次 ≥ `cooldownMs`（默认 10 分钟）才跑一次；
- **出处可核验**：`source_excerpt` 必须能在对应归档条目里逐字找到，否则丢弃；
- 去重与冲突：带稳定 `fact_key` 的新值会自动让同键旧卡失效（旧卡标记 `superseded`，保留历史与 `valid_from / valid_to`）；`event` 类型、带日期键或仅摘要词法相似度 ≥ 0.72 的仍按重复跳过；
- 成功后才推进 `extract_watermark`（按会话记录 seq）；失败不推进，下次重试；
- 失败静默降级（只写日志），不影响正常对话。

```yaml
extract:
  enabled: true
  minEntries: 8
  cooldownMs: 600000
  maxCards: 8
  provider: ''   # 留空 = 用当前默认模型（agentDefaultModel）
  model: ''
```

工具 `memory_extract` 可手动触发（`force: true` 忽略条数门槛）。
## 注入

每轮把**连续性状态 + 固定事实 + 相关活跃记忆**作为一个动态上下文块注入，
整体受 1600 tokens 约束；冷库正文不注入，只在用户给出线索时由工具取回。

## 数据位置

默认 `$DSH_HOME/companion-memory/`：

```
records.json   记忆卡
state.json     连续性状态、计数器、归档水印
archive.jsonl  原文归档（追加写）
style-profile.json  表达风格画像（启用后才有）
audit.jsonl    删除/导出审计（只含动作、时间、条数等元数据）
vectors-*.bin  向量缓存（启用向量通道后，可从归档重建）
archive-index.sqlite  可选 SQLite FTS5 归档索引（默认关闭，含原文副本）
vectors.sqlite 可选 SQLite 向量表（默认关闭，派生数据）
```

## 隐私与安全（P2-4）

- **敏感信息检测**：`memory_checkup` 新增 `sensitive_data`（medium）问题——扫描有效卡里的手机号、邮箱、
  身份证号、银行卡号、API 密钥、Bearer 令牌、私钥与疑似口令赋值；只报类型计数与卡片 id，不回显原值。
- **导出脱敏**：`memory_export { redact: true }` 对导出副本做深度脱敏（`[已脱敏:<类型>]`），本机数据不变；
  记忆卡检索/归档原文不会被自动改写。
- **删除审计**：`audit.jsonl` append-only，记录 `memory.delete` / `archive.purge` / `archive.reclassify` /
  `style.clear` / `import.replace` / `export` 等动作的时间、条数与范围，**不写正文、理由或密钥**；
  `memory_dashboard` 会汇总审计条数与最近动作。
- **静态加密（可选，默认关闭）**：`security.encryption.enabled: true` 后使用 AES-256-GCM 加密 records/state/archive/style/audit 与向量二进制缓存，
  支持 `keyEnv` / `keyFile`（32 字节 hex 或 base64）；缺密钥/错密钥/篡改 fail-closed；开启时自动把旧明文数据迁移为加密信封，
  SQLite 后端（明文）会被跳过并回退。详见 [docs/ENCRYPTION.md](docs/ENCRYPTION.md);
  迁移步骤（灵魂导出/导入、归档复制、派生缓存重建、按作用域隔离）与完整边界见 [docs/PRIVACY.md](docs/PRIVACY.md)。

## 装到别人的陪伴 AI 上

1. 把这个 `dsh-companion-memory/` 目录给对方（打包、发布 npm 或收进插件市场都可以）；
2. 对方用 `plugin_manager` 的 `install_bundle`，target 指向该目录或包名；
3. 新 bundle 会通过 HMR 直接激活，**不用重启**；
4. 建议的上手顺序：`memory_archive` 的 `backfill` 回填历史 → `memory_continuity` 写入自己的
   基础人格与当前相处状态 → 之后正常聊天即可。

**分发时必须注意**：

- 插件目录里的 `archive.jsonl` / `records.json` / `state.json` 是你**自己的私密记忆**，
  不要把 `$DSH_HOME/companion-memory/` 一起打包发出去。插件是代码，记忆是隐私。
- 本插件是 DSH 专用：依赖 `ctx.tools` / `ctx.systemPrompt` / `session/event` / `ctx.sessionQuery`。
- 代码与提示词为 MIT（见 `LICENSE`）；设计思路出处见本文件开头的说明。

## 版本更新（v0.10.0，2026-12-28）

这一版在 v0.9.0 基础上新增**可选的 SQLite 向量表**与**可选的 AES-256-GCM 静态加密**（两者默认关闭），并补齐相应的文档、测试与隐私闸；v0.9.0 的全部内容见下方版本更新说明。

- **P1-3 续：SQLite 向量表（可选，默认关闭）**：新增 `lib/vector-store-sqlite.js`（`vectors.sqlite` 中 `meta` + `vectors` 表，Float32 BLOB、事务整体替换、坏行/不完整返回 null）；`VectorIndex` 支持 `options.store` 存储后端（默认仍是二进制文件缓存），开启 `archiveIndex.vector.sqlite.enabled` 时由 `index.js` 动态加载并通过 `store` 使用 SQLite；首次切换自动迁移仍有效的旧二进制缓存（不重新 embedding），缓存指纹/维度校验/增量同步/删除回收行为与文件缓存一致；`stats()` 增加 `cacheBackend`；新增 `tests/vector-sqlite.test.mjs` 5 项。真实库只读迁移：2,312 条 512 维向量约 58ms、DB ≈9.8MB、重载 ≈34ms。尚未接入 sqlite-vec 原生扩展（当前 BLOB + JS 余弦）。`.gitignore` 与 CI 隐私闸加入 `vectors.sqlite`。
- **P2-4 静态加密（可选，默认关闭）**：新增 `lib/encryption.js`（AES-256-GCM 信封 + `CME1` 二进制信封 + 密钥解析/环境变量/密钥文件）；`security.encryption` 配置（默认关闭，缺密钥/非法密钥 fail-closed）；`MemoryStore`（records/state/archive/迁移备份）、表达风格画像（含从加密归档 rebuild）、审计日志、向量二进制缓存、归档重标全部接入加密；启用时自动将旧明文 records/state/archive/style/audit 行/明文向量缓存迁移为加密文件；加密开启时跳过明文 SQLite 后端并回退内存索引/文件缓存（旧 SQLite 文件需手动删除）；`memory_dashboard` CLI 支持 `--key-env/--key-file`；新增 [docs/ENCRYPTION.md](docs/ENCRYPTION.md)；`tests/encryption.test.mjs` 10 项。未实现自动回明文/密钥轮换工具；soul 导出文件不自动加密。

- **测试与 CI**：`npm test` 全绿（新增 vector-sqlite 5、encryption 10；含 selfcheck 75、output-schema 32 项/14 工具、style-profile 23、archive-rounds 4、archive-sqlite 5、privacy-audit 9、vector-index 9、checkup 17、card-gating 38、migration-backup 11、archive-fixes 7 等）、`eval/dynamics-eval.mjs --strict` PASSED、缓存审计与 Token 基准正常、隐私词扫描无命中。

## 版本更新（v0.9.0，2026-12-28）

这一版汇总 v0.8.0 之后的改动：新增记忆反馈与管理看板两个工具、表达风格阶段二/三先行、P1-2 归档按轮聚合与长消息分段、可选 SQLite FTS5 归档索引后端、隐私检测/脱敏与删除审计、embedding 缓存指纹与 HTTP 加固，以及合成评测进 CI。

- **状态与画像自动刷新小修**：`memory_status` 查向量状态前先加载磁盘缓存（重启后不再误显示 `vectors: 0 / dim: null`）；表达风格画像在归档新增达到 `styleProfile.rebuildEveryTurns`（默认 50 条）或画像超过 `refreshIntervalHours`（默认 24h）后随下一次归档后台重算（`clear` 后不自动复活）；自动提炼卡新增 `confidence` / `importance`（提示词要求模型给 0-1；缺失时默认 0.6 / 0.5，越界夹取）。
- **表达风格阶段二：显式场景覆盖**：风格偏好新增 `sceneMode`（`auto` 模型自判 / `chat` 强制闲聊少格式 / `task` 强制技术/任务允许列表、小标题、加粗，其余偏好仍生效），`memory_style set scene_mode` 可切换。
- **表达风格阶段二：反馈闭环与场景分桶**：新增 `memory_feedback` 工具（风格与记忆卡反馈；风格反馈微调偏好并写入 `feedback` 历史，记忆卡反馈写 `extensions.feedback` 并轻调 `confidence`）；`scripts/style-eval.mjs` 新增闲聊/任务场景分桶；新增 [docs/STYLE-AB-EVAL.md](docs/STYLE-AB-EVAL.md) 盲评模板（实际打分待执行）。
- **表达风格阶段三先行：few-shot 认可示例**：`memory_style` 新增 `add_example` / `remove_example`（≤3 条、每条 ≤80 字、可带来源备注，存 `style-profile.json` 的 `fewShots`），渲染时按预算追加「表达示例（用户认可）」，`rebuild` 保留；`clear` 一并清空。
- **只读管理看板（P2-2 先行）**：新增 `memory_dashboard` 工具与只读 CLI `scripts/memory-dashboard.mjs`（`--data-dir <dir> [--style] [--vector] [--json]`），汇总卡片/预算、归档索引与向量、表达风格、反馈与体检；不写盘、不调用模型。当前测试：`tests/style-profile.test.mjs` 23 项、output-schema 32 项（14 个 `memory_*` 工具）、selfcheck 75 项。
- **P1-2 归档按轮聚合 + 长消息分段**：长消息按换行/句末/字符切块（`maxEntryTokens` 600、`maxChunksPerEntry` 40），块级 BM25 + 条目级覆盖；同 `session+turn` 命中合并为一条交互轮（带 `round_id` / `turn`），向量 RRF 同样按轮合并；消息级 `entries`/`byId` 保持兼容。新增 `tests/archive-rounds.test.mjs` 4 项。
- **P1-3 SQLite FTS5 归档索引后端（可选，默认关闭）**：`archiveIndex.sqlite.enabled: true` 时用 `node:sqlite` + FTS5 把块级倒排/chunk/条目 df 落到 `dataDir/archive-index.sqlite`；与内存版同一检索口径（共享 `lib/archive-search.js`），重启从 DB 载入、归档变化自动重建；`node:sqlite` 不可用时回退内存索引。真实归档只读对比 7 组线索与内存版逐字段一致。新增 `tests/archive-sqlite.test.mjs` 5 项。sqlite-vec 向量表暂未接入（向量仍用 `VectorIndex` + RRF）。
- **P2-4 隐私与安全（先行）**：`lib/privacy.js`（手机号/邮箱/证件号/银行卡/API 密钥/Bearer/私钥/口令赋值检测与脱敏）+ `memory_checkup` 的 `sensitive_data` 隐私项 + `memory_export redact:true`；`lib/audit.js` 的 append-only `audit.jsonl` 接入删除/清理/覆盖/导出等动作（只写元数据），看板汇总审计；新增 [docs/PRIVACY.md](docs/PRIVACY.md)（数据清单、默认本地 embedding、静态加密边界与跨机迁移策略）。新增 `tests/privacy-audit.test.mjs` 9 项；静态加密尚未实现。
- **P2-1 可插拔 embedding 与升级**：缓存指纹（`model`/`provider`/HTTP endpoint/`maxChars` 变化失效；`queryPrefix` 不影响入库缓存）、旧缓存兼容（python 沿用、http 重建）、维度/空向量写入前整体校验、`HttpEmbedder` 分批 + 超时 + 鉴权 + 返回校验；新增 [docs/EMBEDDING.md](docs/EMBEDDING.md)（提供方、模型选择、升级/回滚、长文截断）。测试 `tests/vector-index.test.mjs` 9 项。
- **P0-2 合成评测硬门限进 CI**：`node eval/dynamics-eval.mjs --strict` 接入 `npm test` 与 CI（仅合成 fixtures；本机真实快照只做本地诊断、不参与严格指标）；更多真实语料评测仍留本地（含隐私，不入仓）。
- **P2-3 与 dsh-world 边界**：新增 [docs/DSH-WORLD.md](docs/DSH-WORLD.md)——不读写对方存储/不做自动互通/删除不跨系统；同时启用时的重复注入、工具重叠与隐私面风险，以及只选一个主记忆等建议。
- **测试与 CI**：`npm test` 全绿（selfcheck 75、output-schema 32 项/14 个 `memory_*` 工具、style-profile 23、archive-rounds 4、archive-sqlite 5、privacy-audit 9、vector-index 9、checkup 17、card-gating 38、migration-backup 11、archive-fixes 7 等）、`eval/dynamics-eval.mjs --strict` PASSED、缓存审计与 Token 基准正常；CI 含 Node 22/24 矩阵、隐私闸与合成评测硬门限。

## 版本更新（v0.8.0，2026-12-28）

这一版新增**表达风格适配（语感记忆）**：opt-in 地从归档统计用户/助手表达特征，生成独立预算的风格段注入，让闲聊少一点「八股味」，技术任务仍保留可读的格式。

- **表达风格适配阶段一 MVP（2026-12-27）**：新增 `lib/style-profile.js`、`memory_style` 工具（show / rebuild / set / clear）与独立注入段（默认关闭，`styleProfile.enabled: true` 开启）；从归档只读统计用户/助手表达特征，生成独立 240-token 预算的风格约束段（真实库当前约 147 tokens/轮），只调表达方式、不改人格与记忆内容；`tests/style-profile.test.mjs` 18 项、output-schema 28 项（12 个 `memory_*` 工具）。设计、边界与后续阶段见 [docs/STYLE-PROFILE.md](docs/STYLE-PROFILE.md)。
- **场景规则（阶段二先行，2026-12-27）**：偏好含列表/小标题/加粗的 `avoid` 时，风格段追加「闲聊时按上面偏好少用格式；排错、写代码、步骤说明等技术/任务型内容可以正常用列表、小标题和加粗突出关键点」，由模型按当前内容自判；真实库段长 93 → 147 tokens。重启后 `memory_style show` 与本轮注入均已验证带场景规则。
- **首次开启后的只读评测（2026-12-27）**：新增 `scripts/style-eval.mjs`，按生效时刻切前后对比；开启前 6h 助手 116 条 → 开启后 23 条；其中聊天轮 9 条列表/标题/加粗/emoji 全 0、八股指数 36.1 → 4.8、语气词 0.5 → 4.7/千字（用户 3.2）；用户主观反馈「像和好朋友分享生活」。样本小、前后场景不同，A/B 盲评待做。
- **修复（2026-12-27）**：`memory_style rebuild` 仅保留 `origin=manual` 的手动偏好（未手动时跟随新统计建议、reset 后回到 `stats`）；不再因用户语气词少自动建议 `colloquial=low`（避免压平人格）；`set` 参数加条数/长度上限；布尔变化字段命名 `preferencesChanged` 避开共享 `changed` 字段。

## 版本更新（v0.7.0，2026-12-27）

这一版集中处理**召回精度、输出契约、迁移/归档安全与 DSH 0.4 兼容**，并补上可复现的 Token 开销实测。

- **卡片召回分层门控（`lib/card-gating.js`，2026-12-27）**：普通（非 strong）卡片必须有实词重合，再按 quote / 多实体 / strong / 维度命中 / 纯词面上 `selection.minCardMatchScore`（默认 `0.065`）分层接受；只共享「用户」等泛词的弱卡只留在 `candidates`（带 `accepted:false`、`gateTier`、`gateReason`、`contentOverlap`），不进入 `items` 与召回预算。`ambiguous` 只按被接受候选计算。合成校准与 38 项回归见 `tests/card-gating.test.mjs`，`dynamics-eval --strict` 不回归。
- **工具输出 Schema 契约（`tests/output-schema.test.mjs`，2026-12-27）**：对真实注册的 11 个 `memory_*` 工具逐项校验 `output.schema`（原始值、JSON 往返、`output.render` 文本）与**无损 JSON**（原始对象里不能藏 `undefined` / `NaN` 等会被 `JSON.stringify` 静默丢弃的值）；把 extract / archive / checkup 的字符串错误统一包成 `{code,message}`，让缺失的 `memoryType`、`confidence`、`importance` 省略而不是输出 `null` 或 `undefined`；`reclassify_system_context` 的候选数用 `candidateCount`，不占用共享 schema 的 `candidates` 数组字段。27 项。
- **records v1→v2 迁移前备份（`lib/store-backup.js`，2026-12-27）**：首次落盘 v2 前把原始 `records.json` 逐字节备份为同目录 `records.pre-v2.bak.json`；只做一次、不覆盖已有备份、v2 与未来版本不备份、备份失败则不写 `records.json`。恢复步骤与边界见 [docs/MEMORY-MODEL.md](docs/MEMORY-MODEL.md) §6.1–6.3；11 项测试。
- **DSH 0.4.0 兼容（2026-12-27）**：在 `0.4.0-rc.1` 上实测加载；`systemPrompt.section/context`、`ctx.tools.register`、`session/event`、`sessionQuery.listSessions/readSession`、`agentDefaultModel.currentSelection()` 与 `llm.stream` 均可用。归档 `system_context` 启发式新增消息开头的 `<system-reminder>` / `<goal_round>` 识别（保留旧文案匹配），避免新版提醒包装被当成用户发言；`looksLikeInjectedContext` 仍然不把正文中引用标签的普通发言误判为注入。
- **Token 开销基准（`scripts/token-benchmark.mjs`，2026-12-27）**：全合成数据，量化策略段 + 快照的每轮常驻成本、卡片规模增长与召回增量；CI 运行。README 新增「Token 开销实测」表格与本机只读聚合（4 张卡时合成 983 / 实测 1,202 tokens 每轮）。
- **归档召回与清理修复（2026-12-27）**：归档向量门控改为**逐条 cosine ≥ `minCosine` 才进 `items`**（不再用全库最高分放行多条低分 RRF 条目）；`VectorIndex.sync` 只删除无新增/全删为空时也会落盘；`memory_archive purge` 与 `reclassify_system_context` 之后立即重建索引并同步向量缓存。新增 `tests/archive-fixes.test.mjs` 7 项。

## 版本更新（v0.6.0，2026-12-26）

- 共享记忆中心作用域隔离核心（`lib/memory-center.js`、`lib/scopes.js`、ADR-001）：按作用域物理隔离，灵魂可带可选 `scope`，导入时校验作用域；
- 记忆体模型 v2：`schema_version = 2`、`memory_type`（semantic / episodic / procedural）、可选 `confidence` / `importance`；旧 `records.json` 自动迁移且幂等；类型策略与轻量实体索引增强召回；
- 记忆体检 `memory_checkup`：只读检查重复 `fact_key`、近重复摘要、悬空 links、缺出处、时间线/分值/类型异常、快照预算与固定事实超限；
- 成长回顾 `memory_recap`：`growthRecap.enabled` 默认关闭（opt-in），到期且非安静时段才自动注入（≤400 字，不读原文归档）；
- 注入缓存审计与前缀格式优化：版本号 / 条数 / token 用量移入尾部 `■ 快照统计`，`■ 本线索召回` 保持最后一段；合成基准内容区稳定前缀 514 字符（约 314 tokens），仅版本号变化时公共前缀 522 字符（旧格式约 90 字符）；
- `memory_recall`：未降级时省略 `degraded` 字段；只有弱候选、没有接受条目时返回 `not_found`（候选保留），有接受条目且卡片并列时返回 `ambiguous`；`memory_remember` 未提供的 `confidence` / `importance` 也不再返回 null；
- 自检 75 项通过；模块测试、`npm test`、缓存审计与 `eval/dynamics-eval.mjs --strict` 通过（自检 63 项为 v0.5.0 基线）。

## 版本更新（v0.5.0，2026-12-24）

- 自动记忆卡提炼（`extract`，默认关闭）与召回评测集扩容；
- A-MEM 式 `keywords` / 双向 `links` 关联；
- 会话摘要层（按 40 条切窗的窗口摘要路由，作为 `memory_recall` 第三条受控通道）；
- 灵魂导出 / 导入（`memory_export` / `memory_import`，含 merge / replace 语义与校验）；
- Dynamics / Generalization 评测（状态更新、经验迁移、自动提炼冲突）与 P1-1：稳定 `fact_key` 自动冲突更新、`valid_from / valid_to` 时间边、当前状态线索的时间重排；
- 自检 63 项（v0.5.0）。

> 想做演示或发布视频？标题、分镜与隐私拍摄清单见 [docs/VIDEO-SCRIPT.md](docs/VIDEO-SCRIPT.md)。

## 已知边界（诚实说明）

- **归档检索是纯词法的，同义改写召回差**：这是没有 embedding 的固有限制，不是 bug。
  实测较泛的口语描述只能命中泛词；专有名词则相当可靠。要真正解决同义问题，
  需要接向量模型或维护同义词表。
- **`minScore` / `rareDfRatio` 只是工程初值**：需要按真实对话校准，别把它们当准确率承诺。
- **归档门控阈值仍需按真实对话校准**：卡片门控已能拒绝纯泛词卡片；归档向量通道已修复为逐条过线才选入 `items`，不会因一条记录过线而带出多条低分噪声；但 `minCosine` 本身对泛词线索仍可能误放行单条不相关记录，不能把门控当成精确率承诺。
- **索引占用内存且随条目线性增长**：实测 1419 条约 28 MB 堆；到五万条量级需要靠
  `maxEntries` 上限保护，超出后检索质量会随 `degraded` 标注下降。
- **归档单位是"消息"而非"交互轮次"**：一个用户交互会产生多步助手消息，所以归档里
  助手条目远多于用户条目。`turn` / `step` 已随条目记录，将来可按轮聚合。
- **归档是 fire-and-forget**：观察者失败不会让会话提交失败（好事），但进程异常退出可能漏记一轮；
  用 `backfill` 可幂等补回。
- **删除只覆盖本插件副本**：`archive.jsonl` 里的条目可以按你的要求清掉，
  但 DSH 自己的会话日志由 harness 的保留策略管理，本插件无法删除，也不应声称已删除。
- **回填默认关闭**（`backfillOnStart: false`）：首次回填会一次性写入大量历史，建议手动执行。
- **向量通道可选，默认关闭**：`archiveIndex.vector` 开启后归档检索是 BM25 + bge-small-zh-v1.5 的 RRF 融合；
  记忆卡本身的 `S`（语义相似度）仍由词法相似度在本地替代（`fallback` 降级模式，禁止混用不同空间的分数）。
  实测见 `eval/VECTOR-RESULTS.md`；它补同义召回，但不替代 BM25。没配置或启动失败时退回纯 BM25。
- **热度权重未经真实对话校准**：上游明确说明这是工程初值，不是心理学规律。
- **会话摘要层是抽取式词法路由，不是 LLM 摘要**：按 40 条对话切窗，用窗口内词频/用户权重选 keys，
  只证明「这个窗口在聊这些词」，不证明事实；注入前还要求原文与线索覆盖率 ≥0.75，否则只给候选。
  同词歧义（「模型」「动作」这类泛词）仍可能误放行，且关键词质量受 `Intl.Segmenter` 运行环境影响。
- **灵魂导出不含原文归档**：`memory_export` 只含连续性 + 记忆卡（含历史版本），适合迁移人格与事实；
  `archive.jsonl` 是私密对话原文，需另行迁移，`memory_import` 也不会清空目标目录已有归档。
- `token_counter_mode` 为 `estimated`：中文按 1 字≈1 token、拉丁字符 ≈4 字符 1 token
  估算并留有余量，不是硬保证。
- `system_context` 标记是**启发式**（识别消息开头的 `<system-reminder>` / `<goal_round>` 包装与已知的注入标题前缀），已随条目写入归档，
  方便后续核对与改进。
- **表达风格适配是 opt-in 的启发式适配（v0.8 新增，默认关闭）**：只统计归档并生成 ≤240 tokens 的表达约束；
  不调用模型、不改人格与记忆内容、不存原文；已加入「场景规则」先行（闲聊少格式、技术/任务允许列表/小标题/加粗，由模型自判），
  尚未做显式场景判定/手动开关、反馈闭环与 few-shot 示例；首轮真实只读评测（2026-12-27 开启后 23 条助手 / 聊天轮 9 条）显示聊天轮格式八股显著下降，但样本小、前后场景不同，不能当作因果证明，A/B 盲评仍待做。详见 [docs/STYLE-PROFILE.md](docs/STYLE-PROFILE.md)。

---

开发路线图见 [docs/ROADMAP.md](docs/ROADMAP.md)（P0 → P3）；表达风格适配（语感记忆）设计草案与阶段一 MVP 见 [docs/STYLE-PROFILE.md](docs/STYLE-PROFILE.md)。
## A-MEM 式关联与灵魂可移植性（2026-12-24）

- **keywords + links**：`memory_remember` 与自动提炼都接受 `keywords`（3-6 个）；写入时按共享的 keywords / topics / 实体名自动建议并建立**双向 links**（`types` 与时间不参与，避免人人相连）。旧卡只补 `links` 字段，不改正文；`keywords` 也参与线索匹配与 `recordText`。
- **灵魂可移植性**：从自检升级为真实 `memory_export` / `memory_import` 工具（见下）。

## 会话摘要层（LiCoMemory 灵感，2026-12-24）

归档原文与记忆卡之间的中间层：`lib/session-summaries.js`

- 按 `session_id` 聚合可用对话轮次，**每 40 条连续对话切一个窗口**（超长会话也能让局部话题进入 keys，而不是被高频词淹没）；
- 每个窗口得到确定性抽取式 `summary`、3–8 个 `keys`、`entry_ids`；数字、代码关键字与下划线标识符不进 keys；
- `memory_recall` 把它作为第三条通道：归档 BM25 未放行时，用线索匹配窗口 keys。**只有摘要路由放行且至少一条原文与线索的加权覆盖率 ≥0.75 才补位**；注入的永远是原文条目（带 `session_id#seq` 出处），不是 summary/keys；
- 摘要纯派生、不落盘，按索引规模缓存；`buildSessionSummaries(entries, { maxEntriesPerWindow })` 可单独调用，`saveSessionSummaries` / `loadSessionSummaries` 提供可选持久化。

在 2026-12-24 的真实冻结快照（34 正例 + 14 反例，向量通道关闭）上：

| 指标 | 仅归档 BM25 | 加会话摘要补位 |
|---|---|---|
| 正例 accepted | 19/34 | **23/34** |
| 正例 items 命中 | 19/34 | **22/34** |
| 反例误收 | 0/14 | **0/14** |

补位放行 4 条、命中 3 条（宁缺毋滥的 0.75 覆盖率门槛）；这是本地真实快照的测量，不是公开基准成绩。

## 灵魂导出 / 导入（BMAM 灵感，2026-12-24）

`lib/transfer.js` + `memory_export` / `memory_import` 工具：

- **格式**：`{ format: 'dsh-companion-memory-soul', format_version: 1, exported_at, plugin_version, continuity, records, counts }`，`records` 含 valid 与 superseded 历史、keywords、links、facets、source_refs；不含归档；
- **replace**：清空现有 `records` 与 `continuity` 后整份恢复；库与工具都要求 `confirm: true` 与非空 `reason`，校验失败不修改内存/磁盘；
- **merge**：相同 id 保留本机版本并报告冲突；新 id 加入；本机为空的实体字段可补齐（版本号递增）；只保留指向最终存在 id 的 `links`，清理悬空链接并报告数量；重复导入幂等；
- 工具可用 `file_path` 读写整份 JSON（`memory_export` 缺少 `file_path` 时返回 `soul` 文本；`memory_import` 的 `file_path` 与 `soul` 二选一）；
- 安全边界：拒绝 `__proto__` / `constructor` / `prototype` 键、重复 id、非 JSON 值、坏格式与不支持版本；导出/导入要求 store 已加载；`replace` 后召回缓存失效。

## Dynamics / Generalization 评测（2026-12-24）

`eval/dynamics-eval.mjs`（合成 fixture + cases，可复现）补上静态召回题之外的 **状态更新 / 冲突 / 跨会话迁移** 维度：

- 归档层：4 组「旧事实 → 新事实」更新题（居住城市、工作、早餐饮品、依赖工具）+ 2 组经验迁移题（near / far）；
- 记忆卡层：手动 supersede 2 组、迁移 2 组、自动提炼遇同 `fact_key` 新值 1 组；
- P1-1 修复后（2026-12-24）：`update_hit@3 = 4/4`、**`stale_answer = 0/4`**；`update_answer_hit = 1/4`（纯中文线索仍被原归档门控挡住，属于后续门控校准）；手动 supersede 2/2 通过；**自动提炼同 `fact_key` 新值会创建新卡并自动 supersede 旧卡**（`autoSuperseded=true`，旧卡退出召回与快照并写入 `valid_to`）；
- 当前状态重排只在明确问「现在 / 目前 / 当前…」的线索上启用（180 天半衰期，floor 0.3，可由 `archiveIndex.currentStateHalfLifeDays` / `currentStateRecencyFloor` 调整）；问旧事时仍不惩罚年代；
- **`node eval/dynamics-eval.mjs --strict` 已通过**；实现细节、前后对比与剩余边界见 [`eval/DYNAMICS-RESULTS.md`](eval/DYNAMICS-RESULTS.md)。真实快照只做只读统计（仅聚合数字，未输出原文）。

## 记忆体检、成长回顾、注入缓存审计与前缀优化（2026-12-25）

- **记忆体检 `memory_checkup`**（`lib/checkup.js`）：只读检查重复 `fact_key`、近重复摘要、悬空 `links`、缺出处、`superseded`/`valid_to` 时间线不一致、类型与分值覆盖、快照预算/固定事实超限；返回问题、健康结论与最该做的建议。不会调用生命周期写回，不会修改记忆。
- **成长回顾 `memory_recap`**（`lib/growth-recap.js`）：回顾一段时间内新增、更新、更正的记忆卡与连续性变化，输出中文摘要，不读取原文归档正文；手动工具不受开关限制，`mark_seen: false` 时不更新 `last_recap_at`。
  - 自动回顾是 **opt-in**，默认关闭；启用后按 `intervalDays` 到期且不在安静时段时，在独立 context 块注入（≤400 字）；无变化时静默推进 `last_recap_at`，避免反复触发：

```yaml
growthRecap:
  enabled: false        # opt-in；开启后才会自动注入成长回顾
  intervalDays: 7
  quietStartHour: 23    # 23:00 ~ 07:00 不打扰
  quietEndHour: 7
  timezone: Asia/Shanghai
  maxTextChars: 800     # 手动工具默认；自动注入最多 400
```

- **注入缓存审计**：`node scripts/cache-audit.mjs`（`lib/injection-cache.js`，全合成数据）。审计区分「内容区稳定前缀」与「易变尾部」：尾部从 `■ 快照统计` 或 `■ 本线索召回` 标题行开始，召回段保持最后；`stablePrefixIntact` 只比较内容区（连续性 / 固定事实 / 活跃记忆的正文）。
- **前缀格式优化（已落地）**：`lib/render.js` 不再在连续性 / 固定事实 / 活跃记忆标题里放版本号、条数、token 用量，这些逐轮会变的数字统一收进紧邻召回段之前的 `■ 快照统计（v11｜连续性 …｜固定 …｜活跃 …｜召回 …｜合计 …｜estimated）`；`⚠ 固定事实超限` 警告也随统计段放到尾部。正文区标题跨轮稳定，召回段仍居末尾。
  - 合成基准（`scripts/cache-audit.mjs`，含 2 固定 + 3 活跃卡）：单样本约 392–418 tokens；内容区稳定前缀 **514 字符（约 314 tokens）**，占单样本 69.4%–74.7%；状态不变时跨轮公共前缀 **588 字符（约 344 tokens，占最短样本 85.5%）**。
  - **仅版本号变化、内容不变**：内容区稳定前缀保持一致，公共前缀 **522 字符（约 319 tokens）**，只止于统计段内的 `v1 / v2`（旧格式在约 90 字符 / 约 50 tokens 处就被连续性标题里的版本号截断）。
  - **连续性正文更新**：公共前缀在连续性内容的实际变化处开始分叉（合成样本 135 字符 / 约 89 tokens），不再被标题里的元数据提前截断。
  - 召回内容变化不影响内容区：`本线索召回` 始终最后一段；降级标记 `degraded` 仅在归档索引真实降级时输出（未降级时省略字段），不再把正常的卡片词法检索写成 `lexical_fallback`。
  - 标签语义修正：`memory_recall` 只有弱候选、未接受任何条目时返回 `not_found`（候选仍在 `candidates`）；有接受条目且卡片候选并列时才返回 `ambiguous`。
