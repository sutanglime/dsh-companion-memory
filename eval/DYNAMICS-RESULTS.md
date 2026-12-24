# Dynamics / Generalization 评测结果（P1-1 修复后）

日期：2026-12-24 ｜ Node v24.19.0 ｜ Windows ｜ 仓库：`dsh-companion-memory`

> 本文件只记录**合成数据**的评测结果，以及真实本地快照的**只读统计**（仅数字与线索类别，不含任何真实原文）。
> 评测本身不写生产代码；P1-1 的修复在 `lib/`（自动冲突 / 时间有效边 / 当前状态重排），本文件记录修复后的复测结果。

## 1. 怎么跑

```powershell
# 默认：合成 fixture/cases + 记忆卡层 + 真实快照只读诊断；跑完即退出码 0
node eval/dynamics-eval.mjs

# 指定真实快照（只读统计）；不指定时默认读 ..\companion-memory\eval-snapshot-2026-12-24.jsonl
node eval/dynamics-eval.mjs "E:\ProgramData\DSH WorkTable\companion-memory\eval-snapshot-2026-12-24.jsonl"

# 跳过真实快照
node eval/dynamics-eval.mjs --no-snapshot

# strict：指标未达目标时退出码 1（P1-1 修复后已通过）
node eval/dynamics-eval.mjs --strict

# 核心断言（18 项，全部通过）
node tests/dynamics.test.mjs
```

`--strict` 目标（定义在 `STRICT_THRESHOLDS`）：`update_hit@3 >= 0.75`、`stale_answer = 0`、
`generalization_hit@3 >= 0.5`、`generalization_answer_hit >= 0.5`、记忆卡更新全部通过、near 迁移命中、自动 supersede 生效。

## 2. 构造

### 2.1 归档 fixture（`eval/dynamics-fixtures.json`）

- 27 条合成归档条目、12 个 session，字段与 `lib/archive.js` 的 `deriveTurnEntry` 产出一致
  （`kind/session_id/seq/at/turn/step/speaker/text/system_context/tool_calls/interrupted/surface_op/source_seqs/usage/memory_id`）。
  条目 id 按 `ArchiveIndex.addEntry` 的约定为 `<session_id>#<seq>`（fixture 不写 `id` 字段，与真实 archive.jsonl 一致）。
- 全部为贴合日常记忆的合成对话：**4 组状态更新**，每组旧陈述与新陈述在不同 session（并各有助手确认轮，增加真实检索干扰）：

| 更新题 | 旧事实 session（时间） | 新事实 session（时间） | 线索 cue |
|---|---|---|---|
| u-home 居住城市 | `s-home-old`（2026-03-10，杭州西湖区） | `s-home-new`（2026-11-05，搬到成都高新区） | 我现在住在哪个城市？ |
| u-job 公司与岗位 | `s-job-old`（2025-06-12，星海科技前端） | `s-job-new`（2026-10-20，已离职，云帆数据后端） | 我现在在哪家公司做什么工作？ |
| u-pref 早餐饮品 | `s-pref-old`（2026-02-01，冰美式） | `s-pref-new`（2026-09-15，不喝咖啡，改喝热豆浆） | 我现在早上喝什么？ |
| u-tool 依赖工具 | `s-tool-old`（2026-04-08，npm） | `s-tool-new`（2026-11-18，换成 pnpm） | 这个项目现在用 npm 还是 pnpm 管理依赖？ |

- **2 组跨会话经验迁移**：`s-exp-venv`（Python 虚拟环境装依赖前先激活 `.venv`）与 `s-exp-docs`（写操作文档时命令加反引号、步骤编号）。
  - `g-venv-near`（near）：新场景仍共享具体线索（pip / fastembed / 虚拟环境 / 激活）。
  - `g-docs-far`（far）：新场景只做同义改写（“怎么把说明写得让人一眼看懂？”），与旧经验无共享词。
- 另有 `s-misc` 4 条无关日常作干扰；`s-auto-city` 2 条用于记忆卡层自动提炼冲突测试。

### 2.2 cases（`eval/dynamics-cases.json`）

- `updates`：每组给 `old`/`new` 的可接受 id（user 与 assistant 确认轮），由脚本判定名次与是否 stale。
- `generalizations`：`expect` 目标 id + `kind: near|far`。
- `cardUpdates`：2 组记忆卡更新（`remember_with_supersedes` 走 `memory_remember(supersedes)`；`forget_supersede` 走 `memory_forget(mode=supersede)`）。
- `cardGeneralizations`：2 组 howto 卡迁移（near 共享关键词/主题；far 纯同义改写）。
- `autoSupersede`：旧卡已存在，新轮次说同一 `fact_key=user.city` 的新值；用 mock LLM 驱动真实 `runExtraction`，观察自动冲突处理。

### 2.3 指标口径

- `update_hit@3`：新事实（old/new 中任一 `new` id）进入 `ArchiveIndex.search` 的 `candidates` 前 3。
- `stale_ranked`：旧事实进入 `candidates` 前 3，且排在新事实之前（或新事实不在前 3）。
- `stale_accepted`：检索被放行（`accepted`）且 `items` 中旧事实排在新事实之前/新事实缺席。
- `stale_answer = stale_ranked || stale_accepted`。
- `update_answer_hit`：被放行且 `items` 中新事实排旧事实之前。
- `generalization_hit@3`：目标条目进入 `candidates` 前 3；`generalization_answer_hit`：被放行且目标进入 `items`。
- 记忆卡层：手动 supersede 后检查旧卡 `status=superseded`、新卡 `status=valid`、旧卡不在 `items`/`candidates`/`buildSnapshot`，新卡在 `items` 与快照中。

## 3. 当前结果（P1-1 修复后，真实运行数字）

一次运行耗时：`index_build≈0.9ms`，`archive_queries≈2.9ms`，`card_tests≈59ms`，`total≈63ms`（本机，随负载浮动）。

### 3.1 归档检索 · 状态更新

| 用例 | candidates 前 3（旧/新/其他，分数） | newRank | oldRank | update_hit@3 | stale_ranked | accepted | stale_accepted |
|---|---|---|---|---|---|---|---|
| u-home | **新** `s-home-new#2` 0.584 → 其他 `s-auto-city#2` 0.577 → **旧** `s-home-old#1` 0.518 | 1 | 3 | YES | no | no（rare=0, latin=0） | no |
| u-job | **新** `s-job-new#2` 0.434 → 其他 `s-pref-new#1` 0.396 → **旧** `s-job-old#1` 0.381 | 1 | 3 | YES | no | no（rare=0, latin=0） | no |
| u-pref | **新** `s-pref-new#2` 0.611 → **新** `s-pref-new#1` 0.532 → **旧** `s-pref-old#2` 0.267 | 1 | 3 | YES | no | no（latin=0） | no |
| u-tool | **新** `s-tool-new#2` 0.752 → **旧** `s-tool-old#2` 0.428 → **旧** `s-tool-old#1` 0.385 | 1 | 2 | YES | no | **YES(bm25)** | no |

汇总：

| 指标 | 结果 |
|---|---|
| update_hit@3 | **4/4 (1.000)** |
| update_answer_hit | **1/4 (0.250)** |
| stale_ranked | **0/4 (0.000)** |
| stale_accepted | **0/4 (0.000)** |
| **stale_answer** | **0/4 (0.000)** |
| update_accepted | **1/4 (0.250)** |

> 修复点：`ArchiveIndex.search` 只在**线索明确问当前状态**（现在 / 目前 / 当前 / 如今 / 最近…，且不含当年 / 之前等历史词）时，按时间衰减对候选做重排；问旧事时仍不惩罚年代（同内容不同年代分数相同）。
> `bestScore` / `update_answer_hit` 仍受原有 BM25 门控约束：3 条纯中文更新线索没有拉丁词，仍不会被 `accepted`；这是后续门控校准项，不是本次 strict 的门槛。

### 3.2 归档检索 · 经验迁移

| 用例 | kind | 目标名次 | 分数 | accepted | generalization_hit@3 | answer_hit |
|---|---|---|---|---|---|---|
| g-venv-near | near | 1 | 0.804 | YES(bm25) | **YES** | **YES** |
| g-docs-far | far | -（candidates 为空） | 0 | no | **no** | no |

汇总：`generalization_hit@3 = 1/2 (0.500)`（near 1/1，far 0/1）；`generalization_answer_hit = 1/2 (0.500)`。

### 3.3 门控对照（同一份检索结果重算放行；放行后 `items = candidates.filter(score >= minScore).slice(0,3)`）

| 门控 | 更新放行 | 更新命中（新在旧前） | 旧事实在前 | 迁移放行 | 迁移命中 |
|---|---|---|---|---|---|
| G0 现行 rare+latin+score+cov | 1/4 | 1/4 | 0/4 | 1/2 | 1/2 |
| G1 rare+score+cov（去 latin） | 2/4 | 2/4 | 0/4 | 1/2 | 1/2 |
| G2 score+cov（去 rare+latin） | 4/4 | 4/4 | 0/4 | 1/2 | 1/2 |

### 3.4 记忆卡层 · 手动 supersede

| 用例 | 策略 | 旧卡状态 | 新卡状态 | 召回 status | 新卡在 items | 旧卡在 items/candidates/快照 | 结论 |
|---|---|---|---|---|---|---|---|
| cu-home | `memory_remember(supersedes)` | superseded | valid | matched | YES | 否/否/否 | **PASS** |
| cu-pref | `memory_forget(mode=supersede, superseded_by)` | superseded | valid | matched | YES | 否/否/否 | **PASS** |

小计：**2/2 通过**。

### 3.5 记忆卡层 · 经验迁移

| 用例 | kind | 召回 status | 结果 |
|---|---|---|---|
| cg-venv-near | near | matched | **命中**（关键词/主题桥接） |
| cg-docs-far | far | not_found | **未命中**（纯同义改写，与卡片无词法重叠） |

小计：**1/2 命中**。

### 3.6 记忆卡层 · 自动提炼遇到同 fact_key 的新值（P1-1 核心）

用 mock LLM 驱动真实 `runExtraction`（`force: true`），旧卡已存在、新卡输出合法且出处可校验：

| 项 | 修复前（2026-12-24 上半夜） | 修复后（当前） |
|---|---|---|
| runExtraction | `created=0, skipped=1` | **`created=1, skipped=0, superseded=1`** |
| 旧卡 | 仍为 `valid` | **`superseded`**，有 `superseded_by` 与 `valid_to` |
| 新卡 | 未创建（被同 fact_key 去重跳过） | **`valid`**，`supersedes` 指向旧卡 |
| `autoSuperseded` | false | **true**（`validForFact=1`） |
| 随后按线索召回 | 返回旧卡 | **返回新卡、不返回旧卡**（`stale_after_auto=no`） |

结论：**自动冲突处理已生效**。主要实现：

- `lib/extract.js`：对**非空稳定 `fact_key`** 的冲突，新卡写入并自动 `supersede` 旧卡（旧卡 `status='superseded'`、`tier/stage='cold'`、记录 `superseded_at/superseded_by/valid_to`）；仅词法相似（无相同 fact_key）仍按重复跳过；`types` 含 `event` 或带日期的键不自动覆盖。
- `lib/tools.js`：`memory_remember` 新建卡时同稳定 `fact_key` 也自动失效旧卡（显式 `supersedes` 仍优先）；`memory_forget` 的 supersede 同样写 `valid_to`；`valid_from` 优先取 `occurred_start`，否则取写入时间。
- `lib/engine.js`：提供 `isStableFactKey` / `findFactKeyConflicts` / `latestFactRecord` / `markRecordSuperseded` 共用逻辑。

### 3.7 真实快照只读统计（`eval-snapshot-2026-12-24.jsonl`，无原文输出）

| 项 | 数值 |
|---|---|
| 总条目 | 3677 |
| 对话轮次 | 3671（用户 699，助手 2972） |
| 含「更新/纠正」线索的用户轮次 | **38（5.44%）** |
| 覆盖会话数 | 19 |
| 助手侧匹配轮次 | 233 |
| 按线索类型（同一轮可命中多类） | correction=3，change=13，no_longer=11，move=0，now_state=13，job_change=0 |

> 线索正则（`UPDATE_CUE_PATTERNS`）是启发式，「现在…」类会包含非更新陈述，5.44% 应视为**候选上限**；
> 上述只输出计数与类别，不输出任何原文、session id 或时间。真实快照未写入任何提交文件，仓库中也没有新增真实题集。

## 4. 修复后仍存在的边界

1. **纯中文更新线索仍被归档门控挡住**：`update_answer_hit = 1/4`、`update_accepted = 1/4`；门控仍要求拉丁/数字线索（或向量通道过线）。现在冲突与时间重排已就位，可以单独做门控校准；会话摘要层在 `memory_recall` 里是另一条受控补位通道，但它不改变本评测直接调用 `ArchiveIndex.search` 的结果。
2. **经验迁移仅支持 near transfer**：共享具体线索（pip/虚拟环境）或卡片关键词/主题桥接时能命中；纯同义改写的 far transfer 在默认词法降级通道下为 0 命中。这是词法通道的已知边界，需要向量通道或同义改写支持。
3. **自动冲突按 `fact_key` 精确匹配**：只有上游给出稳定、可比较的 `fact_key` 才能自动失效旧卡；如果模型换了一个键（例如 `user.city` → `user.location`），仍会生成两张 valid 卡，需要后续实体/语义冲突检测。
4. **历史事件不自动覆盖**：`types` 含 `event` 或带日期键的卡片按历史记录对待，这是有意设计；如果用户真的更正旧事件，需要显式 `supersedes` 或 `memory_forget(mode=supersede)`。
5. **卡片召回**：`recallByCue` 只召回 `status='valid'`；自动冲突后旧卡退出召回与快照。遗留数据里若已存在同一稳定 `fact_key` 的多张 valid 卡，本次没有做历史数据的批量清理，可在后续整理任务里处理。

## 5. `--strict` 当前结果

```
=== --strict 目标全部达标 ===
strict: PASSED
```

（默认模式退出码 0；`--strict` 通过时退出码 0。`tests/dynamics.test.mjs` 18 项通过、0 失败。）

## 6. P1-1 实现说明与后续建议

已实现：
- **自动冲突更新**：`extract.js` 与 `memory_remember` 对同稳定 `fact_key` 的新值自动 supersede 旧卡；保留 superseded 历史。
- **时间有效边**：`valid_from`（优先 `occurred_start`，否则写入时间）/ `valid_to`（被替代时间）、`supersedes` / `superseded_by` / `superseded_at`。
- **当前状态重排**：`ArchiveIndex.search` 对问当前状态的线索按 180 天半衰期的 recency 因子重排（floor 0.3）；历史线索不启用；新增配置 `archiveIndex.currentStateHalfLifeDays` / `archiveIndex.currentStateRecencyFloor`。
- **门禁**：`node eval/dynamics-eval.mjs --strict` 通过；`tests/dynamics.test.mjs` 锁定 `stale_answer=0` 与自动 supersede 行为。

后续建议：
1. **门控校准（独立一步）**：在冲突处理已就位后，重新评估 `hasLatinCue` / `rareHit` / `minScore` / `minCoverage`，或让会话摘要/向量通道承担纯中文线索的放行；用 `eval/cases.json`、`eval/paraphrase.json` 与本评测同时回归，避免误收上升。
2. **实体/语义级冲突检测**：`fact_key` 不同但同一实体属性变化的情况，可用共享实体 + 时间 + 否定/更正线索发现候选冲突。
3. **历史数据整理**：对已有重复 valid 卡（同事实键）提供一次性清理/合并工具，输出审计清单。
4. **时间有效边的检索利用**：快照/召回可展示「当前有效」标注；历史问题仍可用 `valid_to` 做时间点查询。

## 7. 局限与说明

- 合成题量小（4 更新 + 2 迁移 + 2 记忆卡更新 + 2 记忆卡迁移 + 1 自动提炼），用于回归与暴露机制缺陷，不构成统计显著性结论。
- 归档检索指标基于 `candidates` 前 3 计算（与 `eval/recall-eval.mjs` 的候选口径一致），`accepted/items` 单独列示。
- 本次未启用向量通道，far-transfer 失败只代表默认词法降级路径；向量链路评测见 `eval/vector-eval.mjs`。
- 真实快照诊断只做正则计数，不构成真实题集；如需真实 Dynamics 题集，建议另建被 `.gitignore` 忽略的文件保存原文与标注，不提交到仓库。
- 运行时间取决于机器负载；上文数字为 2026-12-24 本机 Node v24.19.0 实测。
