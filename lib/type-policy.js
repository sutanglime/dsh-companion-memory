/**
 * 记忆类型召回策略（P1-4「记忆类型深化」的纯策略模块）。
 *
 * 定位：只做「显式查询意图」下的轻量类型加分，不改变任何无显式意图查询的行为。
 *   - 只有 cue 里出现明确的方法类 / 经历类线索词（怎么做、步骤、什么时候、那次……）才可能加 boost；
 *   - 识别不出意图时 type 为 null，对所有类型的 boost 恒为 0（绝不默认 semantic 意图）；
 *   - 意图与记录类型一致时 boost = TYPE_MATCH_BOOST（0.05），不一致或未识别为 0；
 *   - 同一条 cue 两类线索同现时：procedural 优先（「怎么做」比时间描述更具体），见 INTENT_PRIORITY；
 *   - 「怎么样 / 怎么回事 / 怎么看」这类评价或追问不是做法意图，先在方法类匹配前遮罩掉
 *     （「怎么样做」「怎么样才能」仍按做法问句处理）；仅影响方法类匹配，不影响经历类。
 *
 * 依赖：仅 lib/model.js 的 deriveMemoryType；纯 ESM、无 IO、无 LLM、无时钟、无随机、不修改入参。
 * 风格：2 空格、无分号。
 *
 * API：
 *   TYPE_LABELS                      { semantic: '事实', episodic: '经历', procedural: '方法' }（冻结）
 *   TYPE_MATCH_BOOST                 0.05；仅「显式意图 + 记录类型匹配」时加到 matchScore 上
 *   INTENT_PRIORITY                  ['procedural', 'episodic']；双意图时的确定优先序
 *   PROCEDURAL_CUES / EPISODIC_CUES  线索词表（冻结，最长优先、去重、互不重叠）
 *   detectTypeIntent(cue)            -> { type: 'procedural'|'episodic'|null, matched: string[],
 *                                          secondary: { type, matched } | null }
 *                                       matched 是胜出类型的命中词（按在 cue 中出现的顺序）；
 *                                       secondary 只记录双意图时落败的另一类，仅用于排查，不参与 boost
 *   recordMemoryType(record)         -> 'semantic' | 'episodic' | 'procedural'（直接复用 deriveMemoryType）
 *   typeMatch(record, cue, intent?)  -> { intent, recordType, matched: boolean, boost: number }
 *   typeLabel(type)                  -> 中文标签；未知 / 空值回退 '事实'（semantic 标签）
 *   boostMatchScore(score, record, cue, intent?) -> score + boost；纯函数，不封顶（最大 1.05）
 *   describeTypePolicy()             -> 冻结的策略快照（标签、boost、线索词、例外、优先序、接入要点）
 *
 * lead 集成建议（lib/engine.js 的 recallByCue；本模块不直接改 engine）：
 *   1) 进入候选循环前算一次意图，避免逐条重复匹配：
 *        const intent = detectTypeIntent(cue)
 *   2) 候选循环里保留原始分与原有入选判断，再只加一次 boost：
 *        const rawScore = 0.8 * semantic + 0.2 * cueMatch
 *        const quote = quoteHit(record, cue)
 *        if (rawScore <= 0 && matched.size === 0 && !quote) continue   // 入选条件不变，先判再 boost
 *        const matchScore = rawScore + typeMatch(record, cue, intent).boost
 *      （等价写法：boostMatchScore(rawScore, record, cue, intent)）
 *      ⚠ 不要把 boost 加在入选判断之前：rawScore=0、matched=0、无 quote 且不相关的卡片原本会被跳过，
 *        加上 0.05 后会「凭空入选」。先按 rawScore 过门槛，再加 boost。
 *   3) strong 不变，仍为 `matched.size >= 2 || quote`：boost 只影响同一 strong 桶内的分数与排序，
 *      不会把弱命中抬成 strong，也不会让非 strong 候选越过 strong 候选。
 *   4) 排序沿用现有 strong → matchScore → id 规则即可。无显式意图时 boost 恒为 0，
 *      matchScore 与旧值逐位相同，原有排序 / 分数 / 评测不回归。
 *   5) ambiguous 判定（引擎里 0.03 差值）：建议仍在 boost 后的 matchScore 上算（状态与展示的排序一致）。
 *      注意 TYPE_MATCH_BOOST(0.05) > 0.03：带显式意图且类型匹配时，原本「差一点就 ambiguous」的两条
 *      可能被拉开成 matched；候选截断（items.length）仍按 boost 后顺序，可能换掉末位候选。
 *      若评测要求 ambiguous 状态稳定，可只在排序键上加 boost、ambiguous 继续用 rawScore（需另存 rawScore）。
 *   6) 展示（可选，后续在 renderRecordLine 里）：把 `typeLabel(recordMemoryType(record))` 加进行尾括号，
 *      或在 candidates 里加 memoryType 字段；本模块不改 render。
 *   7) 线索词表与例外表是保守集合，后续按真实评测增删即可；describeTypePolicy() 可直接用于自检/文档。
 */
import { deriveMemoryType } from './model.js'

/** 三类记忆的中文展示标签；semantic 同时是未知类型的回退标签。 */
export const TYPE_LABELS = Object.freeze({
  semantic: '事实',
  episodic: '经历',
  procedural: '方法',
})

/** 显式意图 + 类型匹配时的加分。取值保守：只足以翻转相近分数（引擎 ambiguous 差值为 0.03）。 */
export const TYPE_MATCH_BOOST = 0.05

/** 双意图（方法类与经历类线索同现）时的确定优先序：procedural 优先。 */
export const INTENT_PRIORITY = Object.freeze(['procedural', 'episodic'])

/** 方法类（procedural）线索词。匹配时按长度降序并遮罩已命中区间，故「怎么做」不会再重复算「怎么」。 */
export const PROCEDURAL_CUES = Object.freeze([
  '怎么做',
  '怎么办',
  '怎样做',
  '怎么弄',
  '怎么搞',
  '如何做',
  '如何弄',
  '怎么',
  '如何',
  '怎样',
  '步骤',
  '方法',
  '教我',
  '流程',
  '技巧',
  '做法',
  '教程',
])

/** 经历类（episodic）线索词：显式指向时间点、某次事件或「发生了什么」。 */
export const EPISODIC_CUES = Object.freeze([
  '什么时候',
  '啥时候',
  '何时',
  '哪一天',
  '哪天',
  '那一天',
  '那天',
  '哪年',
  '那一次',
  '那次',
  '当时',
  '那时候',
  '日期',
  '几月几号',
  '几月几日',
  '几号',
  '以前的一次',
  '发生过什么',
  '发生了什么',
])

/**
 * 不是做法意图的习惯用法（只在方法类匹配前遮罩，长度保持不变）。
 * 「怎么样」后面紧跟做法/处理类动词时不算例外（如「怎么样做」「怎么样才能」「怎么样解决」）。
 */
const NON_PROCEDURAL_PATTERNS = Object.freeze([
  /怎么回事/g,
  /怎么样(?!做|弄|办|才能|才|可以|处理|解决|操作|安装|设置|写|用|学|准备)/g,
  /怎么想/g,
  /怎么看/g,
  /怎么评价/g,
  /怎么感觉/g,
  /怎么认为/g,
])

function normalizeCue(cue) {
  return String(cue ?? '').toLowerCase()
}

/** 把非做法意图的习惯用法替换成占位符（等长），避免其中的「怎么」被误判为方法类线索。 */
function maskNonProcedural(text) {
  let masked = text
  for (const pattern of NON_PROCEDURAL_PATTERNS) {
    masked = masked.replace(pattern, (hit) => '\u0000'.repeat(hit.length))
  }
  return masked
}

/**
 * 在 text 中查找线索词命中，返回按出现位置排序的 { start, end, cue } 区间。
 * 长词优先并遮罩已占区间：命中「几月几号」后不再重复命中「几号」；命中「怎么做」后不再重复命中「怎么」。
 */
function findCueSpans(text, cues) {
  const ordered = [...cues].sort((a, b) => b.length - a.length)
  const spans = []
  for (const cue of ordered) {
    let from = 0
    while (from < text.length) {
      const start = text.indexOf(cue, from)
      if (start === -1) break
      const end = start + cue.length
      if (!spans.some((span) => start < span.end && end > span.start)) spans.push({ start, end, cue })
      from = end
    }
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end)
  return spans
}

/**
 * 识别 cue 里的显式查询意图。
 * - 没有任何显式线索词：{ type: null, matched: [], secondary: null }（不默认 semantic）；
 * - 只有一类命中：type 为该类，matched 为该类命中词（按出现顺序），secondary 为 null；
 * - 两类同现：type = 'procedural'（INTENT_PRIORITY 先者），secondary 记录落败的 episodic 命中，仅供排查。
 * 不修改入参；每次返回新的对象与数组。
 */
export function detectTypeIntent(cue) {
  const text = normalizeCue(cue)
  const hits = {
    procedural: text ? findCueSpans(maskNonProcedural(text), PROCEDURAL_CUES).map((span) => span.cue) : [],
    episodic: text ? findCueSpans(text, EPISODIC_CUES).map((span) => span.cue) : [],
  }
  const type = INTENT_PRIORITY.find((candidate) => hits[candidate].length > 0) ?? null
  if (type === null) return { type: null, matched: [], secondary: null }
  const otherType = INTENT_PRIORITY.find((candidate) => candidate !== type)
  const secondary = hits[otherType].length > 0 ? { type: otherType, matched: hits[otherType] } : null
  return { type, matched: hits[type], secondary }
}

/**
 * 记录的记忆类型：直接复用 model.js 的 deriveMemoryType。
 * 已有合法 memory_type 优先；否则按 facets.types 推导；缺省回退 semantic；空记录也不抛错。
 */
export function recordMemoryType(record) {
  return deriveMemoryType(record)
}

/**
 * 记录与 cue 的类型匹配结果。
 * intent 可传入预先算好的 detectTypeIntent(cue) 结果（lead 在召回循环里每种 cue 只算一次）；
 * 不传或传 undefined 时现算；传入 null / 非法对象视为「无意图」（不重新识别 cue）。
 * 返回 { intent, recordType, matched, boost }，不修改 record / cue / intent。
 */
export function typeMatch(record, cue, intent) {
  const resolved =
    intent === undefined ? detectTypeIntent(cue) : intent && typeof intent === 'object' ? intent : { type: null, matched: [] }
  const recordType = recordMemoryType(record)
  const intentType = resolved.type === 'procedural' || resolved.type === 'episodic' ? resolved.type : null
  const matched = intentType !== null && intentType === recordType
  return { intent: intentType, recordType, matched, boost: matched ? TYPE_MATCH_BOOST : 0 }
}

/** 记忆类型的中文标签；未知类型、空值、大小写或空白变体都安全回退 '事实'。 */
export function typeLabel(type) {
  const key = typeof type === 'string' ? type.trim().toLowerCase() : ''
  return Object.prototype.hasOwnProperty.call(TYPE_LABELS, key) ? TYPE_LABELS[key] : TYPE_LABELS.semantic
}

/**
 * 便于 lead 直接接入 matchScore 的纯函数：rawScore + 类型 boost。
 * 不封顶（最大 1.05）；score 不是有限数字时按 0 处理。
 * 无显式意图或不匹配时原样返回，因此无意图查询的分数逐位不变。
 */
export function boostMatchScore(matchScore, record, cue, intent) {
  const base = typeof matchScore === 'number' && Number.isFinite(matchScore) ? matchScore : 0
  return base + typeMatch(record, cue, intent).boost
}

/** 策略快照（冻结、可序列化），供文档/自检/排查使用。 */
export function describeTypePolicy() {
  return Object.freeze({
    version: 1,
    labels: TYPE_LABELS,
    boost: TYPE_MATCH_BOOST,
    intentPriority: INTENT_PRIORITY,
    proceduralCues: PROCEDURAL_CUES,
    episodicCues: EPISODIC_CUES,
    nonProceduralPatterns: Object.freeze(NON_PROCEDURAL_PATTERNS.map((pattern) => pattern.source)),
    integrationNotes: Object.freeze([
      '意图只在 recallByCue 入口算一次：const intent = detectTypeIntent(cue)',
      '先用 rawScore/matched/quote 过入选门槛，再 const matchScore = rawScore + typeMatch(record, cue, intent).boost',
      'strong 不变（matched.size >= 2 || quote），boost 只影响同 strong 桶内排序',
      '无显式意图时 boost 恒为 0，matchScore 与旧值逐位相同；ambiguous 建议用 boost 后分数（0.05 > 0.03）',
    ]),
  })
}
