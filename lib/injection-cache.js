/**
 * 注入前缀缓存友好性审计（纯分析模块）：量化「陪伴记忆快照」注入文本中
 * 稳定前缀 / 易变尾部 / 跨轮次公共前缀，并检查易变内容是否跑到稳定内容前面。
 *
 * 定位：纯函数、零 IO、零 LLM、零时钟，不修改任何入参；只做字符串分析。
 * 不 import lib/render.js：按 renderSnapshotText 当前输出格式解析。render.js 的格式一旦变化，
 * 需要同步本模块与 tests/injection-cache.test.mjs（测试直接调用 renderSnapshotText，可发现格式漂移）。
 *
 * 当前真实渲染格式（lib/render.js 的 renderSnapshotText）：
 *   【陪伴记忆快照】估算预算 1600 tokens（estimated）：固定 160 / 活跃（含连续性）960 / 召回 480，互不借用。
 *   ■ 连续性状态（不参加事件排序）
 *   基础人格：...
 *   当前相处状态：...
 *   ■ 固定事实
 *   - [id] ...
 *   ■ 活跃记忆
 *   - [id] ...
 *   ■ 快照统计（v1｜连续性 12/960 tokens｜固定 1 条、20/160 tokens｜活跃 1 条、40/960 tokens｜召回 1 条、20/480 tokens｜合计 80/1600 tokens｜estimated）
 *   ■ 本线索召回（状态 matched，线索「...」）   ← 有召回（最后一段）
 *   - [id] ...
 *   ■ 本线索召回                              ← 无召回
 *   （空）
 *   （本轮无召回。冷库未打开：只有用户给出线索时才调用 memory_recall。）
 *
 * 解析约定：
 *   - 标题行 = 行首（允许前导空白）为「■」（其后可有空白）或「【...】」的行；正文行以「- 」「基础人格：」
 *     「当前相处状态：」「（」「⚠ 」等开头，不会被误判。行首恰好形如标题的记忆正文会被当作新段边界，
 *     当前 renderRecordLine 输出为「- [id] ...」，不会触发。
 *   - 易变尾部 = 第一个「快照统计」或「本线索召回」标题行（含该行）到文本末尾；
 *     旧格式没有统计段时从第一个「本线索召回」起算；两者都没有时按「无易变内容」处理。
 *   - 段的 name = 标题去掉第一个全角/半角括号及之后内容并 trim，再去掉末尾的省略号
 *     （如「连续性状态（不参加事件排序）」→「连续性状态」，「本线索召回…」→「本线索召回」）；
 *     label = 完整标题（■ 行的预算括号保留；【】行只取括号内文字）。
 *   - chars 一律是 UTF-16 码元数（与 String.length、start/end 一致）。
 *
 * API 摘要：
 *   RECALL_SECTION_NAME = '本线索召回'
 *   STATS_SECTION_NAME = '快照统计'
 *   estimateInjectionTokens(text) -> number
 *     与 lib/engine.js 的 estimateTokens 同一套保守估算（CJK 1 字 1 token，拉丁数字与其他字符 4 字符 1 token，
 *     向上取整）；本模块内联一份以保持零依赖，tests 断言与 engine.estimateTokens 一致。
 *     也可通过 options.estimateTokens 传入自定义估算器（commonPrefixStats / auditInjectionCache 均支持）。
 *   fingerprint(text) / snapshotFingerprint(text) -> string
 *     确定性短哈希：FNV-1a 32-bit，8 位小写十六进制；null/undefined 按空串处理，其余非字符串 String() 后计算。
 *   splitStableVolatile(text) -> {stable, volatile, splitAt}
 *     恒有 stable + volatile === text 且 splitAt === stable.length。易变尾部从第一个「快照统计」或「本线索召回」
 *     标题行行首开始（含标题行与其后全部内容）；找不到标题时 stable = 全文、volatile = ''、splitAt = text.length；
 *     空输入返回三个空值。
 *   splitSnapshotSections(text) -> Array<{name, label, text, start, end}>
 *     按标题行切段；text 为标题行开始到下一标题行（或文末）的原文，start/end 为 UTF-16 偏移（end 开区间）；
 *     sections.map(s => s.text).join('') === text。首标题之前的内容（若有）作为 name='前言' 的段；
 *     完全没有标题时整篇作为「前言」一段；空串返回 []。
 *   longestCommonPrefix(a, b) -> string
 *     按 Unicode 码点比较的最长公共前缀，不会从代理对中间截断；非字符串按空串或 String() 处理。
 *   commonPrefixStats(samples, options?) -> {ok, count, commonPrefix, commonPrefixChars, commonPrefixTokens,
 *     shortestChars, longestChars, avgChars, commonPrefixRatio, allIdentical}
 *     samples 可为字符串数组或 {label, text} 数组；options.estimateTokens 可覆盖默认估算器。
 *     commonPrefix = 所有样本的公共前缀；commonPrefixRatio = commonPrefixChars / 最短样本字符数（最短为 0 时记 0）。
 *     空数组：ok=false，其余安全返回 0/''/false；单个样本：ok=true，公共前缀即全文。
 *   auditInjectionCache(samples, options?) -> {
 *     ok, reason?, count,
 *     samples: [{label, chars, tokens, stableChars, stableTokens, volatileChars, volatileTokens,
 *       stableRatio, fingerprint, stableFingerprint, volatileFingerprint, volatileAtEnd, hasRecallSection}],
 *     commonPrefix, commonPrefixChars, commonPrefixTokens, commonPrefixRatio, shortestChars, longestChars,
 *     avgStableRatio, stableFingerprint, stablePrefixIntact, volatileAtEnd, findings, suggestions }
 *     - 至少 2 个样本且至少一个非空文本才 ok=true。样本不足 → ok=false, reason='insufficient-samples'，
 *       其余字段安全返回（commonPrefix 为空、计数为 0）；全部为空 → ok=false, reason='empty-samples'。
 *     - stablePrefixIntact：所有样本的 stable 完全一致且非空（「快照统计」/「本线索召回」之前的纯内容区跨轮次可复用）。
 *     - volatileAtEnd：所有样本中「本线索召回」段至多一个且是最后一个段；若有「快照统计」段则至多一个且紧邻召回段之前
 *       （易变内容没有跑到稳定内容前面，召回仍保持最后一段）。
 *     - stableRatio = stableChars / chars（chars 为 0 时记 0）。
 *     - findings: [{level: 'info' | 'warn' | 'issue', code, message}]；suggestions: string[]。
 *       主要 code：common-prefix / stable-prefix-intact / stable-prefix-drift / stable-section-drift /
 *       stable-section-layout-drift / empty-stable-prefix / stable-prefix-missing / volatile-at-end /
 *       volatile-not-at-end / recall-section-missing / identical-samples / insufficient-samples / empty-samples。
 *     - 只读入参，不修改 samples / options，返回的 samples 是新对象、新数组。
 *
 * 给 lead 的集成建议：
 *   1. 不建议放进每轮 systemPrompt.context 的热路径：渲染时只有一个样本，无法比较跨轮；审计是给开发/CI/诊断用的。
 *   2. 低风险接法：保留 scripts/cache-audit.mjs 作为手工/CI 基准（node scripts/cache-audit.mjs，纯合成数据、
 *      临时目录、自清理）；需要自动化时在 selfcheck 或 npm test 追加一行 node tests/injection-cache.test.mjs 与
 *      node scripts/cache-audit.mjs。
 *   3. 如需暴露给用户/模型：作为独立只读诊断工具或 checkup 的一个字段，只返回摘要（stablePrefixIntact、volatileAtEnd、
 *      commonPrefixChars/Tokens、stableRatio、findings 的 code）；不要把 commonPrefix 原文或整篇样本塞回上下文。
 *   4. 真实线上只有一轮文本时，可只保留最近 2~3 次注入文本（仅内存、不入归档），再调用本模块；不要离线扫描真实数据目录。
 *   5. 已落地的格式优化：内容区标题不再带版本号 / 条数 / token 数；这些易变数字统一放进紧邻召回段之前的
 *      「快照统计」段，召回段保持在最后。状态内容不变而只有版本号 / 条数 / 统计变化时，内容区前缀不再被截断；
 *      连续性文本本身变化时，公共前缀止于最早变化的那一段。
 *   6. 不要把本模块 import 进 lib/render.js（渲染热路径无需自审）；放在 tools / checkup / scripts 层即可，避免循环依赖。
 *
 * 未决问题：
 *   - 「本线索召回」之后是否允许追加内容（当前 volatileAtEnd 要求召回段必须是最后一段；统计段请放在它之前）；
 *   - 是否需要在 checkup / status 工具里返回审计摘要（本模块默认只给脚本与测试用）。
 */

/** 易变段（本线索召回）的标题名；splitStableVolatile 与 splitSnapshotSections 共用。 */
export const RECALL_SECTION_NAME = '本线索召回'
/** 易变段（快照统计）的标题名；紧邻召回段之前，集中放版本号 / 条数 / 预算用量。 */
export const STATS_SECTION_NAME = '快照统计'

const VOLATILE_SECTION_NAMES = new Set([RECALL_SECTION_NAME, STATS_SECTION_NAME])

const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
const LATIN_PATTERN = /[A-Za-z0-9]/
const PREAMBLE_NAME = '前言'

/** null/undefined → ''；字符串原样；其他类型 String()。所有公开函数都经它收口，保证不抛错。 */
function toText(value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return String(value)
}

/**
 * 保守 token 估算，与 lib/engine.js 的 estimateTokens 逐字一致（CJK 1 字 1 token；
 * 拉丁数字与其他字符 4 字符 1 token；向上取整）。内联一份是为了本模块零依赖。
 */
export function estimateInjectionTokens(text) {
  if (!text) return 0
  let cjk = 0
  let latin = 0
  let other = 0
  for (const ch of String(text)) {
    if (CJK_PATTERN.test(ch)) cjk += 1
    else if (LATIN_PATTERN.test(ch)) latin += 1
    else other += 1
  }
  return Math.ceil(cjk + latin / 4 + other / 4)
}

/**
 * 确定性短哈希：FNV-1a 32-bit（按 UTF-16 码元），返回 8 位小写十六进制。
 * 只用于比较同一进程/跨进程的文本是否相同，不做安全用途。
 */
export function fingerprint(text) {
  const source = toText(text)
  let hash = 0x811c9dc5
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** snapshotFingerprint 是 fingerprint 的别名，便于调用方按语义取用。 */
export const snapshotFingerprint = fingerprint

/** 逐行扫描，返回 {start, end, content}；content 去掉行尾 \r，start/end 为原始偏移（end 指向换行符或文末）。 */
function* lineSpans(text) {
  let start = 0
  while (start <= text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline
    let contentEnd = end
    if (contentEnd > start && text[contentEnd - 1] === '\r') contentEnd -= 1
    yield { start, end, content: text.slice(start, contentEnd) }
    if (newline === -1) break
    start = newline + 1
  }
}

/** 标题行的 name：去掉第一个全角/半角括号及之后内容，再去掉末尾省略号。 */
function baseSectionName(label) {
  const cut = label.search(/[（(]/)
  const head = (cut === -1 ? label : label.slice(0, cut)).trim()
  return head.replace(/[…\.]+$/u, '').trim()
}

/** 识别标题行：行首（允许前导空白）为「■ 」或「【...】」。返回 {label, name} 或 null。 */
function parseHeadingLine(content) {
  const trimmed = content.replace(/^\s+/, '')
  if (!trimmed) return null
  const mark = trimmed[0]
  let label = ''
  if (mark === '■') {
    label = trimmed.slice(1).trim()
  } else if (mark === '【') {
    const close = trimmed.indexOf('】')
    if (close <= 1) return null
    label = trimmed.slice(1, close).trim()
  } else {
    return null
  }
  if (!label) return null
  return { label, name: baseSectionName(label) }
}

/** 该行是否为易变段标题行（「快照统计」或「本线索召回」，支持「■ …」「【…】…」两种前缀）。 */
function isVolatileHeadingLine(content) {
  const heading = parseHeadingLine(content)
  return Boolean(heading && VOLATILE_SECTION_NAMES.has(heading.name))
}

/**
 * 把注入文本切成「稳定前缀 + 易变尾部」。
 * 易变尾部从第一个「快照统计」或「本线索召回」标题行行首开始（含标题行与其后所有内容）；
 * 没有该标题行时视为无易变内容：stable = 全文、volatile = ''、splitAt = text.length。
 * 恒有 stable + volatile === text。不修改入参。
 */
export function splitStableVolatile(text) {
  const source = toText(text)
  if (!source) return { stable: '', volatile: '', splitAt: 0 }
  for (const line of lineSpans(source)) {
    if (isVolatileHeadingLine(line.content)) {
      return {
        stable: source.slice(0, line.start),
        volatile: source.slice(line.start),
        splitAt: line.start,
      }
    }
  }
  return { stable: source, volatile: '', splitAt: source.length }
}

/**
 * 把注入文本按标题行分成段。返回 [{name, label, text, start, end}]。
 * - 标题行：行首（允许前导空白）为「■ …」或「【…】…」的行；段 text 从标题行行首到下一标题行行首（或文末）。
 * - 首标题之前的内容（若有）作为 name='前言' 的段；完全没有标题时整篇作为「前言」一段；空串返回 []。
 * - 各段 text 依次拼接等于原文（start/end 为 UTF-16 偏移，end 开区间）。
 */
export function splitSnapshotSections(text) {
  const source = toText(text)
  if (!source) return []
  const headings = []
  for (const line of lineSpans(source)) {
    const heading = parseHeadingLine(line.content)
    if (heading) headings.push({ ...heading, start: line.start })
  }
  const sections = []
  if (headings.length === 0) {
    sections.push({ name: PREAMBLE_NAME, label: PREAMBLE_NAME, text: source, start: 0, end: source.length })
    return sections
  }
  if (headings[0].start > 0) {
    sections.push({
      name: PREAMBLE_NAME,
      label: PREAMBLE_NAME,
      text: source.slice(0, headings[0].start),
      start: 0,
      end: headings[0].start,
    })
  }
  for (let index = 0; index < headings.length; index += 1) {
    const start = headings[index].start
    const end = index + 1 < headings.length ? headings[index + 1].start : source.length
    sections.push({
      name: headings[index].name,
      label: headings[index].label,
      text: source.slice(start, end),
      start,
      end,
    })
  }
  return sections
}

/**
 * 两个字符串的最长公共前缀（按 Unicode 码点比较，返回字符串）。
 * 非字符串按 toText 规则收口；空输入返回 ''。
 */
export function longestCommonPrefix(a, b) {
  const left = Array.from(toText(a))
  const right = Array.from(toText(b))
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) index += 1
  return left.slice(0, index).join('')
}

/** 样本统一成 {label, text} 新对象：支持字符串数组与 {label, text} 数组；不修改入参。 */
function normalizeSamples(samples) {
  let raw = []
  if (Array.isArray(samples)) raw = samples
  else if (typeof samples === 'string' || (samples && typeof samples === 'object')) raw = [samples]
  const list = []
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    const fallback = `sample-${index + 1}`
    if (typeof item === 'string') {
      list.push({ label: fallback, text: item })
      continue
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const label = typeof item.label === 'string' && item.label.trim() ? item.label : fallback
      list.push({ label, text: toText(item.text) })
      continue
    }
    list.push({ label: fallback, text: toText(item) })
  }
  return list
}

/** 取估算器：options.estimateTokens 为函数则用，否则用内联的保守估算。 */
function pickEstimator(options) {
  return options && typeof options.estimateTokens === 'function' ? options.estimateTokens : estimateInjectionTokens
}

/**
 * 跨样本公共前缀统计。
 * 返回 {ok, count, commonPrefix, commonPrefixChars, commonPrefixTokens, shortestChars, longestChars,
 *       avgChars, commonPrefixRatio, allIdentical}。
 * samples 支持字符串数组或 {label, text} 数组；空数组 ok=false；单样本 ok=true 且公共前缀为全文。
 * options.estimateTokens 可覆盖默认估算器；不修改入参。
 */
export function commonPrefixStats(samples, options = {}) {
  const estimate = pickEstimator(options)
  const list = normalizeSamples(samples)
  if (list.length === 0) {
    return {
      ok: false,
      count: 0,
      commonPrefix: '',
      commonPrefixChars: 0,
      commonPrefixTokens: 0,
      shortestChars: 0,
      longestChars: 0,
      avgChars: 0,
      commonPrefixRatio: 0,
      allIdentical: false,
    }
  }
  let prefix = list[0].text
  for (let index = 1; index < list.length; index += 1) {
    prefix = longestCommonPrefix(prefix, list[index].text)
    if (prefix.length === 0) break
  }
  const lengths = list.map((sample) => sample.text.length)
  const shortestChars = Math.min(...lengths)
  const longestChars = Math.max(...lengths)
  const totalChars = lengths.reduce((sum, value) => sum + value, 0)
  return {
    ok: true,
    count: list.length,
    commonPrefix: prefix,
    commonPrefixChars: prefix.length,
    commonPrefixTokens: estimate(prefix),
    shortestChars,
    longestChars,
    avgChars: totalChars / list.length,
    commonPrefixRatio: shortestChars > 0 ? prefix.length / shortestChars : 0,
    allIdentical: list.every((sample) => sample.text === list[0].text),
  }
}

/** 单个样本的完整分析（内部结构，含 stable/volatile 原文与 sections，不直接外泄）。 */
function analyzeSample(sample, estimate) {
  const text = sample.text
  const parts = splitStableVolatile(text)
  const sections = splitSnapshotSections(text)
  const recallSections = sections.filter((section) => section.name === RECALL_SECTION_NAME)
  const statsSections = sections.filter((section) => section.name === STATS_SECTION_NAME)
  const hasRecallSection = recallSections.length > 0
  // 召回段至多一个且是最后一段；统计段至多一个，且若有召回段则必须紧邻在它之前。
  const recallAtEnd =
    recallSections.length <= 1 && (recallSections.length === 0 || recallSections[0].end === text.length)
  const statsBeforeRecall =
    statsSections.length <= 1 &&
    (statsSections.length === 0 ||
      (recallSections.length === 1 && statsSections[0].end === recallSections[0].start))
  const volatileAtEnd = recallAtEnd && statsBeforeRecall
  const chars = text.length
  return {
    label: sample.label,
    chars,
    tokens: estimate(text),
    stable: parts.stable,
    volatile: parts.volatile,
    stableChars: parts.stable.length,
    stableTokens: estimate(parts.stable),
    volatileChars: parts.volatile.length,
    volatileTokens: estimate(parts.volatile),
    stableRatio: chars > 0 ? parts.stable.length / chars : 0,
    fingerprint: fingerprint(text),
    stableFingerprint: fingerprint(parts.stable),
    volatileFingerprint: fingerprint(parts.volatile),
    hasRecallSection,
    volatileAtEnd,
    sections,
  }
}

/** 对外样本摘要：只暴露稳定字段，避免调用方依赖内部 sections / 原文。 */
function publicSample(sample) {
  return {
    label: sample.label,
    chars: sample.chars,
    tokens: sample.tokens,
    stableChars: sample.stableChars,
    stableTokens: sample.stableTokens,
    volatileChars: sample.volatileChars,
    volatileTokens: sample.volatileTokens,
    stableRatio: sample.stableRatio,
    fingerprint: sample.fingerprint,
    stableFingerprint: sample.stableFingerprint,
    volatileFingerprint: sample.volatileFingerprint,
    volatileAtEnd: sample.volatileAtEnd,
    hasRecallSection: sample.hasRecallSection,
  }
}

/** 找出稳定段内部跨样本变化的同名段（只统计落在稳定前缀内的段；labels 为与首个样本不同的样本）。 */
function stableSectionDrift(analyzed) {
  const byName = new Map()
  for (const sample of analyzed) {
    for (const section of sample.sections) {
      if (section.start >= sample.stableChars) continue
      let entry = byName.get(section.name)
      if (!entry) {
        entry = { name: section.name, baselineLabel: sample.label, baselineText: section.text, labels: [] }
        byName.set(section.name, entry)
        continue
      }
      if (section.text !== entry.baselineText && !entry.labels.includes(sample.label)) entry.labels.push(sample.label)
    }
  }
  return [...byName.values()].filter((entry) => entry.labels.length > 0)
}

/** 稳定前缀内的段名序列（用于发现新增/删除/重排标题导致的漂移）。 */
function stableSectionLayout(sample) {
  return sample.sections
    .filter((section) => section.start < sample.stableChars)
    .map((section) => section.name)
}

function formatRatio(value) {
  return `${(value * 100).toFixed(1)}%`
}

/**
 * 审计一组跨轮次的注入文本（至少 2 个样本）。
 * 返回 {ok, reason?, count, samples, commonPrefix, commonPrefixChars, commonPrefixTokens, commonPrefixRatio,
 *       shortestChars, longestChars, avgStableRatio, stableFingerprint, stablePrefixIntact, volatileAtEnd,
 *       findings, suggestions}；字段含义见文件头。不修改入参、不读写任何外部状态。
 */
export function auditInjectionCache(samples, options = {}) {
  const estimate = pickEstimator(options)
  const list = normalizeSamples(samples)
  const analyzed = list.map((sample) => analyzeSample(sample, estimate))
  const count = analyzed.length
  const findings = []
  const suggestions = []
  const pushSuggestion = (text) => {
    if (!suggestions.includes(text)) suggestions.push(text)
  }
  const lengths = analyzed.map((sample) => sample.chars)
  const result = {
    ok: false,
    reason: null,
    count,
    samples: analyzed.map(publicSample),
    commonPrefix: '',
    commonPrefixChars: 0,
    commonPrefixTokens: 0,
    commonPrefixRatio: 0,
    shortestChars: lengthOrZero(Math.min, lengths),
    longestChars: lengthOrZero(Math.max, lengths),
    avgStableRatio: count > 0 ? analyzed.reduce((sum, sample) => sum + sample.stableRatio, 0) / count : 0,
    stableFingerprint: null,
    stablePrefixIntact: false,
    volatileAtEnd: false,
    findings,
    suggestions,
  }

  if (count < 2) {
    result.reason = 'insufficient-samples'
    findings.push({
      level: 'issue',
      code: 'insufficient-samples',
      message: `至少需要 2 个样本才能比较跨轮次前缀，当前只有 ${count} 个。`,
    })
    pushSuggestion('传入同一 store 至少两个轮次（如 now 与 now+60s）由 buildSnapshot + renderSnapshotText 生成的注入文本。')
    return result
  }

  const hasAnyText = analyzed.some((sample) => sample.chars > 0)
  const stableTexts = analyzed.map((sample) => sample.stable)
  const allStableSame = stableTexts.every((text) => text === stableTexts[0])
  const stablePrefixIntact = hasAnyText && allStableSame && stableTexts[0].length > 0
  const volatileAtEnd = hasAnyText && analyzed.every((sample) => sample.volatileAtEnd)

  if (!hasAnyText) {
    result.reason = 'empty-samples'
    findings.push({ level: 'issue', code: 'empty-samples', message: '所有样本的注入文本都为空，无法评估前缀缓存。' })
    pushSuggestion('传入由 renderSnapshotText 实际生成的非空注入文本。')
    return result
  }

  result.ok = true
  const stats = commonPrefixStats(list, { estimateTokens: estimate })
  result.commonPrefix = stats.commonPrefix
  result.commonPrefixChars = stats.commonPrefixChars
  result.commonPrefixTokens = stats.commonPrefixTokens
  result.commonPrefixRatio = stats.commonPrefixRatio
  result.shortestChars = stats.shortestChars
  result.longestChars = stats.longestChars
  result.stablePrefixIntact = stablePrefixIntact
  result.volatileAtEnd = volatileAtEnd
  result.stableFingerprint = stablePrefixIntact ? fingerprint(stableTexts[0]) : null

  findings.push({
    level: 'info',
    code: 'common-prefix',
    message: `跨轮次公共前缀 ${stats.commonPrefixChars} 字符（约 ${stats.commonPrefixTokens} tokens），占最短样本的 ${formatRatio(stats.commonPrefixRatio)}。`,
  })

  // 稳定前缀（快照统计 / 召回标题之前的内容区）是否跨轮次一致。
  if (stablePrefixIntact) {
    findings.push({
      level: 'info',
      code: 'stable-prefix-intact',
      message: `稳定前缀跨轮次一致：${stableTexts[0].length} 字符（约 ${estimate(stableTexts[0])} tokens），指纹 ${result.stableFingerprint}。`,
    })
  } else if (stableTexts.every((text) => text.length === 0)) {
    findings.push({
      level: 'issue',
      code: 'empty-stable-prefix',
      message: '所有样本的易变召回段都从第一行开始，没有可复用的稳定前缀。',
    })
    pushSuggestion('在「本线索召回」之前至少保留稳定段（连续性 / 固定事实 / 活跃记忆），不要把召回段放在最前面。')
  } else if (stableTexts.some((text) => text.length === 0)) {
    const labels = analyzed.filter((sample) => sample.stable.length === 0).map((sample) => sample.label)
    findings.push({
      level: 'issue',
      code: 'stable-prefix-missing',
      message: `部分样本没有稳定前缀：${labels.join('、')}。`,
    })
    pushSuggestion('确认每个样本都由完整的快照生成，并且召回段之前存在稳定段。')
  } else {
    const labels = analyzed.filter((sample) => sample.stable !== stableTexts[0]).map((sample) => sample.label)
    findings.push({
      level: 'issue',
      code: 'stable-prefix-drift',
      message: `稳定前缀跨轮次不一致：公共前缀止于第 ${stats.commonPrefixChars} 字符（约 ${stats.commonPrefixTokens} tokens），与样本「${analyzed[0].label}」不同的样本：${labels.join('、')}。`,
    })
    const drift = stableSectionDrift(analyzed)
    if (drift.length > 0) {
      findings.push({
        level: 'issue',
        code: 'stable-section-drift',
        message: `稳定段内部存在跨轮次变化：${drift.map((item) => `${item.name}（与样本「${item.baselineLabel}」不同：${item.labels.join('、')}）`).join('；')}。这些变化会提前截断公共前缀。`,
      })
      pushSuggestion(`让稳定段文本跨轮次保持不变，或把其中会变的内容移入尾部易变段：${drift.map((item) => item.name).join('、')}。`)
    } else {
      pushSuggestion('稳定前缀发生漂移但没有定位到具体段名（可能样本不是标准快照格式或段结构变了）；建议先按 renderSnapshotText 的格式输出再审计。')
    }
    pushSuggestion('把 state_version、条数 / 预算用量、热度等易变数字放进紧邻「本线索召回」之前的「快照统计」段，避免它们变化时截断内容区前缀。')
  }

  // 稳定段的段名序列是否一致（新增 / 删除 / 重排标题也会截断前缀）。
  const layouts = analyzed.map(stableSectionLayout)
  const layoutKeys = layouts.map((names) => names.join('\u0000'))
  if (layoutKeys.some((key) => key !== layoutKeys[0])) {
    const detail = analyzed.map((sample, index) => `${sample.label}: ${layouts[index].join(' > ') || '（无）'}`).join('；')
    findings.push({
      level: 'issue',
      code: 'stable-section-layout-drift',
      message: `稳定段的段名序列跨轮次不一致：${detail}。`,
    })
    pushSuggestion('保持稳定段的段名与顺序固定；新增 / 隐藏段会改变标题行，从而截断公共前缀。')
  }

  // 易变召回段的位置。
  if (volatileAtEnd) {
    findings.push({
      level: 'info',
      code: 'volatile-at-end',
      message: '易变尾部（「快照统计」若有 + 「本线索召回」）位于文本末尾，「本线索召回」保持最后一段，顺序对前缀缓存友好。',
    })
    pushSuggestion('保持「本线索召回」段位于快照最后；统计与调试信息请放进它之前的「快照统计」段，不要追加在召回段之后。')
  } else {
    const labels = analyzed.filter((sample) => !sample.volatileAtEnd).map((sample) => sample.label)
    findings.push({
      level: 'issue',
      code: 'volatile-not-at-end',
      message: `易变尾部位置异常：${labels.join('、')}（召回段不在末尾 / 出现多次，或统计段不在召回段之前 / 出现多次）。`,
    })
    pushSuggestion('确保「本线索召回」是最后一段且唯一；如需「快照统计」，只保留一个并紧邻在召回段之前。')
  }

  // 格式提醒：样本里没有可识别的召回标题行时，易变尾部无法定位，结论要打折扣。
  const missingRecall = analyzed.filter((sample) => !sample.hasRecallSection)
  if (missingRecall.length > 0) {
    findings.push({
      level: 'warn',
      code: 'recall-section-missing',
      message: `未找到「本线索召回」标题行：${missingRecall.map((sample) => sample.label).join('、')}；这些样本按全文稳定处理，结论可能失真。`,
    })
    pushSuggestion('按 renderSnapshotText 的标准格式（「■ 本线索召回…」标题行）渲染后再审计，才能定位易变尾部。')
  }

  // 没有任何变化时无法验证易变尾部。
  if (stats.allIdentical) {
    findings.push({
      level: 'warn',
      code: 'identical-samples',
      message: '所有样本全文完全相同，未观察到跨轮次变化；无法验证易变尾部。',
    })
    pushSuggestion('加入带召回与不带召回的轮次（例如 memory_recall 之后与下一轮无召回），再比较稳定前缀与公共前缀。')
  }

  return result
}

/** 空数组时 Math.min/Max 为 ±Infinity，这里统一折回 0。 */
function lengthOrZero(reducer, lengths) {
  if (lengths.length === 0) return 0
  return reducer(...lengths)
}
