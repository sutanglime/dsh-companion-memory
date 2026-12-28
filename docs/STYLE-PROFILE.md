# 表达风格适配（语感记忆）设计草案

> 状态：**阶段一 MVP 已实现（2026-12-27，v0.8.0 发布 2026-12-28）**：配置 + 独立注入段 + `style-profile.json` + `memory_style` 工具 + 测试均已落地；**阶段二先行：场景规则已于 2026-12-27 加入（闲聊少格式 / 技术任务允许格式，已重启验证注入生效）**；反馈闭环、few-shot 待做。
> 配置（`cordis.patch.yml`）：`styleProfile.enabled`（默认 `false`，唯一开关）、`styleProfile.minSamples`（默认 `50`）、`styleProfile.maxTokens`（默认 `240`，独立预算）、`styleProfile.rebuildEveryTurns`（默认 `50`，自动重算阈值）、`styleProfile.refreshIntervalHours`（默认 `24`，画像过期重算）。
> 实现：[`lib/style-profile.js`](../lib/style-profile.js)（统计/偏好/渲染/存储/service，原型脚本与工具共用同一份实现）、[`lib/tools.js`](../lib/tools.js)（`memory_style`）、[`index.js`](../index.js)（注入与启停）。
> 原型脚本：[`scripts/style-profile-proto.mjs`](../scripts/style-profile-proto.mjs)
> - 合成自检：`node scripts/style-profile-proto.mjs --self-test`
> - 真实归档只读统计：`node scripts/style-profile-proto.mjs --data-dir <dataDir>`（读 `<dataDir>/archive.jsonl`，不写任何文件）
> 相关：[ROADMAP P2-2 反馈闭环](ROADMAP.md#p2-2-召回反馈闭环--管理界面)、[MEMORY-MODEL.md](MEMORY-MODEL.md)

## 1. 问题与定位

「AI 八股味」是真实痛点，而且可以拆成可观察、可统计的维度：套话词（首先 / 其次 / 总的来说 / 希望有帮助）、
列表与标题过多、加粗和破折号泛滥、回复过长、客服腔、语气词与 emoji 密度不合适、称呼不自然。

**定位：表达风格适配层（style profile），不是模型微调，也不是模仿用户口癖。**

- 记忆负责「内容」：事实、偏好、经历、时间线；风格负责「表达方式」：长度、格式、口语度、语气、称呼之外的节奏。
- 学习目标是「用户喜欢的表达方式」，不是复制用户的文风。用户的短消息不等于他喜欢 AI 短答，
  用户爱用列表也不等于他喜欢 AI 列点——统计只是证据之一，最终需要反馈闭环与手动旋钮校准。
- 风格画像不进 `records.json` 的记忆卡、不参与线索召回、不占用 `memory_snapshot` 预算。

## 2. 设计原则

1. **只调表达层，不改人格层**：人格底色与称呼由 `memory_continuity` 与现有策略段管理；风格段不能覆盖它们。
2. **学偏好，不学口癖**：不做用户口头禅复读；不把用户原文风格直接等同于期望输出。
3. **本地、可解释、可撤销、opt-in**：默认关闭；所有统计与输出都在本机；用户能查看、修改、清空。
4. **不新增模型调用**：阶段一完全用确定性统计（不调 LLM）；后续 LLM 提炼只作为可选项。
5. **预算独立、封顶**：新增独立 token 预算（默认 240），不借固定 / 活跃 / 召回 / 快照预算。

## 3. 数据来源与信号分层

| 层级 | 信号 | 阶段 | 说明 |
|---|---|---|---|
| A. 语料统计 | 句长、列表/标题/加粗/代码、emoji、语气词、套话词、标点、中英混用、提问率 | 阶段一（已实现） | 从归档 `kind=turn` 的 user / assistant 原文统计；只存聚合数字 |
| B. 手动旋钮 | 回复长度、列表、标题、加粗、emoji、口语程度、禁用套话 | 阶段一（已实现） | 用户直接设置，优先级高于统计推断 |
| C. 显式反馈 | 「太官方了」「说人话」「别列点了」/「对，就这样」 | 阶段二 | 复用/扩展 `memory_feedback`（路线图 P2-2）；带时间衰减 |
| D. 隐式信号 | 用户改写、重述、「不对，我的意思是」、复制后重发 | 阶段二 | 只在本地、权重低于显式反馈；需防误判 |
| E. 认可示例 | 用户明确认可的助手回复片段，2–3 条 few-shot | 阶段三 | 每段 ≤80 字；用户可见、可删；来源记录 `session_id#seq` |

**优先级**：显式反馈（C）> 手动旋钮（B）> 统计推断（A）；隐式信号（D）权重最低；few-shot（E）是表达示例的锚点。

## 4. 特征口径与过滤（已实现）

实现位置：`lib/style-profile.js`（`analyze` / `collectFromEntries` / `collectFromArchiveText` / `suggestPreferences`）；`scripts/style-profile-proto.mjs` 与 `memory_style` 工具复用同一份实现。

- 只统计 `kind=turn` 的对话轮次，不统计 `memory_card` / `continuity_state`。
- 用户侧排除：`system_context=true`、空文本、`>2000` 字符（粘贴/日志）、含代码块（```` ``` ````）。
- 助手侧排除：`interrupted=true`、空文本（纯工具调用进度）、`>6000` 字符。
- 指标（见 `analyze()` 输出）：
  - 规模：`count`、`avgChars`、`medianChars`、`p90Chars`、`avgSentences`、`sentenceAvgChars`、`avgParagraphs`；
  - 格式：`listLineRate`（列表行 / 总行）、`msgRates.hasListLine` / `hasHeading` / `hasCode` / `hasBold` / `hasEmoji` / `hasQuestion` / `latinMixed`；
  - 密度（每千字）：`per1000.exclamation/question/tilde/ellipsis/dash/comma/fullStop/emoji/modal/cliche`；
  - `latinWordsPerMsg`。
- **八股指数（0–100，启发式）**：`min(50, 套话/千字 × 5) + min(25, 列表行占比 × 0.5) + min(25, 标题% × 0.12 + 加粗% × 0.12 + max(0, 破折号/千字 − 0.5) × 4)`。
  只用于对比演示，不是「人感」的严格度量。
- 已知局限：
  - 词表是启发式，可能漏掉新套话或误伤普通叙述（「最后」「其次」在步骤说明里合理）；
  - 未按场景分层——任务/技术回答里列表与标题往往是必要的，不应被当成八股；
  - 未考虑时间衰减与样本均衡（不同会话长度、不同模型版本混在一起）。
  → 阶段二按「聊天 vs 任务」分层，并让用户反馈校准。

## 5. 原型试跑结果（2026-12-27，本机真实归档只读）

数据：`archive.jsonl` 5422 行；过滤后**用户 464 条**（排除系统注入 443、超长 38）、**助手 1844 条**
（排除空/纯工具调用 2621、中断 1）。过滤规则见 §4。

| 指标 | 用户 | 助手 |
| --- | ---: | ---: |
| 平均字数 | 166.5 | 330.7 |
| 中位字数 | 53 | 72 |
| P90 字数 | 376 | 1324 |
| 平均句数/条 | 2.6 | 8.0 |
| 列表行占比 % | 4.7 | 19.6 |
| 每千字套话 | 0.2 | 0.2 |
| 每千字语气词 | 0.6 | 0.1 |
| 每千字破折号 | 1.9 | 5.1 |
| 含列表消息 % | 2.8 | 15.3 |
| 含标题消息 % | 0 | 13.7 |
| 含加粗消息 % | 1.5 | 40.3 |
| 含 emoji 消息 % | 0.9 | 14.2 |
| 中英混用消息 % | 66.8 | 74.0 |
| 八股指数（启发式） | 9.1 | 35.7 |

**读数（重要）**：

1. **套话词密度双方都很低（0.2 / 千字）**：说明现有策略段 + 人格已经把「首先 / 其次 / 总的来说」这类显性八股压下去了；
   再堆一张长长的「禁用词黑名单」收益很小。
2. **主要差距在格式层**：含加粗消息 40.3% vs 1.5%、含标题 13.7% vs 0%、列表行占比 19.6% vs 4.7%；
   这些把八股指数从 9.1 拉到 35.7。破折号、emoji 消息率也是助手明显更高。
3. **长尾差距大**：助手 P90 1324 字 vs 用户 376 字（中位只差 1.36×、平均 1.99×）——技术型会话里长回答不少，
   长度策略应按场景（聊天短答 / 任务按需展开）分层，不能一刀切。
4. **用户语气词密度其实很低（0.6 / 千字）**：说明「更像用户」不是多塞「啊 / 呢 / 吧」，而是先少一点排版腔、少一点 emoji 和长段落。
5. 阶段一实测（2026-12-27 只读）：建议偏好为 lists / headings / bold = avoid、emoji = low，colloquial 保持默认 medium（用户语料里语气词少只是事实，不等于想把助手说成机器人味，因此不自动建议 low）；渲染出的风格段（含 2026-12-27 追加的「场景规则」）为 **147 tokens**（≤240 独立预算，见 §7 示例），聚焦「闲聊少列表 / 少小标题 / 少加粗 / 少 emoji；技术/任务场景可正常用格式」。（未加场景规则前 93 tokens；首版曾因自动建议 colloquial=low 为 110 tokens，均已同日更新。）

**合成样例对照**：用户 0 分 vs 八股助手 68.8 分（自检通过），说明指标能分辨明显八股样本；真实数据表明当前输出的问题已从「套话」转向「格式与长度」。

> 说明：真实库数字会随对话自然增长；上面的值只代表 2026-12-27 20:2x 的只读快照，不含任何原文内容。

## 6. 风格画像 Schema（已实现）

独立文件 `<dataDir>/style-profile.json`（不塞进 `records.json`，避免 records 迁移；便于清空与导出）：

```json
{
  "version": 1,
  "updatedAt": "2026-12-27T12:30:00.000Z",
  "samples": { "userMessages": 464, "assistantMessages": 1844 },
  "features": {
    "user": { "count": 464, "medianChars": 53, "p90Chars": 376, "listLineRate": 4.7, "per1000": { "cliche": 0.2, "modal": 0.6 }, "msgRates": { "hasBold": 1.5 } },
    "assistant": { "count": 1844, "medianChars": 72, "p90Chars": 1324, "listLineRate": 19.6, "per1000": { "cliche": 0.2, "modal": 0.1 }, "msgRates": { "hasBold": 40.3 } }
  },
  "gap": { "lengthRatioMedian": 1.36, "listLineGap": 14.9, "clicheGap": 0, "eightLegUser": 9.1, "eightLegAssistant": 35.7 },
  "eightLeg": { "user": 9.1, "assistant": 35.7 },
  "preferences": {
    "replyLength": "auto",
    "lists": "avoid",
    "headings": "avoid",
    "bold": "avoid",
    "emoji": "low",
    "colloquial": "medium",
    "sceneMode": "auto",
    "bannedPhrases": [],
    "notes": ""
  },
  "suggested": { "replyLength": "auto", "lists": "avoid", "headings": "avoid", "bold": "avoid", "emoji": "low", "colloquial": "medium", "sceneMode": "auto", "bannedPhrases": [], "notes": "" },
  "fewShots": [],
  "feedback": [],
  "origin": "stats"
}
```

- `preferences` 是用户可见/可改的旋钮；`features` / `gap` / `eightLeg` / `suggested` 是只读统计，`rebuild` 会覆盖。其中 `sceneMode` 取 `auto`（默认，模型自判）/ `chat`（强制闲聊少格式）/ `task`（强制技术/任务允许列表、小标题、加粗），可手动覆盖场景。
- `enabled` 不存文件：**唯一开关是插件配置 `styleProfile.enabled`**（默认 `false`）；`minSamples` 默认 50、`maxTokens` 默认 240。`memory_style` 不切换开关（避免双源）。
- `fewShots`（阶段三先行，2026-12-28 已实现）：`[{ "id", "text", "source"?, "addedAt" }]`，最多 3 条、每条 ≤80 字；由 `memory_style` 的 `add_example` / `remove_example` 管理，`rebuild` 会保留。
- `feedback`：风格反馈历史（最多 100 条，`{ at, verdict, note? }`），由 `memory_feedback` 写入；`rebuild` 会保留。
- `origin` 记录最后一次写入来源：`stats` / `manual` / `feedback`（阶段一为 `stats` 或 `manual`）。
- 加载时 `normalizeProfile` 校验/补齐字段：损坏的 JSON 或非对象按「无画像」处理；非法偏好回退默认值。

## 7. 注入设计（已实现）

- **通道**：独立 `systemPrompt.context` 段，`name: "companion-memory: style-profile"`，`order` 在快照段与成长回顾之后（`CONTEXT_ORDER + 2`）。仅在配置 `styleProfile.enabled: true` 时注册，**默认关闭时完全不出现**；不进入快照的 `■ 内容` 区，不影响现有注入缓存前缀审计（`scripts/cache-audit.mjs`）。
- **预算**：配置 `styleProfile.maxTokens` 默认 **240 tokens**（独立于 1600 快照预算；超预算时逐条丢弃放不下的约束行，保留标题与人格保护尾行）。2026-12-27 真实库实测注入段 **147 tokens**（含场景规则；未加前 93；相对每轮约 1,202 tokens 约 +12%）。
- **渲染示例**（真实库统计建议偏好，`memory_style rebuild` 同源输出）：

```text
【表达风格（可选；只影响表达方式，不改人格与记忆）】
- 少用列表：能用自然段说清就不列点。
- 少用小标题，不要给每段起标签。
- 少用加粗。
- 少用或不用 emoji。
- 场景规则：闲聊时按上面偏好少用格式；排错、写代码、步骤说明等技术/任务型内容可以正常用列表、小标题和加粗突出关键点。
- 称呼与人格保持现状：本段只调表达方式，不覆盖人格与称呼偏好。
```

- **生效条件**：配置 `enabled === true`、画像存在、样本数达到 `minSamples`（默认 50，且至少各 1 条）、渲染非空。
- **画像时机**：启用后启动时若 `style-profile.json` 不存在，后台自动 `rebuild` 一次（不阻塞首轮）；`memory_style { action: "rebuild" }` 可随时从归档只读重算；启用且已有画像时，归档新增达到 `rebuildEveryTurns`（默认 50 条）或画像超过 `refreshIntervalHours`（默认 24h）后，随下一次归档在后台自动重算（`clear` 后不自动复活）；`clear` 后下次 `rebuild` 前不注入。
- **场景规则（阶段二先行，2026-12-27）**：当偏好里存在列表/小标题/加粗的 `avoid` 约束时，渲染会自动追加一行「场景规则」——闲聊时按偏好少用格式；排错、写代码、步骤说明等技术/任务型内容可以正常使用列表、小标题和加粗来突出关键点。目的是让格式只在需要时出现：技术回答用格式做导航，闲聊保持人味。默认由模型按当前内容自判（`sceneMode: auto`），不增加额外的分类调用；也支持手动覆盖：`sceneMode: chat` 强制闲聊少格式、`sceneMode: task` 强制技术/任务场景（放宽列表/小标题/加粗，其余偏好仍生效），可通过 `memory_style { action: "set", scene_mode: "task" }` 设置。显式自动分类与场景分桶评测留待后续。
- **认可示例（阶段三先行，2026-12-28）**：`fewShots` 会追加为「表达示例（用户认可）：「…」」约束行，与其他约束共用 240-token 预算（超出时按行丢弃）；由 `memory_style { action: "add_example", text, source? }` 添加、`{ action: "remove_example", example_id }` 删除，最多 3 条、每条 ≤80 字。
- **与现有策略段的关系**：策略段（约 544 tokens）已有通用表达约束；风格段只补充「个性化差距」，不重复通用条款；两者冲突时，表达偏好让步于人格底线（自称/称呼），其余以用户显式偏好为优先。约束行使用正向/具体表述。
- **缓存友好**：风格画像在两次重新统计之间稳定，且位于快照段之后；统计变化不会让快照内容区前缀失效。

## 8. 反馈闭环（已实现部分，2026-12-28）

- ✅ `memory_feedback` 工具：`target` 为记忆卡 id（`verdict`: `ok` / `wrong` / `forgot`）或 `"style"`（`verdict`: `ok` / `too_official` / `too_long` / `too_many_lists` / `too_many_emoji`），`note` 可选（≤200 字）。
- 记忆卡反馈：写入该卡 `extensions.feedback`（计数、`lastVerdict`、`lastAt`）；已有 `confidence` 时 `ok` +0.05、`wrong` −0.1（夹取 0–1）；`forgot` 不动分值。
- 风格反馈：写入 `style-profile.json` 的 `feedback`（最多 100 条）；`too_official` → `colloquial` 上调一档（low→medium→high）、`too_long` → `replyLength: short`、`too_many_lists` → `lists: avoid`、`too_many_emoji` → `emoji` 下调一档（normal→low→off）；有变化时 `origin` 记为 `feedback`，`rebuild` 会保留这类偏好与反馈历史。
- 待做：隐式信号（用户改写/重述的轻量计数）、基于反馈历史的阈值/权重自校准（需评测验证）、反馈查看/撤销界面。

## 9. 生命周期与隐私（阶段一已实现部分）

- **存储**：独立 `<dataDir>/style-profile.json`，与 `records.json` / `archive.jsonl` 同目录；只存聚合指标与偏好旋钮（few-shot 文本待阶段三），
  **不存用户原文**、不存记忆卡摘要；不联网、不调用外部模型。`tests/style-profile.test.mjs` 含「画像不含原文」断言。
- **opt-in**：配置 `styleProfile.enabled` 默认 `false`（唯一开关）；关闭时既不注入也不自动统计；`memory_style rebuild` 仍可手动重算（便于预览）。
- **工具**（已实现）：`memory_style` 的 `show`（只读展示画像/偏好/样本数/当前注入段与 token 数）、`rebuild`（从归档只读重算统计；
  默认保留已有**手动**偏好（`origin=manual`），未手动设置过的偏好跟随新的统计建议；`reset_preferences: true` 用统计建议覆盖并回到 `origin=stats`）、`set`（修改偏好旋钮）、`clear`（删除画像文件并清空内存画像）。
- **归档维护联动**：`memory_archive purge` 与 `reclassify_system_context` 改写了归档后，`refreshArchiveAfterMutation` 会顺带重算画像（失败只告警，不阻断清理）。
- **清除**：`clear` 删除画像文件；`memory_forget delete` 删除记忆卡不影响风格画像（画像不含记忆卡内容）。
- **导出/导入**：暂未包含 `styleProfile`（阶段二/三再定）；当前 `memory_export` 行为不变。
- **隐私闸**：CI 检查 `style-profile.json` 不会被跟踪；统计只读归档、不输出原文。
- **合规**：不推断敏感属性；不把风格画像用于跨用户共享；不随 dsh-m 或任何目录上传。

## 10. 评测方案

1. **合成 fixture 自检**（已实现）：`scripts/style-profile-proto.mjs --self-test` + `tests/style-profile.test.mjs` 23 项，覆盖过滤规则、指标、偏好校验、渲染预算（≤240）、场景规则与显式场景覆盖、自动重算判定、反馈闭环、认可示例、存储与 service 语义。
2. **真实只读代理指标**（已实现）：用户 vs 助手在格式/长度/套话上的差距；可定期跑、观察趋势。
3. **A/B 盲评**（待做）：
   - 取 20+ 组真实会话提示（脱敏后），同一提示分别用「关风格段 / 开风格段」生成回复；
   - 由用户或评审盲评：自然度（1–5）、八股感（1–5）、人格一致性（1–5）、信息准确性（是否受影响）；
   - 目标：自然度提升、八股感下降、人格一致性与准确性不显著下降。
   - 模板、提示覆盖与 CSV 打分表：[STYLE-AB-EVAL.md](STYLE-AB-EVAL.md)；自动场景分桶（闲聊/任务）已加入 `scripts/style-eval.mjs`。
4. **回归门槛**（已接入）：`npm test`（含 style-profile 23 项、output-schema 32 项/14 工具）、`eval/dynamics-eval.mjs --strict`、`scripts/cache-audit.mjs`、`scripts/token-benchmark.mjs` 全部通过；风格预算独立、不超过 240 tokens（测试断言）；默认关闭时 Token 基准不变。真实库开启后增量：阶段一 93 tokens（约 +8%）；加入场景规则后 147 tokens（约 +12%，超过原建议的 <10% 但远低于 240 上限——后续可精简场景规则措辞或按场景注入）。
5. **验收建议**：A/B 盲评 ≥20 组且自然度显著提升、用户可在 1 步内关闭/清空；否则不默认启用。

### 阶段一首次开启后实测（2026-12-27，本机只读）

- 方法：`node scripts/style-eval.mjs --data-dir <dataDir> --cut 2026-12-27T13:44:00Z --before-hours 6`（只输出聚合指标，不含原文；脚本自带合成自检并接入 `npm test`/CI）。
- 开启前 6h（07:44Z–13:44Z）：用户 31 条 / 助手 116 条；开启后（14:02Z–14:39Z）：用户 6 条 / 助手 23 条。
- 关键对比（助手）：

| 指标 | 开启前 6h | 开启后全部 23 条 | 其中聊天轮 9 条 |
| --- | ---: | ---: | ---: |
| 列表行占比 % | 41.7 | 0 | 0 |
| 含标题消息 % | 14.7 | 0 | 0 |
| 含加粗消息 % | 32.8 | 17.4 | 0 |
| 含 emoji 消息 % | 9.5 | 0 | 0 |
| 每千字套话 | 0.4 | 0 | 0 |
| 每千字语气词 | 0.5 | 2.2 | 4.7 |
| 中位字数 | 140 | 113 | 192 |
| 八股指数（启发式） | 36.1 | 9.7 | 4.8 |

- **聊天轮**（14:20Z 之后 9 条助手回复，同一份数据补充切分）：列表/标题/加粗/emoji 均为 0，八股指数 4.8（用户 0；开启前助手 36.1），语气词密度 4.7/千字（用户 3.2）→ 更像日常聊天。
- **测试/修复轮**（14:02Z–14:20Z 13 条）：仍有 3 条加粗（23.1%）——技术说明里的代码/路径加粗没有被忽略；说明「少用加粗」在技术场景会被场景覆盖 → 阶段二按场景分层（聊天 vs 任务）。
- **长度**：聊天轮中位 192 字 vs 用户 72（2.67×），长回答仍偏长（解释类问题内容多），是下一轮可关注项。
- **主观反馈**：用户表示「把对话遮住，真的以为是在和好朋友分享生活了」——自然度/人感正向。
- **局限（必须写明）**：前后话题不同（开发/修复 → 闲聊）、样本小（开启后 23 条、聊天轮 9 条）、单次观察、无同时对照的 A/B；不能把改善全部归因于风格段，也不代表「八股已解决」。仍需 20+ 组脱敏 A/B 盲评。

**阶段一小结**：真实使用里方向有效——格式层八股在聊天轮显著下降、口语度接近用户、用户主观感受正向；但需场景分层与 A/B 盲评才能称为验证通过。用户反馈「技术说明里没有加粗分点会抓不到重点」→ 2026-12-27 已加入「场景规则」（见 §7）作为阶段二先行；技术轮/闲聊轮的复测待重启后进行。

## 11. 分阶段路线

- **阶段 0（本次）**：设计草案 + 只读原型统计（✅ 2026-12-27）。
- **阶段 1（MVP）**：✅ 已实现（2026-12-27，v0.8.0 发布 2026-12-28）：配置 `styleProfile`（默认关闭）、独立注入段、`style-profile.json`、`memory_style` 工具（show/rebuild/set/clear）、`tests/style-profile.test.mjs` 19 项、output-schema 29 项（12 工具）、原型脚本复用 lib；Token 基准不回归。待做：真机开/关验证与 A/B 盲评。
- **阶段 2（先行部分已完成）**：✅ 场景规则（2026-12-27）；✅ 手动场景覆盖（2026-12-28）：`preferences.sceneMode`（`auto` / `chat` / `task`）+ `memory_style set scene_mode`；✅ 反馈闭环（2026-12-28）：`memory_feedback` 记录风格/记忆卡反馈并轻调偏好与 `confidence`；✅ 场景分桶评测（`scripts/style-eval.mjs` 闲聊/任务）。待做：显式自动场景分类、隐式信号、偏差校正、A/B 盲评实际打分（模板见 [STYLE-AB-EVAL.md](STYLE-AB-EVAL.md)）。
- **阶段 3**：✅ 认可示例 few-shot（2026-12-28）：`memory_style add_example / remove_example`（≤3 条、≤80 字、可带来源备注），渲染时按预算追加「表达示例（用户认可）」；待做：可选 LLM 提炼（默认关）与示例自动发现/确认。
- **不做**：模型微调、声学/语音风格学习、模仿用户口癖、跨用户共享画像。

## 12. 风险与边界

- **统计偏差**：任务型回答本来就需要列表/标题，直接按「少列表」约束会伤害技术场景 → 2026-12-27 已通过「场景规则」先行缓解（技术/任务场景允许列表、小标题、加粗；闲聊沿用偏好）；仍需显式场景判定与复测验证。
- **用户语料 ≠ 用户偏好**：因此阶段一就有手动旋钮与全局关闭；统计只给「建议」，不是命令。例如用户语气词少只说明其语料事实，不会自动把 `colloquial` 设为 `low`，以免把人格的表达压平。
- **人格漂移**：只允许调表达层；称呼/自称/人格底色不得被风格段覆盖；A/B 盲评包含人格一致性维度。
- **隐私**：即使只存聚合数字，样本数与特征也能反映习惯；必须本地、可清除、opt-in；few-shot 需用户确认。
- **模型差异**：不同模型对肯定/否定风格指令的响应不同，风格段可能被忽略或过度执行；用短示例与正向表述缓解，并允许按模型关闭。
- **效果度量**：代理指标不是「人感」；最终以盲评与用户主观反馈为准。
- **预算与缓存**：独立 240-token 预算；段位置在快照之后，不破坏现有稳定前缀；内容每轮不重复计算（统计在重建时算好，注入只读缓存）。
- **共享输出 schema 字段**：`changed` 已被 `memory_archive reclassify_system_context` 用作数字（重标条数），因此 `memory_style` 的布尔变化字段命名为 `preferencesChanged`；`removed` 已被 `memory_archive purge` 用作数字（清除条数），few-shot 删除用 `exampleRemoved`；`tokens` 在共享 schema 里是 object，风格段 token 数用 `sectionTokens`。

## 13. 原型与工具用法

```bash
# 原型（只读）：合成自检 / 合成样例 / 真实归档只读
node scripts/style-profile-proto.mjs --self-test
node scripts/style-profile-proto.mjs
node scripts/style-profile-proto.mjs --data-dir <dataDir>
node scripts/style-profile-proto.mjs --archive <archive.jsonl>
node scripts/style-profile-proto.mjs --data-dir <dataDir> --json

# 测试
node tests/style-profile.test.mjs
```

启用（`cordis.patch.yml`，本地配置不要提交）：

```yaml
styleProfile:
  enabled: true
  minSamples: 50
  maxTokens: 240
```

启用后重启客户端；若 `style-profile.json` 不存在，启动时会后台统计一次。之后可调用 `memory_style`：

- `{ "action": "show" }` 查看画像、偏好与当前注入段；
- `{ "action": "rebuild", "reset_preferences": true }` 重算统计并用建议覆盖偏好；
- `{ "action": "set", "lists": "allow", "emoji": "low", "notes": "短一点" }` 手动调整；
- `{ "action": "clear" }` 清空画像。

注意：`--data-dir` 与 `memory_style rebuild` 会读取真实归档并生成聚合画像（不含原文）；画像文件属本地私密数据，请勿提交到公开仓库。
