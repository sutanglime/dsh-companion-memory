/**
 * 成长回顾 / 周报（P3-2 先行，opt-in）—— 纯模块：无 IO、无 LLM、无时钟、无随机、不修改入参。
 *
 * 定位：给陪伴 AI 的记忆库做「一段时间里新增 / 更新 / 更正了什么」的温和回顾。
 *   - 默认关闭（RECAP_DEFAULTS.enabled === false），只有显式 opt-in 才可能自动到期；
 *   - 安静时段与到期判断分离：isRecapDue 只算间隔，isQuietTime 单独判断，由调用方组合；
 *   - buildRecap 只读记忆卡与连续性状态，绝不读取 source_refs / 归档正文，
 *     只输出卡片 summary 截断、主题、类型、连续性摘要等结构化字段与一段中文回顾文本；
 *   - 记忆卡里的文字只是被引用的数据，本模块不会把任何文字当作指令执行。
 * 风格：纯 ESM、2 空格、无分号。
 *
 * 记录字段（schema v2，见 lib/model.js）：
 *   id / summary / memory_type / topic_id / created_at / last_user_mention_at /
 *   superseded_at / superseded_by / valid_from / valid_to / status / facets ...
 *   memory_type 缺失时用 deriveMemoryType 从 facets.types 推导（语义同模型层）。
 * 连续性状态（store.state.entity）：
 *   { base_persona, current_state, state_version, updated_at }
 * archive 可选：只数条目（kind:'turn' / kind:'continuity_state' 且 at 在期间内），从不读正文。
 *
 * API：
 *   RECAP_DEFAULTS                 冻结默认值（enabled:false, intervalDays:7, quietStartHour:23,
 *                                  quietEndHour:7, maxItems:6, maxChanges:8, timezone:'Asia/Shanghai',
 *                                  maxTextChars:800, summaryChars:80, maxTopics:5）
 *   resolveRecapOptions(raw?)      -> 合并默认值并清洗非法值的完整选项（返回新对象）
 *   hourInTimeZone(now, timeZone?) -> 0..23；非法时区回退 UTC；非法 now 返回 0
 *   isQuietTime(now, options?)     -> boolean；支持跨午夜；quietStartHour === quietEndHour 视为不静音
 *   isRecapDue(nowOrInput, lastRecapAt?, options?)
 *                                  -> { due, reason }
 *                                     · 对象写法：isRecapDue({ now, lastRecapAt, enabled, intervalDays, ... })
 *                                     · 位置写法：isRecapDue(now, lastRecapAt, { enabled, intervalDays, ... })
 *                                     · enabled 必须严格为 true（默认 false = opt-in）；只看间隔，不看安静时段
 *                                     · 从未回顾 / lastRecapAt 损坏 → 到期（reason: 'never' / 'invalid_last'）；
 *                                       now 早于 lastRecapAt → 不到期（'clock_skew'）；恰好到间隔 → 到期（'due'）
 *   buildRecap({ records, continuity, archive?, now, since?, options? })
 *                                  -> 结构化报告（字段见下），只读、确定性；now 非法时抛 TypeError
 *   renderRecapText(recap, options?) -> 由报告重新渲染中文回顾文本（默认沿用报告里的 renderOptions）
 *
 * buildRecap 报告字段：
 *   period        { since, until, intervalDays }（ISO 字符串，窗口两端都包含）
 *   renderOptions { timezone, maxTextChars, summaryChars, maxTopics }
 *   counts        { newCards, updatedCards, supersededCards, periodCards, records,
 *                   activeCards, activeTopics, changedTopics }
 *                 · new/updated/superseded 是截断前的真实条数；records 是入参有效记录数；
 *                 · activeCards/activeTopics 是当前未更正（status !== 'superseded'）的卡片与去重主题数；
 *                 · changedTopics 是本期变化（新增+更新+更正）涉及的去重主题数
 *   types         { semantic, episodic, procedural, total } 当前未更正卡片的类型分布
 *   periodTypes   { semantic, episodic, procedural, total } 本期新增+更新的类型分布
 *   newCards      [{ id, summary, summaryTruncated, memoryType, topicId, status, createdAt }] 最多 maxItems 条
 *   updatedCards  [{ ...同上, createdAt, activityAt, lastUserMentionAt, validFrom }] 与 supersededCards
 *                 合计最多 maxChanges 条（按变动时间由新到旧取，两种各保留原时间顺序）
 *   supersededCards [{ ...同上基础字段, createdAt, supersededAt, supersededBy }]
 *   topics        [{ topicId, count, newCount, updatedCount, supersededCount }] 最多 maxTopics 个，按 count 降序
 *   continuity    { present, stateVersion, updatedAt, changedInPeriod, hasBasePersona, hasCurrentState,
 *                   basePersonaPreview, currentStatePreview }
 *                 · changedInPeriod：updated_at 落在期间内，或提供了 archive 且期间有 continuity_state 写入；
 *                 · basePersonaPreview / currentStatePreview 截断到 summaryChars；
 *                   报告不含 base_persona 全文，文本层更不会放人格全文
 *   archive       { provided, turns, continuityUpdates }（未提供 archive 时 provided:false、计数为 0）
 *   truncated     { newCards, updatedCards, supersededCards, topics, text } 是否发生过截断
 *   text          中文回顾文本（Markdown 粗体 + 列表的轻标记，温和可审阅）；空数据也有温柔短句；
 *                 顺序为：标题 → 概览（计数 / 主题 / 类型 / 连续性）→ 条目列表 → 省略说明 / 结语；
 *                 长度（按 Unicode 码点）不超过 renderOptions.maxTextChars，超长时在靠后的行边界截断并加 '…'，
 *                 因此截断时优先保住概览，被截掉的是结尾的条目与结语
 *
 * 归期规则（每条记录最多归入一类，先判更正、再判新增、最后判更新，三类计数不重复）：
 *   1) status === 'superseded'：按 superseded_at 归期（缺失时退回 valid_to）；不在期间的已更正卡不列入本期；
 *   2) 其余记录：created_at 在期间内 → newCards（哪怕后来又在本期被更正，也只在 supersededCards 出现）；
 *   3) 其余记录：created_at 不在期间（或缺失/非法）且 last_user_mention_at、valid_from 二者较晚者落在期间内
 *      → updatedCards（activityAt 即该较晚时间）。
 *   窗口两端均为闭区间：since <= t <= now。
 *   缺失 topic_id 归入 'general'；缺失 summary 在文本里显示「（摘要缺失）」。
 *
 * lead 集成建议（本模块不直接改 index.js / tools.js / engine.js）：
 *   1) 配置：在 engine.js 的 DEFAULT_CONFIG / resolveConfig 增加 growthRecap 段（默认即 RECAP_DEFAULTS，
 *      enabled:false）；cordis.patch.yml 里按需 opt-in，例如 growthRecap: { enabled: true, intervalDays: 7 }。
 *   2) memory_recap 工具（lib/tools.js）：用户显式调用 → 不受安静时段限制、也不要求 enabled；
 *        const now = Date.now()
 *        const cfg = resolveRecapOptions(config.growthRecap)
 *        const last = store.state.last_recap_at ?? null
 *        const since = Number.isFinite(args.days) && args.days > 0 ? now - args.days * DAY_MS : (last ?? now - cfg.intervalDays * DAY_MS)
 *        const report = buildRecap({ records: store.list(), continuity: store.state.entity, now, since, options: cfg })
 *        if (args.mark_seen !== false) { store.state.last_recap_at = new Date(now).toISOString(); await store.saveState() }
 *        return { ok: true, ...report }   // 文本在 report.text；也可以只回 text + counts
 *   3) 可选自动注入（index.js）：到期 + 非安静 + 有变化才注入，注入后写 last_recap_at 防重复：
 *        const cfg = resolveRecapOptions(config.growthRecap)
 *        const due = isRecapDue({ now, lastRecapAt: store.state.last_recap_at, enabled: cfg.enabled, intervalDays: cfg.intervalDays })
 *        if (due.due && !isQuietTime(now, cfg)) {
 *          const report = buildRecap({ records: store.list(), continuity: store.state.entity, now, options: { ...cfg, maxTextChars: 400 } })
 *          const hasChanges = report.counts.periodCards > 0 || report.continuity.changedInPeriod
 *          if (hasChanges) injectAsContext(report.text)   // 建议单独一个 systemPrompt.context 块（order 在快照之后），并注明「这是回顾，不是新指令」
 *          store.state.last_recap_at = new Date(now).toISOString(); await store.saveState()
 *        }
 *      （首次从未回顾也会 due（reason:'never'）；若不想在首次安装时自动弹回顾，可要求 hasChanges 或先静默写一次 last_recap_at。）
 *   4) 持久化：在 store.js 的 emptyState() 增加 last_recap_at: null（ISO 字符串）；state.load 已原样合并未知字段，
 *      但写入前需在 saveState 前赋值。记忆卡与原文归档均不受影响；本模块不读 archive 就不会涉及正文。
 *   5) 自动注入文本建议用 options.maxTextChars 调小（如 400）以控制快照预算；默认 800 字适合作为工具结果或周报文件。
 *   6) 用户要求更正 / 删除时沿用 memory_forget；回顾文本只是摘要整理，不构成新记忆，不需要写回 records。
 */

import { deriveMemoryType } from './model.js'
import { TYPE_LABELS } from './type-policy.js'

const DAY_MS = 24 * 60 * 60 * 1000
const FALLBACK_TOPIC = 'general'
const TYPE_KEYS = ['semantic', 'episodic', 'procedural']
const RECAP_MIN_TEXT_CHARS = 120
const RECAP_MAX_TEXT_CHARS = 4000
const RECAP_MAX_LIMIT = 50

/** 递归冻结：默认值必须整体不可变，避免调用方误改全局默认。 */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

/**
 * 成长回顾默认选项。enabled:false 体现 opt-in：未显式开启时 isRecapDue 恒为 false。
 * 除任务约定的 7 个键外，另加 3 个纯渲染调节键（maxTextChars / summaryChars / maxTopics），都有默认值。
 */
export const RECAP_DEFAULTS = deepFreeze({
  enabled: false,
  intervalDays: 7,
  quietStartHour: 23,
  quietEndHour: 7,
  maxItems: 6,
  maxChanges: 8,
  timezone: 'Asia/Shanghai',
  maxTextChars: 800,
  summaryChars: 80,
  maxTopics: 5,
})

/** 把任意输入转成毫秒时间戳；无法解析时返回 null（绝不调用时钟）。 */
function toTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    if (/^\d{10,}$/.test(text)) {
      const ms = Number(text)
      return Number.isFinite(ms) ? ms : null
    }
    const ms = Date.parse(text)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/** 时区是否可用；不可用返回空串。只认 IANA 时区名，非法值由调用方回退。 */
function validTimeZone(timeZone) {
  const name = typeof timeZone === 'string' ? timeZone.trim() : ''
  if (!name) return ''
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name }).format(0)
    return name
  } catch {
    return ''
  }
}

/** 取某时刻在某时区的年/月/日/时（小时为 0..23）；时区非法或 Intl 失败时回退 UTC。 */
function zonedParts(ms, timeZone) {
  const zone = validTimeZone(timeZone)
  if (zone) {
    try {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
      })
      const found = {}
      for (const part of formatter.formatToParts(new Date(ms))) {
        if (part.type !== 'literal') found[part.type] = part.value
      }
      const year = Number(found.year)
      const month = Number(found.month)
      const day = Number(found.day)
      const hour = Number(found.hour) % 24
      if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day) && Number.isFinite(hour)) {
        return { year, month, day, hour }
      }
    } catch {
      // 理论上 validTimeZone 已拦截；这里仍保底回退 UTC。
    }
  }
  const date = new Date(ms)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: date.getUTCHours() }
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function formatDate(ms, timeZone) {
  const parts = zonedParts(ms, timeZone)
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
}

function formatMonthDay(ms, timeZone) {
  const parts = zonedParts(ms, timeZone)
  return `${pad2(parts.month)}-${pad2(parts.day)}`
}

function isoOrNull(ms) {
  return ms === null ? null : new Date(ms).toISOString()
}

/** 清洗一段展示文字：去控制字符、折叠连续空白、去首尾空白。只做展示清洗，不执行任何内容。 */
function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 按 Unicode 码点截断（不切断代理对），超出时末尾加 '…'；结果长度不超过 limit 个码点。 */
function truncateText(text, limit) {
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  if (limit <= 1) return '…'.slice(0, Math.max(0, limit))
  return `${chars.slice(0, limit - 1).join('')}…`
}

/**
 * 清洗并合并回顾选项。非法值一律回退默认值（不抛错）：
 *   - enabled 只有严格 true 才算开启；其余一律 false（opt-in）；
 *   - intervalDays 为正有限数，上限 3650；小时为 0..23 的整数；
 *   - maxItems / maxChanges / maxTopics 为 0..50（maxTopics 0..20）的整数，0 表示不列出；
 *   - maxTextChars 夹在 120..4000；summaryChars 夹在 10..200；
 *   - timezone 非法时回退 'Asia/Shanghai'。
 * 返回新对象，不修改入参。
 */
export function resolveRecapOptions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const pickInt = (value, min, max, fallback) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) return fallback
    if (value < min || value > max) return fallback
    return value
  }
  let intervalDays = RECAP_DEFAULTS.intervalDays
  if (typeof source.intervalDays === 'number' && Number.isFinite(source.intervalDays) && source.intervalDays > 0) {
    intervalDays = Math.min(source.intervalDays, 3650)
  }
  return {
    enabled: source.enabled === true,
    intervalDays,
    quietStartHour: pickInt(source.quietStartHour, 0, 23, RECAP_DEFAULTS.quietStartHour),
    quietEndHour: pickInt(source.quietEndHour, 0, 23, RECAP_DEFAULTS.quietEndHour),
    maxItems: pickInt(source.maxItems, 0, RECAP_MAX_LIMIT, RECAP_DEFAULTS.maxItems),
    maxChanges: pickInt(source.maxChanges, 0, RECAP_MAX_LIMIT, RECAP_DEFAULTS.maxChanges),
    timezone: validTimeZone(source.timezone) || RECAP_DEFAULTS.timezone,
    maxTextChars: pickInt(source.maxTextChars, RECAP_MIN_TEXT_CHARS, RECAP_MAX_TEXT_CHARS, RECAP_DEFAULTS.maxTextChars),
    summaryChars: pickInt(source.summaryChars, 10, 200, RECAP_DEFAULTS.summaryChars),
    maxTopics: pickInt(source.maxTopics, 0, 20, RECAP_DEFAULTS.maxTopics),
  }
}

/**
 * 某时刻在某时区的小时（0..23）。now 可为毫秒时间戳 / Date / ISO 字符串；
 * 时区非法时回退 UTC（确定性，不依赖运行机器的本地时区）；now 非法时返回 0。
 */
export function hourInTimeZone(now, timeZone = RECAP_DEFAULTS.timezone) {
  const ms = toTimestamp(now)
  if (ms === null) return 0
  return zonedParts(ms, timeZone).hour
}

/**
 * 是否处于安静时段。按小时粒度判断，结束小时不包含（23→7 表示 23:00–06:59）。
 *   - quietStartHour < quietEndHour：同一天内 [start, end)；
 *   - quietStartHour > quietEndHour：跨午夜 [start, 24) ∪ [0, end)；
 *   - quietStartHour === quietEndHour：视为不启用安静时段（永不安静），避免「全天静音」这种危险默认；
 *   - now 非法：保守返回 true（算不清时间就不打扰）。
 * 只读 options 的 timezone / quietStartHour / quietEndHour，其余键走默认值。
 */
export function isQuietTime(now, options = {}) {
  const ms = toTimestamp(now)
  if (ms === null) return true
  const resolved = resolveRecapOptions(options)
  const start = resolved.quietStartHour
  const end = resolved.quietEndHour
  if (start === end) return false
  const hour = hourInTimeZone(ms, resolved.timezone)
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}

/**
 * 是否到回顾时间。只算「已开启 + 间隔」，不判断安静时段（由调用方用 isQuietTime 单独判断）。
 * 支持两种调用形式：
 *   isRecapDue({ now, lastRecapAt, enabled, intervalDays, ... })
 *   isRecapDue(now, lastRecapAt, { enabled, intervalDays, ... })
 * enabled 只有严格 true 才算开启；缺省即 RECAP_DEFAULTS.enabled(false) → disabled。
 * 返回 { due, reason }：
 *   'disabled'     未开启（opt-in，默认）
 *   'invalid_now'  now 无法解析 → 不到期（安全）
 *   'never'        从未回顾（lastRecapAt 为空 / 0 / 负）→ 到期
 *   'invalid_last' lastRecapAt 无法解析 → 按从未回顾处理（到期，自愈一次后即可恢复）
 *   'clock_skew'   now 早于 lastRecapAt → 不到期
 *   'due'          now - lastRecapAt >= intervalDays 天（恰好等于也算到期）
 *   'not_due'      间隔未到
 */
export function isRecapDue(nowOrInput, lastRecapAtArg, optionsArg) {
  let input = null
  if (nowOrInput && typeof nowOrInput === 'object' && !(nowOrInput instanceof Date) && !Array.isArray(nowOrInput)) {
    input = nowOrInput
  } else {
    const extra = optionsArg && typeof optionsArg === 'object' ? optionsArg : {}
    input = { ...extra, now: nowOrInput, lastRecapAt: lastRecapAtArg }
  }
  const resolved = resolveRecapOptions(input)
  if (!resolved.enabled) return { due: false, reason: 'disabled' }
  const now = toTimestamp(input.now)
  if (now === null) return { due: false, reason: 'invalid_now' }
  const rawLast = input.lastRecapAt
  if (rawLast === undefined || rawLast === null || rawLast === '') return { due: true, reason: 'never' }
  const last = toTimestamp(rawLast)
  if (last === null) return { due: true, reason: 'invalid_last' }
  if (last <= 0) return { due: true, reason: 'never' }
  if (now < last) return { due: false, reason: 'clock_skew' }
  const intervalMs = resolved.intervalDays * DAY_MS
  if (now - last >= intervalMs) return { due: true, reason: 'due' }
  return { due: false, reason: 'not_due' }
}

function emptyTypeCounts() {
  return { semantic: 0, episodic: 0, procedural: 0, total: 0 }
}

function topicOf(record) {
  const raw = typeof record.topic_id === 'string' ? record.topic_id.trim() : ''
  return raw || FALLBACK_TOPIC
}

function maxTimestamp(a, b) {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

function toCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/** 列表条目只带回顾需要的字段；不复制 source_refs / facets / keywords 等无关或敏感内容。 */
function baseItem(record, summaryChars) {
  const rawSummary = cleanText(record.summary)
  const summary = truncateText(rawSummary, summaryChars)
  return {
    id: cleanText(record.id) || null,
    summary,
    summaryTruncated: Array.from(rawSummary).length > summaryChars,
    memoryType: deriveMemoryType(record),
    topicId: topicOf(record),
    status: typeof record.status === 'string' && record.status ? record.status : 'valid',
  }
}

function compareTimeDesc(a, b) {
  if (b.at !== a.at) return b.at - a.at
  const idA = a.item.id ?? ''
  const idB = b.item.id ?? ''
  if (idA !== idB) return idA < idB ? -1 : 1
  return 0
}

/** 归档只做计数（不读 text/summary 等任何正文字段），用于统计期间对话与连续性写入次数。 */
function summarizeArchive(archive, sinceMs, untilMs) {
  if (!Array.isArray(archive)) return { provided: false, turns: 0, continuityUpdates: 0 }
  let turns = 0
  let continuityUpdates = 0
  for (const entry of archive) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const at = toTimestamp(entry.at)
    if (at === null || at < sinceMs || at > untilMs) continue
    if (entry.kind === 'turn') turns += 1
    else if (entry.kind === 'continuity_state') continuityUpdates += 1
  }
  return { provided: true, turns, continuityUpdates }
}

function formatCardLine(card, timeZone, atMs, atLabel) {
  const safe = card && typeof card === 'object' ? card : {}
  const summary = cleanText(safe.summary) || '（摘要缺失）'
  const label = TYPE_LABELS[safe.memoryType] || TYPE_LABELS.semantic
  const topic = cleanText(safe.topicId)
  const meta = [label]
  if (topic) meta.push(`主题 ${topic}`)
  if (atMs !== null && atMs !== undefined && atLabel) meta.push(`${formatMonthDay(atMs, timeZone)} ${atLabel}`)
  return `- ${summary}（${meta.join(' · ')}）`
}

/**
 * 组装回顾文本（未截断）。只使用报告里的摘要字段、主题、类型、连续性预览与计数，
 * 不使用 basePersonaPreview（人格全文不进回顾文本），也不触碰任何原文。
 */
function composeRecapText(recap, resolved) {
  const timeZone = resolved.timezone
  const period = recap.period && typeof recap.period === 'object' ? recap.period : {}
  const counts = recap.counts && typeof recap.counts === 'object' ? recap.counts : {}
  const newCards = Array.isArray(recap.newCards) ? recap.newCards : []
  const updatedCards = Array.isArray(recap.updatedCards) ? recap.updatedCards : []
  const supersededCards = Array.isArray(recap.supersededCards) ? recap.supersededCards : []
  const topics = Array.isArray(recap.topics) ? recap.topics : []
  const periodTypes = recap.periodTypes && typeof recap.periodTypes === 'object' ? recap.periodTypes : {}
  const continuity = recap.continuity && typeof recap.continuity === 'object' ? recap.continuity : {}
  const newTotal = toCount(counts.newCards)
  const updatedTotal = toCount(counts.updatedCards)
  const supersededTotal = toCount(counts.supersededCards)
  const changedTopics = toCount(counts.changedTopics)
  const changedInPeriod = continuity.changedInPeriod === true
  const hasAnyChange = newTotal + updatedTotal + supersededTotal > 0 || changedInPeriod

  const sinceMs = toTimestamp(period.since)
  const untilMs = toTimestamp(period.until)
  const sinceText = sinceMs === null ? '未知' : formatDate(sinceMs, timeZone)
  const untilText = untilMs === null ? '未知' : formatDate(untilMs, timeZone)

  const lines = []
  lines.push(`🌱 成长回顾｜${sinceText} 至 ${untilText}（${timeZone}）`)
  lines.push('')

  if (newTotal + updatedTotal + supersededTotal === 0) {
    lines.push('这一期没有新增、更新或更正的记忆。')
  } else {
    lines.push(`本期记忆：新增 ${newTotal} 条，更新 ${updatedTotal} 条，更正 ${supersededTotal} 条。`)
  }

  // 先放概览（主题 / 类型 / 连续性），再列条目：超长截断尾部时，概览信息始终保留在文本里。
  if (changedTopics > 0) {
    if (topics.length === 0) {
      lines.push(`本期主题：共 ${changedTopics} 个（未展开）。`)
    } else {
      const topicText = topics.map((topic) => `${cleanText(topic && topic.topicId) || FALLBACK_TOPIC} ×${toCount(topic && topic.count)}`).join('、')
      const more = changedTopics > topics.length ? ` 等共 ${changedTopics} 个主题` : ''
      lines.push(`本期主题：${topicText}${more}。`)
    }
  }

  const typeParts = TYPE_KEYS.filter((key) => toCount(periodTypes[key]) > 0).map(
    (key) => `${TYPE_LABELS[key] || key} ${toCount(periodTypes[key])} 条`,
  )
  if (typeParts.length > 0) lines.push(`本期新增与更新的类型：${typeParts.join('、')}。`)

  if (continuity.present !== true) {
    lines.push('连续性：尚未建立连续性状态。')
  } else {
    const versionText = continuity.stateVersion === null || continuity.stateVersion === undefined ? '' : `第 ${continuity.stateVersion} 版`
    if (changedInPeriod) {
      const updates = recap.archive && recap.archive.provided === true ? toCount(recap.archive.continuityUpdates) : 0
      const notes = []
      if (versionText) notes.push(versionText)
      if (updates > 0) notes.push(`期间写入 ${updates} 次`)
      const stateText = cleanText(continuity.currentStatePreview)
      lines.push(`连续性：相处状态在期间有更新${notes.length > 0 ? `（${notes.join('，')}）` : ''}${stateText ? `。现在的状态：${stateText}` : '。'}`)
    } else {
      lines.push(`连续性：本期没有变化${versionText ? `（${versionText}）` : ''}。`)
    }
  }

  if (newCards.length > 0) {
    lines.push('', '新增的记忆')
    for (const card of newCards) lines.push(formatCardLine(card, timeZone, null, ''))
  }
  const omittedNew = Math.max(0, newTotal - newCards.length)
  if (omittedNew > 0) lines.push(`- …另有 ${omittedNew} 条新增未列出。`)

  if (updatedCards.length > 0) {
    lines.push('', '更新的记忆')
    for (const card of updatedCards) {
      const ms = toTimestamp(card && card.activityAt)
      lines.push(formatCardLine(card, timeZone, ms, '更新'))
    }
  }

  if (supersededCards.length > 0) {
    lines.push('', '更正的记忆（旧版本已退场）')
    for (const card of supersededCards) {
      const ms = toTimestamp(card && card.supersededAt)
      lines.push(formatCardLine(card, timeZone, ms, '更正'))
    }
  }

  const omittedUpdated = Math.max(0, updatedTotal - updatedCards.length)
  const omittedSuperseded = Math.max(0, supersededTotal - supersededCards.length)
  if (omittedUpdated > 0 || omittedSuperseded > 0) {
    const parts = []
    if (omittedUpdated > 0) parts.push(`${omittedUpdated} 条更新`)
    if (omittedSuperseded > 0) parts.push(`${omittedSuperseded} 条更正`)
    lines.push(`- …另有 ${parts.join('、')}未列出。`)
  }

  if (!hasAnyChange) {
    lines.push('', '平常的日子也值得被记住。下次再一起看看。')
  } else {
    lines.push('', '以上只是记忆卡摘要的整理，原始对话仍留在归档里；若有偏差，随时可以更正或删除。')
  }

  return lines.join('\n')
}

/** 按码点限制长度：超长时优先在靠后的换行边界截断并加 '…'，否则直接截断并加 '…'。 */
function fitText(text, maxChars) {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  const head = chars.slice(0, Math.max(0, maxChars - 1)).join('')
  const cut = head.lastIndexOf('\n')
  if (cut >= Math.floor((maxChars - 1) * 0.6)) return `${head.slice(0, cut)}…`
  return `${head}…`
}

/**
 * 由报告渲染中文回顾文本。默认沿用报告里的 renderOptions（所以 renderRecapText(report) 与 report.text 一致），
 * options 可覆盖 maxTextChars / timezone 等；非法值走默认/清洗规则。入参不是对象时返回空串。
 */
export function renderRecapText(recap, options = {}) {
  if (!recap || typeof recap !== 'object') return ''
  const base = recap.renderOptions && typeof recap.renderOptions === 'object' ? recap.renderOptions : {}
  const override = options && typeof options === 'object' ? options : {}
  const resolved = resolveRecapOptions({ ...base, ...override })
  return fitText(composeRecapText(recap, resolved), resolved.maxTextChars)
}

/**
 * 生成成长回顾报告。只读：不修改 records / continuity / archive / options，不读写磁盘，不调用时钟。
 * 传入的 now 必填（毫秒时间戳、Date 或 ISO 字符串）；since 缺省或晚于 now 时回退为 now - intervalDays 天。
 * records 可为数组或 Map（取 values）；无效条目被跳过。continuity 通常是 store.state.entity。
 * archive 可选，仅用于计数；不传也不影响卡片与连续性回顾。
 */
export function buildRecap(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const settings = resolveRecapOptions(source.options && typeof source.options === 'object' ? source.options : {})
  const nowMs = toTimestamp(source.now)
  if (nowMs === null) throw new TypeError('buildRecap 需要一个有效的 now（毫秒时间戳、Date 或 ISO 字符串）。')
  let sinceMs = toTimestamp(source.since)
  if (sinceMs === null || sinceMs > nowMs) sinceMs = nowMs - settings.intervalDays * DAY_MS
  const inWindow = (ms) => ms !== null && ms >= sinceMs && ms <= nowMs

  const rawRecords = Array.isArray(source.records)
    ? source.records
    : source.records instanceof Map
      ? [...source.records.values()]
      : []
  const records = []
  for (const raw of rawRecords) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) records.push(raw)
  }

  const newEntries = []
  const updatedEntries = []
  const supersededEntries = []
  const activeTypes = emptyTypeCounts()
  const activeTopics = new Set()
  let activeCards = 0

  for (const record of records) {
    const isSuperseded = record.status === 'superseded'
    const topicId = topicOf(record)
    if (!isSuperseded) {
      activeCards += 1
      activeTopics.add(topicId)
      const type = deriveMemoryType(record)
      activeTypes[type] = (activeTypes[type] ?? 0) + 1
      activeTypes.total += 1
    }

    if (isSuperseded) {
      // 先判更正：superseded_at 缺失时退回 valid_to（supersede 时写入的生效终点），都没有则不归入本期。
      const supersededMs = toTimestamp(record.superseded_at) ?? toTimestamp(record.valid_to)
      if (inWindow(supersededMs)) {
        supersededEntries.push({
          at: supersededMs,
          item: {
            ...baseItem(record, settings.summaryChars),
            createdAt: isoOrNull(toTimestamp(record.created_at)),
            supersededAt: new Date(supersededMs).toISOString(),
            supersededBy: cleanText(record.superseded_by) || null,
          },
        })
      }
      continue
    }

    const createdMs = toTimestamp(record.created_at)
    if (inWindow(createdMs)) {
      newEntries.push({
        at: createdMs,
        item: {
          ...baseItem(record, settings.summaryChars),
          createdAt: new Date(createdMs).toISOString(),
        },
      })
      continue
    }

    // 旧卡的「更新」：last_user_mention_at 或 valid_from 落在期间内，取二者较晚者作为 activityAt。
    const mentionMs = toTimestamp(record.last_user_mention_at)
    const validFromMs = toTimestamp(record.valid_from)
    const activityMs = maxTimestamp(mentionMs, validFromMs)
    if (inWindow(activityMs)) {
      updatedEntries.push({
        at: activityMs,
        item: {
          ...baseItem(record, settings.summaryChars),
          createdAt: isoOrNull(createdMs),
          activityAt: new Date(activityMs).toISOString(),
          lastUserMentionAt: isoOrNull(mentionMs),
          validFrom: isoOrNull(validFromMs),
        },
      })
    }
  }

  const newFull = [...newEntries].sort(compareTimeDesc)
  const updatedFull = [...updatedEntries].sort(compareTimeDesc)
  const supersededFull = [...supersededEntries].sort(compareTimeDesc)

  // maxChanges 是「更新 + 更正」合计上限：两类合并后按变动时间由新到旧取，再拆回两个列表。
  const changePool = [
    ...updatedFull.map((entry) => ({ at: entry.at, item: entry.item, kind: 'updated' })),
    ...supersededFull.map((entry) => ({ at: entry.at, item: entry.item, kind: 'superseded' })),
  ].sort((a, b) => {
    if (b.at !== a.at) return b.at - a.at
    if (a.kind !== b.kind) return a.kind === 'updated' ? -1 : 1
    const idA = a.item.id ?? ''
    const idB = b.item.id ?? ''
    if (idA !== idB) return idA < idB ? -1 : 1
    return 0
  })
  const pickedChanges = changePool.slice(0, settings.maxChanges)
  const updatedCards = pickedChanges.filter((entry) => entry.kind === 'updated').map((entry) => entry.item)
  const supersededCards = pickedChanges.filter((entry) => entry.kind === 'superseded').map((entry) => entry.item)

  // 主题与本期类型分布都基于截断前的完整本期集合。
  const topicMap = new Map()
  const periodTypes = emptyTypeCounts()
  const bumpTopic = (entry, key) => {
    const topicId = entry.item.topicId
    let row = topicMap.get(topicId)
    if (!row) {
      row = { topicId, count: 0, newCount: 0, updatedCount: 0, supersededCount: 0 }
      topicMap.set(topicId, row)
    }
    row.count += 1
    row[key] += 1
  }
  for (const entry of newFull) {
    bumpTopic(entry, 'newCount')
    periodTypes[entry.item.memoryType] = (periodTypes[entry.item.memoryType] ?? 0) + 1
    periodTypes.total += 1
  }
  for (const entry of updatedFull) {
    bumpTopic(entry, 'updatedCount')
    periodTypes[entry.item.memoryType] = (periodTypes[entry.item.memoryType] ?? 0) + 1
    periodTypes.total += 1
  }
  for (const entry of supersededFull) bumpTopic(entry, 'supersededCount')

  const allTopics = [...topicMap.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    if (a.topicId === b.topicId) return 0
    return a.topicId < b.topicId ? -1 : 1
  })
  const topics = allTopics.slice(0, settings.maxTopics)

  // 连续性：只读取 entity 的当前快照，updated_at 落在期间内（或 archive 有 continuity_state 写入）即视为本期有变化。
  const continuitySource = source.continuity && typeof source.continuity === 'object' && !Array.isArray(source.continuity) ? source.continuity : null
  const archiveInfo = summarizeArchive(source.archive, sinceMs, nowMs)
  const continuityUpdatedMs = continuitySource ? toTimestamp(continuitySource.updated_at) : null
  const continuityChanged = inWindow(continuityUpdatedMs) || (archiveInfo.provided && archiveInfo.continuityUpdates > 0)
  const basePersonaText = continuitySource ? cleanText(continuitySource.base_persona) : ''
  const currentStateText = continuitySource ? cleanText(continuitySource.current_state) : ''
  const rawVersion = continuitySource ? Number(continuitySource.state_version) : NaN
  const continuity = {
    present: continuitySource !== null,
    stateVersion: Number.isFinite(rawVersion) ? rawVersion : null,
    updatedAt: isoOrNull(continuityUpdatedMs),
    changedInPeriod: continuityChanged,
    hasBasePersona: basePersonaText.length > 0,
    hasCurrentState: currentStateText.length > 0,
    basePersonaPreview: truncateText(basePersonaText, settings.summaryChars),
    currentStatePreview: truncateText(currentStateText, settings.summaryChars),
  }

  const newCards = newFull.slice(0, settings.maxItems).map((entry) => entry.item)
  const counts = {
    newCards: newFull.length,
    updatedCards: updatedFull.length,
    supersededCards: supersededFull.length,
    periodCards: newFull.length + updatedFull.length + supersededFull.length,
    records: records.length,
    activeCards,
    activeTopics: activeTopics.size,
    changedTopics: allTopics.length,
  }

  const report = {
    period: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(nowMs).toISOString(),
      intervalDays: settings.intervalDays,
    },
    renderOptions: {
      timezone: settings.timezone,
      maxTextChars: settings.maxTextChars,
      summaryChars: settings.summaryChars,
      maxTopics: settings.maxTopics,
    },
    counts,
    types: activeTypes,
    periodTypes,
    newCards,
    updatedCards,
    supersededCards,
    topics,
    continuity,
    archive: archiveInfo,
    truncated: {
      newCards: newCards.length < newFull.length,
      updatedCards: updatedCards.length < updatedFull.length,
      supersededCards: supersededCards.length < supersededFull.length,
      topics: topics.length < allTopics.length,
      text: false,
    },
    text: '',
  }
  const composed = composeRecapText(report, settings)
  report.text = fitText(composed, settings.maxTextChars)
  report.truncated.text = Array.from(composed).length > settings.maxTextChars
  return report
}
