/**
 * 自动记忆卡提炼（P0-1）。
 *
 * 从尚未处理的新归档轮次里，用当前模型提炼值得长期记住的记忆卡。
 *
 * 设计原则：
 *  - 只信任「有原文出处」的卡片：source_excerpt 必须在对应归档条目里逐字出现；
 *  - 用 extract_watermark（按会话记录处理到的 seq）推进，失败不推进、可重试；
 *  - 去重 / 冲突：稳定 fact_key 相同 = 状态更新，自动 supersede 旧卡；事件/带日期键或摘要词法相似度过高才跳过；
 *  - 失败只记日志，不影响正常对话（静默降级）。
 */
import { addLink, computeHeat, findFactKeyConflicts, isStableFactKey, latestFactRecord, lexicalSimilarity, markRecordSuperseded, suggestLinks } from './engine.js'
import { normalizeRecord, normalizeUnitScore } from './model.js'

const MAX_SUMMARY_CHARS = 200
const MAX_EXCERPT_CHARS = 120
const ALLOWED_TYPES = new Set(['fact', 'preference', 'event', 'howto'])

function clean(value, max = 0) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return max > 0 ? text.slice(0, max) : text
}

function stringList(value, max) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = clean(item)
    if (text && !out.includes(text)) out.push(text)
    if (max && out.length >= max) break
  }
  return out
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 挑出尚未处理的归档条目（按会话 watermark 去重），最多取最后 maxEntries 条。
 */
export function collectUnprocessed(entries, watermark, maxEntries = 0) {
  const wm = watermark && typeof watermark === 'object' ? watermark : {}
  const out = []
  for (const e of entries ?? []) {
    if (!e || !e.id) continue
    if (typeof e.text !== 'string' || !e.text.trim()) continue
    const last = wm[e.session_id]
    if (typeof last === 'number' && Number.isFinite(last) && e.seq <= last) continue
    out.push(e)
  }
  return maxEntries > 0 ? out.slice(-maxEntries) : out
}

export function buildExtractionPrompt(entries, existingSummaries, maxCards = 8) {
  const lines = []
  lines.push('你是「陪伴记忆整理员」。下面是一段新的对话归档（按时间顺序），请提炼值得长期记住的记忆卡。')
  lines.push('')
  lines.push('规则：')
  lines.push('- 只记用户明确表达、或双方确认的事实/偏好/事件/做事方法；不要记助手的猜测。')
  lines.push('- summary：一句话，保留时间、否定、身份等限定，不超过 120 字。')
  lines.push('- source_excerpt：必须是从某一条 text 里逐字摘出的原话片段（不超过 80 字），用于追溯。')
  lines.push('- source_id：对应条目的 id（形如 <session_id>#<seq>）。')
  lines.push('- types：从 ["fact","preference","event","howto"] 里选 1-2 个。')
  lines.push('- keywords：3-6 个检索关键词（数组，可空）；会用于记忆卡关联与召回。')
  lines.push('- fact_key：可合并的事实键（如 user.likes.rice）；事件带日期（如 event.2026-12-24.travel）。')
  lines.push('- 如果用户在更正旧信息（例如搬家、换工作、改偏好），新卡请沿用同一 fact_key；系统会自动让旧卡失效。事件类事实请带日期，避免覆盖历史。')
  lines.push('- topic_id：主题短词（如 food / work / travel）。')
  lines.push('- people / places / objects / topics：相关实体数组（可空）。')
  lines.push('- occurred_start / occurred_precision（day|month|year|unknown）：事件发生时间，不知道就省略。')
  lines.push('- confidence：0-1，这张卡有多确定（只记明确表达或双方确认的事实，没把握就低分）；importance：0-1，对长期陪伴有多重要（称呼、偏好、长期计划、重要经历偏高）。')
  lines.push(`- 没有值得记的就输出 []；最多 ${maxCards} 条。`)
  lines.push('')
  if (existingSummaries.length > 0) {
    lines.push('已有记忆摘要（避免重复，只供查重，不是要你改写）：')
    for (const s of existingSummaries.slice(0, 40)) lines.push(`- ${s}`)
    lines.push('')
  }
  lines.push('新对话（JSON 数组）：')
  const payload = entries.map((e) => ({
    id: e.id,
    speaker: e.speaker,
    at: e.at,
    text: truncate(String(e.text ?? ''), 800),
  }))
  lines.push(JSON.stringify(payload))
  lines.push('')
  lines.push('只输出一个 JSON 数组，不要输出其他文字。')
  return lines.join('\n')
}

/**
 * 从模型输出里解析出卡片数组。输出可能带说明文字或 ```json 围栏，尽量稳健地取第一个 JSON 数组。
 */
export function parseExtractedCards(text, maxCards = 8) {
  if (typeof text !== 'string') return []
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let raw
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const cards = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const summary = clean(item.summary, MAX_SUMMARY_CHARS)
    const excerpt = clean(item.source_excerpt, MAX_EXCERPT_CHARS)
    if (!summary || !excerpt) continue
    const types = stringList(item.types, 3).filter((t) => ALLOWED_TYPES.has(t))
    const precision = ['day', 'month', 'year', 'unknown'].includes(item.occurred_precision) ? item.occurred_precision : 'unknown'
    const confidence = normalizeUnitScore(item.confidence)
    const importance = normalizeUnitScore(item.importance)
    cards.push({
      summary,
      source_excerpt: excerpt,
      source_id: clean(item.source_id),
      types: types.length ? types : ['fact'],
      keywords: stringList(item.keywords, 6),
      fact_key: clean(item.fact_key),
      topic_id: clean(item.topic_id) || 'general',
      people: stringList(item.people, 4),
      places: stringList(item.places, 4),
      objects: stringList(item.objects, 4),
      topics: stringList(item.topics, 4),
      occurred_start: clean(item.occurred_start),
      occurred_end: clean(item.occurred_end),
      occurred_precision: precision,
      ...(confidence !== undefined ? { confidence } : {}),
      ...(importance !== undefined ? { importance } : {}),
    })
    if (cards.length >= maxCards) break
  }
  return cards
}

/**
 * 出处校验：source_excerpt 必须能在对应归档条目（或某个候选条目）里逐字找到，
 * 找不到的卡片直接丢弃。
 */
export function validateExtractedCards(cards, entries) {
  const byId = new Map((entries ?? []).map((e) => [e.id, e]))
  const out = []
  for (const card of cards ?? []) {
    let source = card.source_id ? byId.get(card.source_id) : undefined
    if (!source) {
      source = (entries ?? []).find((e) => typeof e.text === 'string' && e.text.includes(card.source_excerpt))
    }
    if (!source) continue
    if (typeof source.text !== 'string' || !source.text.includes(card.source_excerpt)) continue
    out.push({ ...card, source_id: source.id })
  }
  return out
}

export function findDuplicateCard(card, records, threshold = 0.72) {
  const key = clean(card.fact_key).toLowerCase()
  for (const record of records ?? []) {
    if (!record || record.status !== 'valid') continue
    if (key && typeof record.fact_key === 'string' && record.fact_key.toLowerCase() === key) return record
    if (record.summary && card.summary && lexicalSimilarity(record.summary, card.summary) >= threshold) return record
  }
  return undefined
}

function newRecordId(store, hint) {
  const base = clean(hint).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const suffix = Math.random().toString(36).slice(2, 6)
    const id = base ? `m-${base}-${suffix}` : `m-${Date.now().toString(36)}-${suffix}`
    if (!store.has(id)) return id
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function buildExtractionRecord(store, card, sourceEntry, config, now) {
  const at = new Date(now).toISOString()
  const cap = config.index?.maxValuesPerDimension ?? 4
  const record = {
    id: newRecordId(store, card.topic_id || card.summary),
    owner_id: 'local-user',
    scope_id: 'companion',
    fact_key: card.fact_key || null,
    topic_id: card.topic_id || 'general',
    summary: card.summary,
    source_refs: [{ event_id: sourceEntry.id, excerpt: card.source_excerpt }],
    created_at: at,
    last_user_mention_at: at,
    mention_events: [{ interaction_id: `extract-${now.toString(36)}`, occurred_at: at, kind: 'substantive' }],
    ongoing_until: null,
    pinned: false,
    recall_only: false,
    // 自动提炼的卡片默认给保守分值（模型给出 0-1 时用模型值）；便于后续反馈校准。
    confidence: normalizeUnitScore(card.confidence) ?? 0.6,
    importance: normalizeUnitScore(card.importance) ?? 0.5,
    tier: 'hot',
    stage: 'detail',
    status: 'valid',
    supersedes: null,
    valid_from: card.occurred_start || at,
    valid_to: null,
    heat: null,
    heat_at: null,
    keywords: Array.isArray(card.keywords) ? card.keywords : [],
    links: [],
    origin: 'auto-extract',
    facets: {
      types: (card.types || []).slice(0, cap),
      occurred_time: {
        ...(card.occurred_start ? { start: card.occurred_start } : {}),
        ...(card.occurred_end ? { end: card.occurred_end } : {}),
        precision: card.occurred_precision || 'unknown',
      },
      places: (card.places || []).slice(0, cap).map((name) => ({ name })),
      people: (card.people || []).slice(0, cap).map((name) => ({ name })),
      objects: (card.objects || []).slice(0, cap).map((name) => ({ name })),
      topics: (card.topics || []).slice(0, cap),
    },
  }
  const computed = computeHeat(record, now, config.heat)
  record.heat = Number(computed.heat.toFixed(4))
  record.heat_at = at
  return normalizeRecord(record)
}

/** 调模型并收集文本（只依赖 llm.stream 契约）。 */
export async function streamCompletion(llm, options) {
  let deltaText = ''
  let blockText = ''
  let finish = null
  for await (const chunk of llm.stream(options)) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') deltaText += chunk.text
    else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') blockText += chunk.block.text
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish && finish.kind && finish.kind !== 'stop') {
    const detail = finish.failure && finish.failure.message ? `：${finish.failure.message}` : ''
    throw new Error(`模型结束状态为 ${finish.kind}${detail}`)
  }
  return deltaText || blockText
}

/**
 * 跑一次自动提炼。可能被随后台触发，也被 memory_extract 工具手动调用。
 * 返回结构化结果，不抛出（调用方只需看 ok/error）。
 */
export async function runExtraction({ ctx, store, config, archiveIndex, force = false, now = Date.now() }) {
  const extract = config.extract || {}
  if (!extract.enabled && !force) return { ok: false, skipped: 'disabled' }

  const entries = collectUnprocessed(archiveIndex.entries, store.state.extract_watermark, Number(extract.maxEntries) || 60)
  const minEntries = Math.max(1, Number(extract.minEntries) || 1)
  if (!force && entries.length < minEntries) return { ok: true, skipped: 'not_enough', pending: entries.length }
  if (entries.length === 0) return { ok: true, skipped: 'nothing' }

  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  if (!llm || typeof llm.stream !== 'function') return { ok: false, error: 'llm 服务不可用' }

  let provider = clean(extract.provider)
  let model = clean(extract.model)
  if (!provider || !model) {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection && selection.provider && selection.model) {
        provider = provider || String(selection.provider)
        model = model || String(selection.model)
      }
    } catch {
      // 用不了默认模型就继续报错
    }
  }
  if (!provider || !model) return { ok: false, error: '没有可用的模型（配置 extract.provider/model 或默认模型）' }

  const existingSummaries = store
    .list()
    .filter((r) => r && r.status === 'valid' && typeof r.summary === 'string')
    .map((r) => r.summary)
  const maxCards = Math.max(1, Number(extract.maxCards) || 8)
  const prompt = buildExtractionPrompt(entries, existingSummaries, maxCards)

  const controller = new AbortController()
  const timeoutMs = Math.max(5000, Number(extract.timeoutMs) || 120000)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let rawText
  try {
    rawText = await streamCompletion(llm, {
      provider,
      model,
      system: '你是记忆整理助手，只输出 JSON 数组。',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: Math.max(256, Number(extract.maxTokens) || 2000),
      temperature: 0.2,
      signal: controller.signal,
    })
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }

  const parsed = parseExtractedCards(rawText, maxCards)
  const valid = validateExtractedCards(parsed, entries)
  const records = store.list()
  let created = 0
  let skipped = 0
  let superseded = 0
  const createdRecords = []
  for (const card of valid) {
    // 稳定 fact_key 相同 → 状态更新（自动 supersede 旧卡），不是重复；
    // 事件 / 带日期键 / 仅摘要相似仍走去重，避免误合并历史事件。
    const conflicts = isStableFactKey(card.fact_key, card.types) ? findFactKeyConflicts(records, card.fact_key) : []
    if (conflicts.length === 0 && findDuplicateCard(card, records)) {
      skipped += 1
      continue
    }
    const source = entries.find((e) => e.id === card.source_id)
    if (!source) {
      skipped += 1
      continue
    }
    const record = buildExtractionRecord(store, card, source, config, now)
    const at = new Date(now).toISOString()
    if (conflicts.length > 0) {
      const latest = latestFactRecord(conflicts)
      record.supersedes = latest ? latest.id : null
      for (const previous of conflicts) {
        markRecordSuperseded(previous, record, at)
        await store.put(previous)
      }
      superseded += conflicts.length
    }
    const suggested = suggestLinks(record, records)
    record.links = suggested.slice()
    await store.put(record)
    for (const linkId of suggested) {
      const other = records.find((r) => r && r.id === linkId)
      if (other && addLink(other, record.id)) await store.put(other)
    }
    records.push(record)
    createdRecords.push(record)
    created += 1
    await store.archive({
      at,
      memory_id: record.id,
      kind: 'memory_card',
      summary: record.summary,
      source_excerpt: card.source_excerpt,
    })
  }

  // 成功走完才推进水位线；失败时这些条目下次还会重试。
  const wm = { ...(store.state.extract_watermark ?? {}) }
  for (const e of entries) {
    const prev = wm[e.session_id]
    if (typeof prev !== 'number' || e.seq > prev) wm[e.session_id] = e.seq
  }
  store.state.extract_watermark = wm
  store.state.last_extract_at = new Date(now).toISOString()
  store.state.extract_count = Number(store.state.extract_count || 0) + created
  await store.saveState()

  return {
    ok: true,
    entries: entries.length,
    parsed: parsed.length,
    valid: valid.length,
    created,
    skipped,
    superseded,
    provider,
    model,
    createdIds: createdRecords.map((r) => r.id),
  }
}
