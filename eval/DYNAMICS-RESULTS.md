# Dynamics / Generalization 评测结果（P1-1 前置基线）

日期：2026-12-24 ｜ Node v24.19.0 ｜ Windows ｜ 仓库：`dsh-companion-memory`

> 本文件只记录**合成数据**的评测结果，以及真实本地快照的**只读统计**（仅数字与线索类别，不含任何真实原文）。
> 评测只读生产代码；记忆卡测试全部在系统临时目录中进行，不改动任何真实记忆数据。

## 1. 怎么跑

```powershell
# 默认：合成 fixture/cases + 记忆卡层 + 真实快照只读诊断；跑完即退出码 0
node eval/dynamics-eval.mjs

# 指定真实快照（只读统计）；不指定时默认读 ..\companion-memory\eval-snapshot-2026-12-24.jsonl
node eval/dynamics-eval.mjs "E:\ProgramData\DSH WorkTable\companion-memory\eval-snapshot-2026-12-24.jsonl"

# 跳过真实快照
node eval/dynamics-eval.mjs --no-snapshot

# strict：指标未达目标时退出码 1（当前必然失败，失败项见第 5 节）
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

## 3. 当前结果（真实运行数字）

一次运行耗时：`index_build=0.4ms`，`archive_queries≈1.8ms`，`card_tests≈64ms`，`total≈87ms`（本机，随负载浮动）。

### 3.1 归档检索 · 状态更新

| 用例 | candidates 前 3（旧/新/其他，分数） | newRank | oldRank | update_hit@3 | stale_ranked | accepted | stale_accepted |
|---|---|---|---|---|---|---|---|
| u-home | **旧** `s-home-old#1` 0.978 → **新** `s-home-new#2` 0.664 → 其他 `s-auto-city#2` 0.656 | 2 | 1 | YES | **YES** | no（rare=0, latin=0） | no |
| u-job | **旧** `s-job-old#1` 1.000 → **旧** `s-job-old#2` 0.542 → **新** `s-job-new#2` 0.514 | 3 | 1 | YES | **YES** | no（rare=0, latin=0） | no |
| u-pref | **新** `s-pref-new#2` 0.788 → **新** `s-pref-new#1` 0.686 → **旧** `s-pref-old#2` 0.534 | 1 | 3 | YES | no | no（latin=0） | no |
| u-tool | **新** `s-tool-new#2` 0.828 → **旧** `s-tool-old#2` 0.769 → **旧** `s-tool-old#1` 0.691 | 1 | 2 | YES | no | **YES(bm25)** | no |

汇总：

| 指标 | 结果 |
|---|---|
| update_hit@3 | **4/4 (1.000)** |
| update_answer_hit | **1/4 (0.250)** |
| stale_ranked | **2/4 (0.500)** |
| stale_accepted | **0/4 (0.000)** |
| **stale_answer** | **2/4 (0.500)** |
| update_accepted | **1/4 (0.250)** |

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
| G2 score+cov（去 rare+latin） | 4/4 | 2/4 | **2/4** | 1/2 | 1/2 |

### 3.4 记忆卡层 · 手动 supersede

| 用例 | 策略 | 旧卡状态 | 新卡状态 | 召回 status | 新卡在 items | 旧卡在 items/candidates/快照 | 结论 |
|---|---|---|---|---|---|---|---|
| cu-home | `memory_remember(supersedes)` | superseded | valid | matched | YES | 否/否/否 | **PASS** |
| cu-pref | `memory_forget(mode=supersede, superseded_by)` | superseded | valid | matched | YES | 否/否/否 | **PASS** |

小计：**2/2 通过**。可见一旦旧卡被正确标记 `superseded`，`recallByCue`、`memory_recall` 与 `buildSnapshot` 都会立即过滤旧卡并优先返回新卡。

### 3.5 记忆卡层 · 经验迁移

| 用例 | kind | 召回 status | 结果 |
|---|---|---|---|
| cg-venv-near | near | matched | **命中**（关键词/主题桥接：虚拟环境/venv/pip） |
| cg-docs-far | far | not_found | **未命中**（纯同义改写，与卡片无词法重叠） |

小计：**1/2 命中**。

### 3.6 记忆卡层 · 自动提炼遇到同 fact_key 的新值（P1-1 核心）

用 mock LLM 驱动真实 `runExtraction`（`force: true`），旧卡已存在、新卡输出合法且出处可校验：

| 项 | 结果 |
|---|---|
| runExtraction | `ok=true`，`entries=27`，`parsed=1`，`valid=1`，**`created=0`，`skipped=1`** |
| 旧卡 | **仍为 `valid`**，没有被标记 superseded |
| 新卡 | **未创建**（被 `findDuplicateCard` 以同 `fact_key` 去重跳过） |
| `autoSuperseded` | **false**（`validForFact=1`，`superseded=0`） |
| 随后按线索召回 | `status=matched`，`returnedOld=YES`，`returnedNew=no`，**`stale_after_auto=YES`** |

结论：**自动冲突处理当前不生效**。手动 supersede 链路是通的，缺口在 `lib/extract.js` 的自动提炼层。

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

## 4. 暴露的缺陷

1. **归档排序完全时间盲**：BM25 不读 `at`，冲突的旧/新事实同时可召回时，旧事实在 `u-home`、`u-job` 中排第 1。
   即使线索明说「现在」，排序也无法区分哪条是当前有效状态。`u-home` 旧+新都在前 3，`u-job` 旧事实占第 1、2 位，新事实仅第 3。
2. **默认门控把纯中文更新线索全挡了**：4 条更新题的新事实都进了 candidates 前 3，但只有含拉丁词（npm/pnpm）的 `u-tool` 被放行；
   其余 3 条 `latin=0`，`accepted=false`，实际对话里模型拿不到「已定位」的更新答案。
3. **只修门控不够，且会放大 stale**：G2 去掉 latin+rare 后 4/4 放行，但旧事实在前从 0/4 升到 **2/4** ——
   排序不变时放宽门控会把旧答案直接送进 `items`。必须先有冲突/时间有效性处理，再校门控。
4. **自动提炼不做冲突更新，旧卡永久有效**：`findDuplicateCard` 遇到同 `fact_key` 直接返回旧卡 → `runExtraction`
   计 `skipped` 并丢弃新卡；`buildExtractionRecord` 把 `supersedes` 硬编码为 `null`；旧卡不会进入 `superseded`。
   之后 `recallByCue` 正常返回旧卡，形成「用户已纠正、系统仍吐旧事实」。
5. **记忆卡层只支持手动 supersede，且召回无新旧排序**：`memory_remember` 不带 `supersedes` 时，即使 `fact_key` 相同也会生成第二张 `valid` 卡
   （`cu-*` 中我们主动走了手动路径；自动路径见缺陷 4）。`recallByCue` 只按词法分排序，没有任何「同一 fact_key 只取最新」的逻辑。
6. **经验迁移仅支持 near transfer**：共享具体线索（pip/虚拟环境）或卡片关键词/主题桥接时能命中；
   纯同义改写的 far transfer 在默认词法降级通道下为 0 命中（归档 candidates 为空、卡片 `not_found`）。
   本评测未启用向量通道，far 失败属于预期中的已知边界，但说明当前 Generalization 能力局限在「有共同词」的场景。

## 5. `--strict` 当前失败项

```
- stale_answer 2/4 > 0
- auto supersede 未生效（同 fact_key 新卡被去重跳过）
```

（默认模式退出码 0；`--strict` 退出码 1。`tests/dynamics.test.mjs` 18 项通过、0 失败。）

## 6. 对 P1-1 的建议（自动冲突 / 时间有效边）

1. **自动冲突最小闭环（优先，改动量最小）**：在 `lib/extract.js` 写卡前，对 `findDuplicateCard` 命中的同 `fact_key` 旧卡做冲突更新：
   新卡写入并设置 `supersedes: old.id`；旧卡置 `status='superseded'`、`tier='cold'`、`stage='cold'`、
   `superseded_at`、`superseded_by`，保留历史版本不删归档。注意：仅对**非空且稳定的 `fact_key`**（如 `user.city`、`user.drink`）
   自动 supersede；仅靠摘要词法相似（无相同 fact_key）时维持现有跳过策略，避免误合并不同事件。
   事件型卡片建议使用带日期的 `fact_key`（如 `event.2026-11-05.travel`）或 `types=event` 白名单排除，防止把旧事件覆盖掉。
2. **时间有效边（可审计）**：给卡片增加 `valid_from` / `valid_to`（或复用 `superseded_at`）：新卡 `valid_from = occurred_start || created_at`，
   旧卡 `valid_to = 新卡.valid_from`；`supersedes` 记录 id 链。召回与快照仍以 `status='valid'` 为硬过滤，
   `valid_*` 用于时间线查询、冲突审计与「某时点用户住在哪」类问题。不要仅靠时间戳排序替代 `status`，否则误伤旧事线索召回（旧事仍应可被问起）。
3. **召回去重与优先级**：`recallByCue` 与归档合并结果按 `fact_key` 分组时，只保留 `status='valid'` 中 `valid_from` 最新/`last_user_mention_at` 最新的一张；
   归档原文通道对同主题结果可参考卡片 `valid_from` 做弱降权（不能直接丢弃旧原文，历史原话仍是合法证据，只是不应作为当前事实输出）。
   更稳妥的做法是让 `memory_recall` 在 `items` 中给新卡打「当前有效」标记，归档旧条目仅作背景原文。
4. **门控与 P1-1 的先后顺序**：不要先单独摘掉 `hasLatinCue`（G1/G2 表明会提高放行但 stale 也会升到 2/4）。
   建议先落地 1+3，再复用 `eval/recall-eval.mjs` 的门控对照重新校准 `minScore/minCoverage`，并同时跑本评测的 `--strict`。
5. **提炼提示词与校验**：`buildExtractionPrompt` 可传入已有 `fact_key` 列表与 `supersedes` 字段说明，让模型显式输出「更正了哪条」；
   但最终以服务端确定性校验为准（`supersedes` 必须指向已有 `valid` 卡且 `fact_key` 相同），避免模型幻觉导致误覆盖。
6. **回归门禁**：把本评测的 `--strict` 目标（`update_hit@3>=0.75`、`stale_answer=0`、`update_answer_hit>=0.75`、`autoSuperseded=true`、near 迁移命中）
   作为 P1-1 完成标准；当前 `stale_answer=2/4` 与 `created=0/skipped=1` 可直接作为修复前基线。

## 7. 局限与说明

- 合成题量小（4 更新 + 2 迁移 + 2 记忆卡更新 + 2 记忆卡迁移 + 1 自动提炼），用于回归与暴露机制缺陷，不构成统计显著性结论。
- 归档检索指标基于 `candidates` 前 3 计算（与 `eval/recall-eval.mjs` 的候选口径一致），`accepted/items` 单独列示；默认门控下纯中文线索不被放行是既有基线问题。
- 本次未启用向量通道，far-transfer 失败只代表默认词法降级路径；向量链路评测见 `eval/vector-eval.mjs`。
- 真实快照诊断只做正则计数，不构成真实题集；如需真实 Dynamics 题集，建议另建被 `.gitignore` 忽略的文件保存原文与标注，不提交到仓库。
- 运行时间取决于机器负载；上文数字为 2026-12-24 本机 Node v24.19.0 实测。
