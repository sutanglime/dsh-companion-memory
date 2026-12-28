/**
 * 表达风格适配（语感记忆）核心：归档表达特征统计、偏好旋钮、注入段渲染与画像存储。
 *
 * 设计见 docs/STYLE-PROFILE.md。要点：
 *  - 只调「表达层」（长度/格式/口语度），不改人格层与记忆内容；
 *  - 默认关闭（配置 styleProfile.enabled=false），纯本地、只读归档、不调用模型；
 *  - 画像只存聚合指标与用户可见的偏好旋钮，不存原文；
 *  - 注入段独立预算（默认 240 tokens），位于快照段之后，不影响现有稳定前缀。
 *
 * 本模块不依赖 engine.js，避免循环导入；token 估算与 engine.estimateTokens 同一口径。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { decodeDocument, encodeDocument, isEncryptedEnvelope, isEncryptionError, normalizeEncryptionKey } from './encryption.js'
import path from 'node:path'

export const STYLE_PROFILE_DEFAULTS = Object.freeze({
  enabled: false,
  minSamples: 50,
  maxTokens: 240,
  // 归档新增达到该条数后后台重算画像（0 = 关闭按条数触发）；画像超过该小时数后随下一次归档重算。
  rebuildEveryTurns: 50,
  refreshIntervalHours: 24,
})

export const STYLE_PREFERENCE_DEFAULTS = Object.freeze({
  replyLength: 'auto',
  lists: 'neutral',
  headings: 'allow',
  bold: 'allow',
  emoji: 'low',
  colloquial: 'medium',
  sceneMode: 'auto',
  bannedPhrases: [],
  notes: '',
})

export const STYLE_PREFERENCE_OPTIONS = Object.freeze({
  replyLength: ['auto', 'short', 'medium', 'long'],
  lists: ['avoid', 'neutral', 'allow'],
  headings: ['avoid', 'allow'],
  bold: ['avoid', 'allow'],
  emoji: ['off', 'low', 'normal'],
  colloquial: ['low', 'medium', 'high'],
  sceneMode: ['auto', 'chat', 'task'],
})

export const MAX_USER_CHARS = 2000
export const MAX_ASSISTANT_CHARS = 6000

/** 启发式「八股」词表（小写匹配）；只是代理指标，不是严格定义。 */
const CLICHE_ZH = [
  '总的来说',
  '综上所述',
  '总而言之',
  '总之',
  '值得注意的是',
  '需要注意的是',
  '值得一提的是',
  '不难看出',
  '由此可见',
  '换句话说',
  '简而言之',
  '首先',
  '其次',
  '最后',
  '作为ai',
  '作为一个人工智能',
  '希望对你有所帮助',
  '希望以上',
  '有什么我可以帮',
  '随时告诉我',
  '如果你愿意',
  '让我们',
  '我们可以',
  '此外',
  '另一方面',
]
const CLICHE_EN = /in conclusion|as an ai|hope this helps|feel free to/g
const EMOJI = /\p{Extended_Pictographic}/gu
const MODAL = /[啊呀吧啦嘛呢哦哈嘿诶欸嗯噢唉哇]/g

const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
const LATIN = /[A-Za-z0-9]/

/** 与 engine.estimateTokens 同一口径的保守估算。 */
export function estimateStyleTokens(text) {
  if (!text) return 0
  let cjk = 0
  let latin = 0
  let other = 0
  for (const ch of String(text)) {
    if (CJK.test(ch)) cjk += 1
    else if (LATIN.test(ch)) latin += 1
    else other += 1
  }
  return Math.ceil(cjk + latin / 4 + other / 4)
}

function countMatches(lower, words) {
  let n = 0
  for (const word of words) {
    let idx = 0
    while ((idx = lower.indexOf(word, idx)) !== -1) {
      n += 1
      idx += word.length
    }
  }
  return n
}

function sentencesOf(text) {
  return text
    .split(/[。！？!?\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function median(sorted) {
  if (sorted.length === 0) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid]
}

/** 对一组消息文本提取表达特征；空集合返回 null。 */
export function analyze(texts) {
  const list = texts.map((t) => String(t).trim()).filter(Boolean)
  const count = list.length
  if (count === 0) return null

  let totalChars = 0
  let totalSentences = 0
  let totalParagraphs = 0
  let totalLines = 0
  let listLines = 0
  let emoji = 0
  let modal = 0
  let cliche = 0
  let latinWords = 0
  const punct = { exclamation: 0, question: 0, tilde: 0, ellipsis: 0, dash: 0, comma: 0, fullStop: 0 }
  const msg = {
    hasEmoji: 0,
    hasListLine: 0,
    hasHeading: 0,
    hasCode: 0,
    hasBold: 0,
    hasQuestion: 0,
    latinMixed: 0,
  }
  const lengths = []

  for (const raw of list) {
    const text = raw
    const lower = text.toLowerCase()
    totalChars += text.length
    lengths.push(text.length)
    totalSentences += Math.max(1, sentencesOf(text).length)
    totalParagraphs += Math.max(
      1,
      text
        .split(/\n\s*\n/)
        .map((s) => s.trim())
        .filter(Boolean).length,
    )

    const lines = text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    totalLines += lines.length
    let ll = 0
    for (const line of lines) {
      if (/^([-*+]\s+|\d+[.)、]\s+)/.test(line)) ll += 1
    }
    listLines += ll
    if (ll > 0) msg.hasListLine += 1
    if (/^#{1,6}\s/m.test(text)) msg.hasHeading += 1
    if (text.includes('```')) msg.hasCode += 1
    if (/\*\*[^*\n]+\*\*/.test(text)) msg.hasBold += 1
    if (/[?？]/.test(text)) msg.hasQuestion += 1
    const lw = text.match(/[A-Za-z]{2,}/g) || []
    latinWords += lw.length
    if (lw.length > 0) msg.latinMixed += 1

    const emojiHits = text.match(EMOJI) || []
    emoji += emojiHits.length
    if (emojiHits.length > 0) msg.hasEmoji += 1
    modal += (text.match(MODAL) || []).length
    cliche += countMatches(lower, CLICHE_ZH) + (lower.match(CLICHE_EN) || []).length

    punct.exclamation += (text.match(/[！!]/g) || []).length
    punct.question += (text.match(/[？?]/g) || []).length
    punct.tilde += (text.match(/[~～]/g) || []).length
    punct.ellipsis += (text.match(/…|\.{3}/g) || []).length
    punct.dash += (text.match(/—|--/g) || []).length
    punct.comma += (text.match(/[，,]/g) || []).length
    punct.fullStop += (text.match(/。/g) || []).length
  }

  const sorted = [...lengths].sort((a, b) => a - b)
  const per1000 = (n) => +((n / totalChars) * 1000).toFixed(1)
  const pct = (n) => +((n / count) * 100).toFixed(1)
  return {
    count,
    totalChars,
    avgChars: +(totalChars / count).toFixed(1),
    medianChars: median(sorted),
    p90Chars: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))],
    avgSentences: +(totalSentences / count).toFixed(1),
    sentenceAvgChars: +(totalChars / totalSentences).toFixed(1),
    avgParagraphs: +(totalParagraphs / count).toFixed(1),
    listLineRate: totalLines > 0 ? +((listLines / totalLines) * 100).toFixed(1) : 0,
    latinWordsPerMsg: +(latinWords / count).toFixed(1),
    clicheHits: cliche,
    per1000: {
      exclamation: per1000(punct.exclamation),
      question: per1000(punct.question),
      tilde: per1000(punct.tilde),
      ellipsis: per1000(punct.ellipsis),
      dash: per1000(punct.dash),
      comma: per1000(punct.comma),
      fullStop: per1000(punct.fullStop),
      emoji: per1000(emoji),
      modal: per1000(modal),
      cliche: per1000(cliche),
    },
    msgRates: {
      hasEmoji: pct(msg.hasEmoji),
      hasListLine: pct(msg.hasListLine),
      hasHeading: pct(msg.hasHeading),
      hasCode: pct(msg.hasCode),
      hasBold: pct(msg.hasBold),
      hasQuestion: pct(msg.hasQuestion),
      latinMixed: pct(msg.latinMixed),
    },
  }
}

/** 0–100 的启发式「八股指数」：套话密度 50 分 + 列表行占比 25 分 + 标题/加粗/破折号 25 分。 */
export function eightLegIndex(features) {
  if (!features) return null
  const cliche = Math.min(50, features.per1000.cliche * 5)
  const list = Math.min(25, features.listLineRate * 0.5)
  const fmt = Math.min(
    25,
    features.msgRates.hasHeading * 0.12 + features.msgRates.hasBold * 0.12 + Math.max(0, features.per1000.dash - 0.5) * 4,
  )
  return +(cliche + list + fmt).toFixed(1)
}

/** 助手相对用户的差距指标（仅展示与校准用）。 */
export function gapOf(user, assistant) {
  if (!user || !assistant) return null
  return {
    lengthRatioMedian: user.medianChars > 0 ? +(assistant.medianChars / user.medianChars).toFixed(2) : null,
    lengthRatioAvg: user.avgChars > 0 ? +(assistant.avgChars / user.avgChars).toFixed(2) : null,
    listLineGap: +(assistant.listLineRate - user.listLineRate).toFixed(1),
    clicheGap: +(assistant.per1000.cliche - user.per1000.cliche).toFixed(1),
    modalGap: +(assistant.per1000.modal - user.per1000.modal).toFixed(1),
    emojiGap: +(assistant.per1000.emoji - user.per1000.emoji).toFixed(1),
    exclamationGap: +(assistant.per1000.exclamation - user.per1000.exclamation).toFixed(1),
    eightLegUser: eightLegIndex(user),
    eightLegAssistant: eightLegIndex(assistant),
  }
}

function emptyFilters() {
  return {
    lines: 0,
    badLines: 0,
    nonTurn: 0,
    user: { kept: 0, excludedSystem: 0, excludedEmpty: 0, excludedLong: 0, excludedCode: 0 },
    assistant: { kept: 0, excludedEmpty: 0, excludedInterrupted: 0, excludedLong: 0 },
  }
}

/** 从归档条目里筛出可统计的用户/助手文本（与加载文件解耦，便于合成自检）。 */
export function collectFromEntries(entries) {
  const filters = emptyFilters()
  const userTexts = []
  const assistantTexts = []
  for (const entry of entries) {
    filters.lines += 1
    if (!entry || entry.kind !== 'turn') {
      filters.nonTurn += 1
      continue
    }
    const text = typeof entry.text === 'string' ? entry.text.trim() : ''
    if (entry.speaker === 'user') {
      if (entry.system_context === true) filters.user.excludedSystem += 1
      else if (!text) filters.user.excludedEmpty += 1
      else if (text.length > MAX_USER_CHARS) filters.user.excludedLong += 1
      else if (text.includes('```')) filters.user.excludedCode += 1
      else {
        userTexts.push(text)
        filters.user.kept += 1
      }
    } else if (entry.speaker === 'assistant') {
      if (entry.interrupted === true) filters.assistant.excludedInterrupted += 1
      else if (!text) filters.assistant.excludedEmpty += 1
      else if (text.length > MAX_ASSISTANT_CHARS) filters.assistant.excludedLong += 1
      else {
        assistantTexts.push(text)
        filters.assistant.kept += 1
      }
    }
  }
  return { userTexts, assistantTexts, filters }
}

export function collectFromArchiveText(raw) {
  const entries = []
  let badLines = 0
  for (const line of String(raw ?? '').split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      badLines += 1
    }
  }
  const collected = collectFromEntries(entries)
  collected.filters.badLines += badLines
  return collected
}

// ---------------------------------------------------------------------------
// 偏好旋钮
// ---------------------------------------------------------------------------

/** 从统计推断「建议偏好」的 patch（只含触发项，调用方再用 normalizePreferences 补默认值）。 */
export function suggestPreferences(user, assistant) {
  const patch = {}
  if (user && assistant) {
    if (assistant.listLineRate >= 10 && assistant.listLineRate >= user.listLineRate * 2 + 5) patch.lists = 'avoid'
    if (assistant.msgRates.hasHeading >= 10 && assistant.msgRates.hasHeading >= user.msgRates.hasHeading * 2 + 5) patch.headings = 'avoid'
    if (assistant.msgRates.hasBold >= 10 && assistant.msgRates.hasBold >= user.msgRates.hasBold * 2 + 5) patch.bold = 'avoid'
    if (assistant.medianChars >= 240 && assistant.medianChars >= user.medianChars * 4) patch.replyLength = 'short'
    if (assistant.per1000.cliche >= 3 && assistant.per1000.cliche >= user.per1000.cliche * 2 + 1) {
      patch.bannedPhrases = ['首先', '其次', '总的来说', '综上', '希望以上']
    }
  }
  if (user) {
    if (user.per1000.emoji <= 3) patch.emoji = 'low'
    else if (user.per1000.emoji >= 12) patch.emoji = 'normal'
    if (user.per1000.modal >= 5 && user.medianChars <= 80) patch.colloquial = 'high'
    // 不因「用户语气词少」自动建议 low：用户语料 ≠ 用户偏好，且会压低人格底色；
    // 需要更平实的表达时由用户手动 set colloquial='low'。
  }
  return patch
}

/** 合并偏好：只接受已知枚举与有界的 bannedPhrases / notes，未知键忽略。 */
export function mergePreferences(base, patch) {
  const out = {
    replyLength: STYLE_PREFERENCE_DEFAULTS.replyLength,
    lists: STYLE_PREFERENCE_DEFAULTS.lists,
    headings: STYLE_PREFERENCE_DEFAULTS.headings,
    bold: STYLE_PREFERENCE_DEFAULTS.bold,
    emoji: STYLE_PREFERENCE_DEFAULTS.emoji,
    colloquial: STYLE_PREFERENCE_DEFAULTS.colloquial,
    sceneMode: STYLE_PREFERENCE_DEFAULTS.sceneMode,
    bannedPhrases: [],
    notes: '',
  }
  const apply = (source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return
    for (const key of Object.keys(STYLE_PREFERENCE_OPTIONS)) {
      const value = source[key]
      if (typeof value === 'string' && STYLE_PREFERENCE_OPTIONS[key].includes(value)) out[key] = value
    }
    if (Array.isArray(source.bannedPhrases)) {
      const seen = new Set()
      const list = []
      for (const item of source.bannedPhrases) {
        if (typeof item !== 'string') continue
        const text = item.trim().slice(0, 40)
        if (!text || seen.has(text)) continue
        seen.add(text)
        list.push(text)
        if (list.length >= 20) break
      }
      out.bannedPhrases = list
    }
    if (typeof source.notes === 'string') out.notes = source.notes.trim().slice(0, 200)
  }
  apply(base)
  apply(patch)
  return out
}

export function normalizePreferences(raw) {
  return mergePreferences(STYLE_PREFERENCE_DEFAULTS, raw)
}

export const STYLE_FEEDBACK_VERDICTS = Object.freeze(['ok', 'too_official', 'too_long', 'too_many_lists', 'too_many_emoji'])

/** 把一条风格反馈映射为一次轻度偏好调整（一步，不激进）；返回新偏好与是否变化。 */
export function applyStyleFeedback(preferences, verdict) {
  const next = normalizePreferences(preferences)
  let changed = false
  if (verdict === 'too_official') {
    if (next.colloquial === 'low') {
      next.colloquial = 'medium'
      changed = true
    } else if (next.colloquial === 'medium') {
      next.colloquial = 'high'
      changed = true
    }
  } else if (verdict === 'too_long') {
    if (next.replyLength !== 'short') {
      next.replyLength = 'short'
      changed = true
    }
  } else if (verdict === 'too_many_lists') {
    if (next.lists !== 'avoid') {
      next.lists = 'avoid'
      changed = true
    }
  } else if (verdict === 'too_many_emoji') {
    if (next.emoji === 'normal') {
      next.emoji = 'low'
      changed = true
    } else if (next.emoji === 'low') {
      next.emoji = 'off'
      changed = true
    }
  }
  return { preferences: next, changed }
}

// ---------------------------------------------------------------------------
// 配置 / 渲染 / 画像
// ---------------------------------------------------------------------------

export function normalizeStyleConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const intOf = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.floor(n)))
  }
  return {
    enabled: src.enabled === true,
    minSamples: intOf(src.minSamples, STYLE_PROFILE_DEFAULTS.minSamples, 0, 100000),
    maxTokens: intOf(src.maxTokens, STYLE_PROFILE_DEFAULTS.maxTokens, 60, 2000),
    rebuildEveryTurns: intOf(src.rebuildEveryTurns, STYLE_PROFILE_DEFAULTS.rebuildEveryTurns, 0, 100000),
    refreshIntervalHours: intOf(src.refreshIntervalHours, STYLE_PROFILE_DEFAULTS.refreshIntervalHours, 0, 8760),
  }
}

/**
 * 是否需要自动重算风格画像：启用 + 已有画像（clear 后不自动复活）+（归档新增达到阈值 或 画像过期）。
 */
export function shouldRefreshStyleProfile(profile, config, { turnsSinceRebuild = 0, now = Date.now() } = {}) {
  const cfg = normalizeStyleConfig(config)
  if (!cfg.enabled || !profile) return false
  if (cfg.rebuildEveryTurns > 0 && turnsSinceRebuild >= cfg.rebuildEveryTurns) return true
  const updatedAt = Date.parse(profile.updatedAt || '')
  if (cfg.refreshIntervalHours > 0 && Number.isFinite(updatedAt) && now - updatedAt >= cfg.refreshIntervalHours * 3600 * 1000) {
    return true
  }
  return false
}

export function constraintsForPreferences(preferences) {
  const prefs = normalizePreferences(preferences)
  const lines = []
  if (prefs.replyLength === 'short') lines.push('先给结论，细节按需展开，少铺垫。')
  else if (prefs.replyLength === 'long') lines.push('回答可以展开些，把来龙去脉讲清楚。')
  if (prefs.lists === 'avoid') lines.push('少用列表：能用自然段说清就不列点。')
  if (prefs.headings === 'avoid') lines.push('少用小标题，不要给每段起标签。')
  if (prefs.bold === 'avoid') lines.push('少用加粗。')
  if (prefs.emoji === 'off') lines.push('不用 emoji。')
  else if (prefs.emoji === 'low') lines.push('少用或不用 emoji。')
  if (prefs.colloquial === 'low') lines.push('保持平实的口语，不用刻意加语气词。')
  else if (prefs.colloquial === 'high') lines.push('可以带一点口语语气词，句子短一点。')
  if (prefs.bannedPhrases.length > 0) lines.push(`避免使用这些说法：${prefs.bannedPhrases.join('、')}。`)
  if (prefs.notes) lines.push(`补充：${prefs.notes}`)
  return lines
}

const STYLE_HEADER = '【表达风格（可选；只影响表达方式，不改人格与记忆）】'
const STYLE_FOOTER = '称呼与人格保持现状：本段只调表达方式，不覆盖人格与称呼偏好。'

/**
 * 渲染注入用的表达风格段。
 * 只有「配置启用 + 画像存在 + 样本数达标」同时满足才返回非空文本；预算独立（默认 240 tokens）。
 * @returns {{ text: string, tokens: number }}
 */
export function renderStyleSection(profile, config) {
  const cfg = normalizeStyleConfig(config)
  if (!cfg.enabled || !profile) return { text: '', tokens: 0 }
  const samples = profile.samples && typeof profile.samples === 'object' ? profile.samples : {}
  // 至少各 1 条样本才渲染；minSamples=0 只是关闭门槛，不表示空画像也要注入默认偏好。
  const needed = Math.max(1, cfg.minSamples)
  if ((samples.userMessages ?? 0) < needed || (samples.assistantMessages ?? 0) < needed) {
    return { text: '', tokens: 0 }
  }
  const prefs = normalizePreferences(profile.preferences)
  const hasFormatAvoid = prefs.lists === 'avoid' || prefs.headings === 'avoid' || prefs.bold === 'avoid'
  const constraints = []
  if (hasFormatAvoid && prefs.sceneMode === 'task') {
    // 手动覆盖：强制技术/任务场景，放宽格式约束（其余偏好仍生效）。
    constraints.push(...constraintsForPreferences({ ...prefs, lists: 'allow', headings: 'allow', bold: 'allow' }))
    constraints.push('当前按技术/任务场景：可以正常使用列表、小标题和加粗突出关键点。')
  } else {
    constraints.push(...constraintsForPreferences(prefs))
    if (hasFormatAvoid) {
      if (prefs.sceneMode === 'chat') {
        // 手动覆盖：强制闲聊场景，不提供技术场景的格式例外。
        constraints.push('当前按闲聊场景：所有回复都按上面偏好少用格式。')
      } else if (prefs.sceneMode === 'auto') {
        // 默认：由模型按当前内容自判；闲聊沿用偏好，技术/任务允许用格式组织重点。
        constraints.push(
          '场景规则：闲聊时按上面偏好少用格式；排错、写代码、步骤说明等技术/任务型内容可以正常用列表、小标题和加粗突出关键点。',
        )
      }
    }
  }
  for (const shot of Array.isArray(profile.fewShots) ? profile.fewShots : []) {
    const text = shot && typeof shot.text === 'string' ? shot.text.trim() : ''
    if (text) constraints.push(`表达示例（用户认可）：「${text.slice(0, 80)}」`)
  }
  const lines = [STYLE_HEADER]
  let used = estimateStyleTokens(STYLE_HEADER)
  const footerLine = `- ${STYLE_FOOTER}`
  const footerCost = estimateStyleTokens('\n' + footerLine)
  if (used + footerCost > cfg.maxTokens) return { text: '', tokens: 0 }
  for (const constraint of constraints) {
    const line = `- ${constraint}`
    const cost = estimateStyleTokens('\n' + line)
    if (used + cost + footerCost > cfg.maxTokens) continue
    lines.push(line)
    used += cost
  }
  lines.push(footerLine)
  const text = lines.join('\n')
  return { text, tokens: estimateStyleTokens(text) }
}

/** 校验并补齐从磁盘加载的画像；结构不可用时返回 null（调用方按无画像处理）。 */
export function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const samplesRaw = raw.samples && typeof raw.samples === 'object' ? raw.samples : {}
  const intOf = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0)
  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    samples: { userMessages: intOf(samplesRaw.userMessages), assistantMessages: intOf(samplesRaw.assistantMessages) },
    features: raw.features && typeof raw.features === 'object' && !Array.isArray(raw.features) ? raw.features : {},
    gap: raw.gap && typeof raw.gap === 'object' ? raw.gap : null,
    eightLeg: raw.eightLeg && typeof raw.eightLeg === 'object' ? raw.eightLeg : null,
    preferences: normalizePreferences(raw.preferences),
    suggested: raw.suggested && typeof raw.suggested === 'object' ? normalizePreferences(raw.suggested) : null,
    fewShots: Array.isArray(raw.fewShots)
      ? raw.fewShots
          .filter((item) => item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim())
          .slice(0, 3)
          .map((item, index) => ({
            id: typeof item.id === 'string' && item.id ? item.id : `fs-${index + 1}`,
            text: item.text.trim().slice(0, 80),
            ...(typeof item.source === 'string' && item.source.trim() ? { source: item.source.trim().slice(0, 120) } : {}),
            addedAt: typeof item.addedAt === 'string' ? item.addedAt : '',
          }))
      : [],
    feedback: Array.isArray(raw.feedback)
      ? raw.feedback
          .filter((item) => item && typeof item === 'object' && typeof item.verdict === 'string')
          .slice(-100)
          .map((item) => ({
            at: typeof item.at === 'string' ? item.at : '',
            verdict: item.verdict,
            ...(typeof item.note === 'string' && item.note.trim() ? { note: item.note.trim().slice(0, 200) } : {}),
          }))
      : [],
    origin: typeof raw.origin === 'string' ? raw.origin : 'stats',
  }
}

/**
 * 纯函数：从归档文本重建画像。
 * 只有 existing.origin 是 manual（手动 set）或 feedback（反馈微调）且 keepPreferences=true 时保留 existing.preferences；
 * 其余情况（从未手动设置 / reset_preferences）preferences 跟随新的统计建议，避免第一次的旧建议被永久固化。
 */
export function buildProfileFromArchiveText(raw, { existing = null, keepPreferences = true, now = Date.now() } = {}) {
  const collected = collectFromArchiveText(raw)
  const user = analyze(collected.userTexts)
  const assistant = analyze(collected.assistantTexts)
  const suggested = normalizePreferences(suggestPreferences(user, assistant))
  const preserveOrigin =
    existing && (existing.origin === 'manual' || existing.origin === 'feedback') ? existing.origin : null
  const preserveManual = keepPreferences === true && preserveOrigin !== null
  const preferences = preserveManual ? normalizePreferences(existing.preferences) : suggested
  const profile = {
    version: 1,
    updatedAt: new Date(now).toISOString(),
    samples: { userMessages: collected.filters.user.kept, assistantMessages: collected.filters.assistant.kept },
    features: { user, assistant },
    gap: gapOf(user, assistant),
    eightLeg: { user: eightLegIndex(user), assistant: eightLegIndex(assistant) },
    preferences,
    suggested,
    fewShots: existing && Array.isArray(existing.fewShots) ? existing.fewShots : [],
    feedback: existing && Array.isArray(existing.feedback) ? existing.feedback : [],
    origin: preserveManual ? preserveOrigin : 'stats',
  }
  return { profile, filters: collected.filters }
}

// ---------------------------------------------------------------------------
// 存储（dataDir/style-profile.json）
// ---------------------------------------------------------------------------

export function styleProfilePath(dataDir) {
  return path.join(dataDir, 'style-profile.json')
}

/** 读取画像；不存在或损坏返回 null（不抛错，按无画像处理）。 */
export async function loadStyleProfile(dataDir, options = {}) {
  const key = normalizeEncryptionKey(options && (options.key ?? options.encryptionKey))
  let raw
  try {
    raw = await readFile(styleProfilePath(dataDir), 'utf8')
  } catch {
    return null
  }
  try {
    return normalizeProfile(JSON.parse(decodeDocument(raw, key)))
  } catch (error) {
    if (isEncryptionError(error)) throw error
    return null
  }
}

/** 原子写入画像（临时文件 + rename）。 */
export async function saveStyleProfile(dataDir, profile, options = {}) {
  const key = normalizeEncryptionKey(options && (options.key ?? options.encryptionKey))
  const normalized = normalizeProfile(profile)
  if (!normalized) throw new Error('style profile 结构无效')
  await mkdir(dataDir, { recursive: true })
  const target = styleProfilePath(dataDir)
  const tmp = `${target}.tmp-${process.pid}`
  await writeFile(tmp, encodeDocument(JSON.stringify(normalized, null, 2) + '\n', key), 'utf8')
  await rename(tmp, target)
  return target
}

export async function clearStyleProfile(dataDir) {
  await rm(styleProfilePath(dataDir), { force: true })
}

/** 读取归档并重建画像；归档不存在时按空样本重建。 */
export async function rebuildStyleProfile({ dataDir, archivePath, existing = null, keepPreferences = true, now = Date.now(), key = null }) {
  const encryptionKey = normalizeEncryptionKey(key)
  let raw = ''
  try {
    raw = await readFile(archivePath, 'utf8')
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }
  if (raw) {
    const decodedLines = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        decodedLines.push(decodeDocument(line, encryptionKey))
      } catch (error) {
        if (isEncryptionError(error)) throw error
        decodedLines.push(line)
      }
    }
    raw = decodedLines.join('\n')
  }
  const built = buildProfileFromArchiveText(raw, { existing, keepPreferences, now })
  await saveStyleProfile(dataDir, built.profile, { key: encryptionKey })
  return built
}

// ---------------------------------------------------------------------------
// 服务对象（index.js 与测试共用同一套 show/rebuild/set/clear 语义）
// ---------------------------------------------------------------------------

export function createStyleProfileService({ dataDir, archivePath, config, key = null } = {}) {
  const cfg = normalizeStyleConfig(config)
  const encryptionKey = normalizeEncryptionKey(key)
  let profile = null

  const withPreview = (base) => {
    const section = renderStyleSection(profile, cfg)
    const out = {
      ...base,
      enabled: cfg.enabled,
      config: {
        minSamples: cfg.minSamples,
        maxTokens: cfg.maxTokens,
        rebuildEveryTurns: cfg.rebuildEveryTurns,
        refreshIntervalHours: cfg.refreshIntervalHours,
      },
      section: section.text,
      sectionTokens: section.tokens,
    }
    if (profile) out.profile = profile
    return out
  }

  return {
    config: cfg,
    async load() {
      let wasEncrypted = true
      if (encryptionKey) {
        try {
          wasEncrypted = isEncryptedEnvelope(await readFile(styleProfilePath(dataDir), 'utf8'))
        } catch {
          wasEncrypted = true
        }
      }
      profile = await loadStyleProfile(dataDir, { key: encryptionKey })
      // 开启加密后首次加载：把仍是明文的画像立即改写为加密信封。
      if (encryptionKey && profile && !wasEncrypted) await saveStyleProfile(dataDir, profile, { key: encryptionKey })
      return profile
    },
    current() {
      return profile
    },
    show() {
      return withPreview({ ok: true })
    },
    async rebuild(options = {}) {
      const built = await rebuildStyleProfile({
        dataDir,
        archivePath,
        existing: profile,
        keepPreferences: options.resetPreferences !== true,
        key: encryptionKey,
      })
      profile = built.profile
      return withPreview({ ok: true, rebuilt: true })
    },
    async set(patch = {}) {
      const base =
        profile ??
        {
          version: 1,
          updatedAt: '',
          samples: { userMessages: 0, assistantMessages: 0 },
          features: {},
          gap: null,
          eightLeg: null,
          preferences: normalizePreferences({}),
          suggested: null,
          fewShots: [],
          feedback: [],
          origin: 'manual',
        }
      const before = normalizePreferences(base.preferences)
      const next = mergePreferences(before, patch)
      const changed = JSON.stringify(next) !== JSON.stringify(before)
      if (changed) {
        profile = { ...base, preferences: next, updatedAt: new Date().toISOString(), origin: 'manual' }
        await saveStyleProfile(dataDir, profile, { key: encryptionKey })
      }
      return withPreview({ ok: true, preferencesChanged: changed })
    },
    async feedback(verdict, note = '') {
      if (!STYLE_FEEDBACK_VERDICTS.includes(verdict)) throw new Error(`不支持的风格反馈：${verdict}`)
      const at = new Date().toISOString()
      const base =
        profile ??
        {
          version: 1,
          updatedAt: '',
          samples: { userMessages: 0, assistantMessages: 0 },
          features: {},
          gap: null,
          eightLeg: null,
          preferences: normalizePreferences({}),
          suggested: null,
          fewShots: [],
          feedback: [],
          origin: 'stats',
        }
      const applied = applyStyleFeedback(base.preferences, verdict)
      const entry = { at, verdict, ...(typeof note === 'string' && note.trim() ? { note: note.trim().slice(0, 200) } : {}) }
      const feedback = [...(Array.isArray(base.feedback) ? base.feedback : []), entry].slice(-100)
      profile = {
        ...base,
        preferences: applied.preferences,
        feedback,
        updatedAt: at,
        origin: applied.changed ? 'feedback' : base.origin || 'stats',
      }
      await saveStyleProfile(dataDir, profile, { key: encryptionKey })
      return withPreview({ ok: true, verdict, preferencesChanged: applied.changed })
    },
    async addExample(text, source = '') {
      const cleanText = typeof text === 'string' ? text.trim() : ''
      if (!cleanText) {
        const error = new Error('示例文本不能为空。')
        error.code = 'invalid_example'
        throw error
      }
      const base =
        profile ??
        {
          version: 1,
          updatedAt: '',
          samples: { userMessages: 0, assistantMessages: 0 },
          features: {},
          gap: null,
          eightLeg: null,
          preferences: normalizePreferences({}),
          suggested: null,
          fewShots: [],
          feedback: [],
          origin: 'stats',
        }
      const existing = Array.isArray(base.fewShots) ? base.fewShots : []
      if (existing.length >= 3) {
        const error = new Error('最多 3 条认可示例；先删除旧示例（remove_example）。')
        error.code = 'too_many_examples'
        throw error
      }
      const example = {
        id: `fs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        text: cleanText.slice(0, 80),
        ...(typeof source === 'string' && source.trim() ? { source: source.trim().slice(0, 120) } : {}),
        addedAt: new Date().toISOString(),
      }
      profile = { ...base, fewShots: [...existing, example], updatedAt: example.addedAt }
      await saveStyleProfile(dataDir, profile, { key: encryptionKey })
      return withPreview({ ok: true, example })
    },
    async removeExample(id) {
      const target = typeof id === 'string' ? id.trim() : ''
      const current = Array.isArray(profile && profile.fewShots) ? profile.fewShots : []
      const index = current.findIndex((item) => item && item.id === target)
      if (!profile || index < 0) {
        const error = new Error('没有找到对应的认可示例。')
        error.code = 'not_found'
        throw error
      }
      const fewShots = current.filter((_, i) => i !== index)
      profile = { ...profile, fewShots, updatedAt: new Date().toISOString() }
      await saveStyleProfile(dataDir, profile, { key: encryptionKey })
      return withPreview({ ok: true, exampleRemoved: true })
    },
    async clear() {
      await clearStyleProfile(dataDir)
      profile = null
      return { ok: true, cleared: true }
    },
  }
}
