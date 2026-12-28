import fs from 'node:fs/promises'
import path from 'node:path'

import {
  addLink,
  buildSnapshot,
  computeHeat,
  CUE_DIMENSIONS,
  estimateTokens,
  facetValues,
  findFactKeyConflicts,
  isStableFactKey,
  latestFactRecord,
  markRecordSuperseded,
  recallByCue,
  renderRecordLine,
  suggestLinks,
} from './engine.js'
import { buildSessionSummaries, recallViaSessions } from './session-summaries.js'
import { formatCheckup, runCheckup } from './checkup.js'
import { buildDashboard } from './dashboard.js'
import { createAuditLog } from './audit.js'
import { redactDeep } from './privacy.js'
import { buildRecap, resolveRecapOptions } from './growth-recap.js'
import { MEMORY_TYPES, normalizeUnitScore } from './model.js'
import { ScopeError, parseScope } from './scopes.js'
import { SoulError, exportSoul, importSoul, parseSoul, serializeSoul } from './transfer.js'
import { typeLabel } from './type-policy.js'

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    status: { type: 'string' },
    id: { type: 'string' },
    tier: { type: 'string' },
    recordStatus: { type: 'string' },
    summary: { type: 'string' },
    cue: { type: 'string' },
    suppliedDimensions: { type: 'array', items: { type: 'string' } },
    candidates: { type: 'array', items: { type: 'object' } },
    items: { type: 'array', items: { type: 'object' } },
    tokens: { type: 'object' },
    degraded: { type: 'string' },
    counts: { type: 'object' },
    top: { type: 'array', items: { type: 'object' } },
    lifecycle: { type: 'object' },
    continuity: { type: 'object' },
    soul: { type: 'string' },
    path: { type: 'string' },
    bytes: { type: 'integer' },
    mode: { type: 'string' },
    scope: { type: 'string' },
    memoryType: { type: 'string' },
    typeLabel: { type: 'string' },
    confidence: { type: 'number' },
    importance: { type: 'number' },
    entityScore: { type: 'number' },
    entities: { type: 'array', items: { type: 'string' } },
    healthy: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'object' } },
    issuesTruncated: { type: 'boolean' },
    suggestions: { type: 'array', items: { type: 'object' } },
    summary: { type: 'string' },
    text: { type: 'string' },
    period: { type: 'object' },
    marked: { type: 'boolean' },
    imported: { type: 'integer' },
    skipped: { type: 'integer' },
    conflicts: { type: 'array', items: { type: 'object' } },
    removedLinks: { type: 'array', items: { type: 'object' } },
    enabled: { type: 'boolean' },
    rebuilt: { type: 'boolean' },
    preferencesChanged: { type: 'boolean' },
    cleared: { type: 'boolean' },
    profile: { type: 'object' },
    config: { type: 'object' },
    section: { type: 'string' },
    sectionTokens: { type: 'number' },
    target: { type: 'string' },
    verdict: { type: 'string' },
    feedback: { type: 'object' },
    example: { type: 'object' },
    exampleRemoved: { type: 'boolean' },
    generatedAt: { type: 'string' },
    cards: { type: 'object' },
    archive: { type: 'object' },
    style: { type: 'object' },
    health: { type: 'object' },
    budget: { type: 'object' },
    audit: { type: 'object' },
    redaction: { type: 'object' },
    error: { type: 'object' },
  },
}

const TEXT_OUTPUT = { schema: OUTPUT_SCHEMA, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }

function fail(code, message) {
  return { ok: false, error: { code, message } }
}

/**
 * 上游模块（extract / archive / checkup）的失败结果可能把 error 写成字符串；
 * DSH 输出 schema 把 error 声明为 object，这里统一包成 { code, message }，
 * 避免整次工具调用因 "value.error must be an object" 报错。空 result 原样返回。
 */
function normalizeUpstreamResult(result, code) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  if (typeof result.error !== 'string') return result
  return { ...result, error: { code, message: result.error } }
}

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function stringList(value, max) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = cleanString(item)
    if (text && !out.includes(text)) out.push(text)
    if (max && out.length >= max) break
  }
  return out
}

function newId(store, hint) {
  const base = cleanString(hint).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const suffix = Math.random().toString(36).slice(2, 6)
    const id = base ? `m-${base}-${suffix}` : `m-${Date.now().toString(36)}-${suffix}`
    if (!store.has(id)) return id
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function normalizefacets(args, config) {
  const cap = config.index.maxValuesPerDimension
  const occurred = {}
  if (cleanString(args.occurred_start)) occurred.start = cleanString(args.occurred_start)
  if (cleanString(args.occurred_end)) occurred.end = cleanString(args.occurred_end)
  occurred.precision = cleanString(args.occurred_precision) || 'unknown'
  return {
    types: stringList(args.types, cap),
    occurred_time: occurred,
    places: stringList(args.places, cap).map((name) => ({ name })),
    people: stringList(args.people, cap).map((name) => ({ name })),
    objects: stringList(args.objects, cap).map((name) => ({ name })),
    topics: stringList(args.topics, cap),
  }
}

/**
 * 注册记忆工具。返回已注册的工具名，供状态查询与自检使用。
 */
export function registerMemoryTools(ctx, options) {
  const { store, config, runLifecycle, recallState, archive, archiveIndex, vectorIndex, extract, style, audit } = options
  // 会话摘要由归档条目惰性重建（纯派生数据，不落盘）；只按索引规模/首尾 id 变化失效。
  // 条目数量与首尾不变、只换中间内容的情况极少（只有清理归档后全量重建才会发生），
  // 额外把 builtAt 混进 key，保证全量重建后一定重新生成。
  let summaryCache = null
  const getSessionSummaries = () => {
    const entries = archiveIndex && Array.isArray(archiveIndex.entries) ? archiveIndex.entries : []
    if (entries.length === 0) return []
    const key = `${entries.length}:${entries[0] && entries[0].id ? entries[0].id : ''}:${
      entries[entries.length - 1] && entries[entries.length - 1].id ? entries[entries.length - 1].id : ''
    }:${archiveIndex.builtAt ?? 0}`
    if (!summaryCache || summaryCache.key !== key) {
      // 陪伴对话常有 1800+ 轮的超长会话；整段摘要的 keys 会被高频词占满，
      // 按 40 条连续对话切窗后才能让某个局部话题进入摘要层。
      summaryCache = { key, summaries: buildSessionSummaries(entries, { maxEntriesPerWindow: 40 }) }
    }
    return summaryCache.summaries
  }

  // P2-4 审计：只写动作/时间/条数等元数据（不含正文、理由、密钥）；写入失败不影响主操作。
  const auditLog =
    audit && typeof audit.append === 'function'
      ? audit
      : store && typeof store.dir === 'string' && store.dir.trim()
        ? createAuditLog(store.dir, { key: store.encryptionKey || null })
        : null
  const recordAudit = async (event) => {
    if (!auditLog) return
    try {
      await auditLog.append(event)
    } catch {
      // 审计失败不阻断删除/导出。
    }
  }

  /** 删除或更正后立即让召回缓存失效，符合「权限限制、更正和删除立即生效」。 */
  const invalidateRecall = (recordId) => {
    if (!recallState || !Array.isArray(recallState.items) || recallState.items.length === 0) return
    const before = recallState.items.length
    recallState.items = recallState.items.filter((item) => !item || !item.record || item.record.id !== recordId)
    if (recallState.items.length === before) return
    recallState.tokens = recallState.items.reduce((total, item) => total + estimateTokens(item.line) + 8, 0)
    if (recallState.items.length === 0) recallState.status = 'expired'
  }

  const definitions = [
    {
      name: 'memory_remember',
      description:
        '写入或更新一条陪伴记忆卡（带来源片段与维度索引）。用户明确要求记住、更正、或确认某事实时使用。同一事实重复提及只更新统计与摘要，不追加同义副本。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string', description: '给模型看的短摘要，保留说话方、否定词、时间与身份等限定。' },
          id: { type: 'string', description: '已有记忆的 id；提供时更新该条而不是新建。' },
          fact_key: { type: 'string', description: '可合并的事实键，例如 user.current_city；事件建议带日期避免误合并。' },
          topic_id: { type: 'string', description: '主题标识，用于每主题 2 条的注入上限。' },
          types: { type: 'array', items: { type: 'string' }, description: '类型维度，例如 preference / project / experience / fact。' },
          places: { type: 'array', items: { type: 'string' }, description: '地点名称。' },
          people: { type: 'array', items: { type: 'string' }, description: '人物名称。' },
          objects: { type: 'array', items: { type: 'string' }, description: '物品名称。' },
          topics: { type: 'array', items: { type: 'string' }, description: '话题标签。' },
          keywords: { type: 'array', items: { type: 'string' }, description: '检索关键词（3-6 个，用于关联与召回）。' },
          memory_type: { type: 'string', enum: [...MEMORY_TYPES], description: '记忆类型：semantic（事实/偏好）/ episodic（经历/事件）/ procedural（做事方法）；省略则按 types 推导。' },
          confidence: { type: 'number', minimum: 0, maximum: 1, description: '可选：置信度 0-1，预留给后续反馈校准；省略则保留原值/不写。' },
          importance: { type: 'number', minimum: 0, maximum: 1, description: '可选：重要性 0-1，预留给后续反馈校准；省略则保留原值/不写。' },
          occurred_start: { type: 'string', description: '事件发生时间的起点（ISO 日期或更粗粒度）。' },
          occurred_end: { type: 'string', description: '事件发生时间的终点；单点事件可省略。' },
          occurred_precision: { type: 'string', enum: ['unknown', 'year', 'month', 'day'], description: '发生时间的精度；含糊时间不要写成精确年份。' },
          source_excerpt: { type: 'string', description: '用户原话片段，作为唯一可追溯来源。' },
          pinned: { type: 'boolean', description: '用户明确要求固定为长期事实。固定项有独立限额，最多 4 条。' },
          recall_only: { type: 'boolean', description: '用户要求「问到再说」：设为 true 会立即降为冷存。' },
          ongoing_until: { type: 'string', description: '进行中事项的复核期限；没有明确期限不要填。' },
          supersedes: { type: 'string', description: '被本条更正的旧记忆 id，旧条会被标记 superseded。' },
          mention: { type: 'boolean', description: '本次是否为用户的一次新的有效提及；省略视为是。助手复述、检索读取、定时任务都不算。' },
        },
        required: ['summary'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args) {
        const summary = cleanString(args.summary)
        if (!summary) return fail('invalid_summary', 'summary 不能为空。')
        const excerpt = cleanString(args.source_excerpt)
        const existing = cleanString(args.id) ? store.get(cleanString(args.id)) : undefined
        const memoryTypeArg = cleanString(args.memory_type).toLowerCase()
        if (memoryTypeArg && !MEMORY_TYPES.includes(memoryTypeArg)) {
          return fail('invalid_memory_type', `memory_type 只能是 ${MEMORY_TYPES.join(' / ')}。`)
        }
        const scoreArgs = {}
        for (const field of ['confidence', 'importance']) {
          if (args[field] !== undefined) {
            const value = args[field]
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
              return fail('invalid_score', `${field} 必须是 0 到 1 之间的有限数字。`)
            }
            scoreArgs[field] = normalizeUnitScore(value)
          }
        }
        const hasExistingSource = existing !== undefined && Array.isArray(existing.source_refs) && existing.source_refs.length > 0
        if (!excerpt && !hasExistingSource) {
          return fail('missing_source', '至少需要一个 source_excerpt 作为可追溯来源（模型生成的摘要必须保留原话证据）。')
        }
        const now = Date.now()
        const at = new Date(now).toISOString()
        const record = existing ?? {
          id: newId(store, args.topic_id || summary),
          owner_id: 'local-user',
          scope_id: 'companion',
          fact_key: cleanString(args.fact_key) || null,
          topic_id: cleanString(args.topic_id) || 'general',
          summary: '',
          source_refs: [],
          created_at: at,
          last_user_mention_at: at,
          mention_events: [],
          ongoing_until: null,
          pinned: false,
          recall_only: false,
          tier: 'hot',
          stage: 'detail',
          status: 'valid',
          supersedes: null,
          valid_from: cleanString(args.occurred_start) || at,
          valid_to: null,
          heat: null,
          heat_at: null,
        }

        record.summary = summary
        if (cleanString(args.fact_key)) record.fact_key = cleanString(args.fact_key)
        if (cleanString(args.topic_id)) record.topic_id = cleanString(args.topic_id)
        record.facets = normalizefacets(args, config)
        if (cleanString(args.occurred_start)) record.valid_from = cleanString(args.occurred_start)
        if (Array.isArray(args.keywords)) record.keywords = stringList(args.keywords, 8)
        if (memoryTypeArg) record.memory_type = memoryTypeArg
        if ('confidence' in scoreArgs) record.confidence = scoreArgs.confidence
        if ('importance' in scoreArgs) record.importance = scoreArgs.importance
        record.links = Array.isArray(record.links) ? record.links : []

        // P1-1 自动冲突：新建卡片且 fact_key 是稳定事实键时，同键旧卡自动失效；
        // 事件/带日期键不自动覆盖。显式 supersedes 仍优先，且会一并失效同键旧卡。
        const supersedes = cleanString(args.supersedes)
        const supersededIds = []
        if (!existing) {
          const explicitPrevious = supersedes ? store.get(supersedes) : undefined
          if (explicitPrevious && explicitPrevious.status === 'valid') supersededIds.push(explicitPrevious.id)
          if (explicitPrevious) record.supersedes = supersedes
          if (isStableFactKey(record.fact_key, record.facets.types)) {
            for (const previous of findFactKeyConflicts(store.list(), record.fact_key, record.id)) {
              if (!supersededIds.includes(previous.id)) supersededIds.push(previous.id)
            }
          }
          if (!supersedes && supersededIds.length > 0) {
            const latest = latestFactRecord(supersededIds.map((id) => store.get(id)).filter(Boolean))
            if (latest) record.supersedes = latest.id
          }
        } else if (supersedes) {
          const previous = store.get(supersedes)
          if (previous && previous.status === 'valid') supersededIds.push(previous.id)
          record.supersedes = supersedes
        }
        for (const previousId of supersededIds) {
          const previous = store.get(previousId)
          if (!previous || previous.status !== 'valid') continue
          markRecordSuperseded(previous, record, at)
          await store.put(previous)
        }

        const suggested = suggestLinks(record, store.list())
        for (const linkId of suggested) {
          addLink(record, linkId)
          const other = store.get(linkId)
          if (other && other.status === 'valid' && addLink(other, record.id)) await store.put(other)
        }

        if (excerpt) {
          record.source_refs = [
            ...(Array.isArray(record.source_refs) ? record.source_refs : []),
            { event_id: `turn-${now.toString(36)}`, excerpt },
          ].slice(-8)
        }

        if (args.pinned === true) {
          record.pinned = true
          record.tier = 'pinned'
          record.stage = 'detail'
        } else if (args.pinned === false) {
          record.pinned = false
          if (record.tier === 'pinned') record.tier = 'hot'
        }

        if (args.recall_only === true) {
          record.recall_only = true
          record.tier = 'cold'
          record.stage = 'cold'
        }

        if (cleanString(args.ongoing_until)) record.ongoing_until = cleanString(args.ongoing_until)

        if (args.mention !== false) {
          record.last_user_mention_at = at
          record.mention_events = [
            ...(Array.isArray(record.mention_events) ? record.mention_events : []),
            { interaction_id: `interaction-${now.toString(36)}`, occurred_at: at, kind: 'substantive' },
          ].slice(-200)
        }

        const computed = computeHeat(record, now, config.heat)
        record.heat = Number(computed.heat.toFixed(4))
        record.heat_at = at

        await store.put(record)
        await store.archive({
          at,
          memory_id: record.id,
          kind: 'memory_card',
          summary: record.summary,
          source_excerpt: excerpt || null,
        })
        runLifecycle()
        await store.saveState()

        return {
          ok: true,
          id: record.id,
          tier: record.tier,
          recordStatus: record.status,
          summary: record.summary,
          created: !existing,
          heat: record.heat,
          stage: record.stage,
          keywords: Array.isArray(record.keywords) ? record.keywords : [],
          links: Array.isArray(record.links) ? record.links : [],
          superseded: supersededIds,
          // memory_type 由 normalizeRecord 推导；未来版本的记录不参与迁移，缺失时省略而不是输出 null。
          ...(typeof record.memory_type === 'string' ? { memoryType: record.memory_type } : {}),
          typeLabel: typeLabel(record.memory_type),
          // 可选分数字段未提供时省略，避免 null 违反 DSH 输出 schema 的 number 约束。
          ...(typeof record.confidence === 'number' ? { confidence: record.confidence } : {}),
          ...(typeof record.importance === 'number' ? { importance: record.importance } : {}),
          sourceRefs: record.source_refs.length,
        }
      },
    },

    {
      name: 'memory_extract',
      description:
        '手动触发一次自动记忆卡提炼：从尚未处理的新归档轮次里用当前模型抽取记忆卡（带原文出处）。后台会自动运行；用户明确要求「整理一下记忆」时也可手动调用。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          force: { type: 'boolean', description: '忽略条数门槛，立即尝试提炼。' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args) {
        if (typeof extract !== 'function') return fail('extract_unavailable', '自动提炼未接入。')
        try {
          const result = await extract({ force: args.force === true })
          const base = result && typeof result === 'object' && !Array.isArray(result) ? result : {}
          return { ...normalizeUpstreamResult(base, 'extract_failed'), ok: Boolean(result && result.ok) }
        } catch (error) {
          return fail('extract_failed', error && error.message ? error.message : String(error))
        }
      },
    },
    {
      name: 'memory_recall',
      description:
        '按用户线索检索冷库，三条通道一起查：记忆卡（带维度索引、强精确匹配优先）、归档原文（词法 BM25，启用向量通道时为 BM25+向量 RRF 融合）与会话摘要层（归档会话按 40 条切窗的关键词路由；只在归档词法未放行时受控补位，且要求命中原文与线索的加权覆盖率 ≥0.75）。注入的永远是带出处的原文条目。只有用户明确给出人物、地点、时间、物品、话题或旧事件线索时才调用。普通记忆卡需通过分层门控（quote / 多实体 / strong / 维度命中，或纯词面有实词重合且达到 selection.minCardMatchScore，默认 0.065）才被接受，只共享泛词的弱卡仅留在 candidates。返回 matched / ambiguous / not_found：没有任何条目被接受时返回 not_found；有接受条目且卡片候选并列时返回 ambiguous。并受 3 条 / 480 tokens 上限约束；degraded 仅在归档索引真实降级时出现，未降级时省略该字段。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cue: { type: 'string', description: '用户给出的线索原话，保留其中的时间、地点、人物与物品词。' },
          limit: { type: 'integer', minimum: 1, maximum: 3, description: '最多返回几条，默认 3，也是上限而非配额。' },
        },
        required: ['cue'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args) {
        const cue = cleanString(args.cue)
        if (!cue) return fail('missing_cue', 'cue 不能为空；没有用户线索就不要检索冷库。')
        runLifecycle()
        const now = Date.now()
        const limit = Math.max(1, Math.min(3, Number(args.limit) || config.selection.maxRecalledItemsPerRequest))

        // 通道 1：记忆卡（带 facets，强精确匹配优先）
        const cards = recallByCue(store, cue, config, now)

        // 通道 2：归档原文的混合检索（BM25 + 可选向量，RRF 融合）
        let archiveResult = null
        if (archiveIndex && config.archiveIndex.enabled) {
          try {
            await archiveIndex.ensureFresh(store)
            let queryVector = null
            if (vectorIndex) {
              try {
                await vectorIndex.sync(archiveIndex.entries)
                queryVector = await vectorIndex.queryVector(cue)
                archiveIndex.setVectors(vectorIndex.vectors)
              } catch (vectorError) {
                queryVector = null
                vectorIndex.lastError = vectorError && vectorError.message ? vectorError.message : String(vectorError)
              }
            }
            archiveResult = archiveIndex.search(cue, limit, queryVector ? { queryVector } : {})
          } catch (error) {
            archiveResult = null
          }
        }

        // 通道 3：会话摘要层（LiCoMemory 灵感）。摘要只用于选会话，注入的永远是原文条目；
        // 已有 archive 通道放行时不再追加，避免把弱摘要把噪声带进 recalled tokens。
        let sessionResult = null
        if (
          archiveResult &&
          !archiveResult.accepted &&
          archiveIndex &&
          config.archiveIndex.enabled &&
          Array.isArray(archiveIndex.entries) &&
          archiveIndex.entries.length > 0
        ) {
          try {
            sessionResult = recallViaSessions(archiveIndex.entries, cue, {
              summaries: getSessionSummaries(),
              limit: 3,
              maxCandidates: 12,
              maxItemsPerSession: 2,
              maxItems: 6,
              maxItemChars: 160,
            })
          } catch {
            sessionResult = null
          }
        }
        // 摘要只证明「会话在聊这些词」；真正补位前还要求至少一条原文与线索的
        // 加权覆盖率 ≥0.75（宁缺毋滥，避免把同一会话里的无关条目当答案）。
        const SESSION_FALLBACK_MIN_ITEM_SCORE = 0.75
        const sessionTopItemScore =
          sessionResult && Array.isArray(sessionResult.items)
            ? sessionResult.items.reduce((max, item) => Math.max(max, Number(item.score) || 0), 0)
            : 0
        const sessionStrong = Boolean(
          sessionResult && sessionResult.accepted && sessionTopItemScore >= SESSION_FALLBACK_MIN_ITEM_SCORE,
        )

        const budget = config.budgets.recalledTokens
        const merged = []
        let used = 0
        const push = (item) => {
          if (merged.length >= limit) return false
          if (used + item.cost > budget) return false
          used += item.cost
          merged.push(item)
          return true
        }

        for (const item of cards.items) {
          push({ source: 'card', record: item.record, card: item, line: item.line, strong: item.strong, cost: estimateTokens(item.line) + 8, id: item.record.id })
        }

        // 归档命中要同时满足「过了阈值」和「命中含稀有词」才当作已定位；
        // 否则只作为候选卡，让用户补一句线索（避免 confidently wrong）。
        const archiveBest = archiveResult ? archiveResult.bestScore : 0
        const archiveCoverage = archiveResult ? (archiveResult.bestCoverage ?? 0) : 0
        // 是否算"已定位"由索引层统一判定（稀有词 + 分数 + 覆盖 + 判别性线索）。
        const archiveStrong = Boolean(archiveResult && archiveResult.accepted)
        if (archiveStrong) {
          for (const item of archiveResult.items) {
            const atLabel = typeof item.at === 'string' ? item.at.slice(0, 10) : '未知日期'
            const who = item.speaker === 'user' ? '用户' : item.speaker === 'assistant' ? '助手' : String(item.speaker)
            const line = `- [${item.id}] ${who} ${atLabel}：${item.excerpt}`
            push({ source: 'archive', archive: item, line, strong: false, cost: estimateTokens(line) + 8, id: item.id })
          }
        }

        // 归档词法通道没放行时，会话摘要通道可作为一次受控的「补充放行」；
        // 仍按同样的 recalledTokens 预算与 limit 约束，命中条目必须给出原文与出处。
        if (sessionStrong && !archiveStrong) {
          for (const item of sessionResult.items) {
            if ((Number(item.score) || 0) < 0.25) continue
            const atLabel = typeof item.at === 'string' ? item.at.slice(0, 10) : '未知日期'
            const who = item.speaker === 'user' ? '用户' : item.speaker === 'assistant' ? '助手' : String(item.speaker)
            const line = `- [${item.id}] ${who} ${atLabel}：${item.text}`
            push({ source: 'session', session: item, line, strong: false, cost: estimateTokens(line) + 8, id: item.id })
          }
        }

        const candidates = [
          ...cards.candidates.map((c) => ({ source: 'card', ...c })),
          ...(sessionResult
            ? sessionResult.candidates.map((c) => ({
                source: 'session',
                id: c.session_id,
                session_id: c.session_id,
                summary: c.summary,
                keys: c.keys,
                score: c.score,
                matchedKeys: c.matchedKeys,
                phraseHit: c.phraseHit,
                strong: c.strong,
                last_at: c.last_at,
              }))
            : []),
          ...(archiveResult ? archiveResult.candidates.map((c) => ({ source: 'archive', ...c })) : []),
        ].slice(0, 12)

        let status = 'not_found'
        if (merged.length > 0) status = cards.status === 'ambiguous' ? 'ambiguous' : 'matched'

        recallState.at = now
        recallState.cue = cue
        recallState.status = status
        recallState.tokens = used
        recallState.degraded = archiveResult && archiveResult.degraded ? `archive_index_${archiveResult.degraded}` : null
        recallState.items = merged

        return {
          ok: true,
          status,
          cue,
          suppliedDimensions: cards.supplied,
          items: merged.map((m) =>
            m.source === 'card'
              ? {
                  source: 'card',
                  id: m.id,
                  summary: m.record.summary,
                  tier: m.record.tier,
                  matched: m.strong ? 'strong_exact' : 'ordinary',
                  line: m.line,
                  memoryType: m.card?.memoryType ?? m.record.memory_type ?? null,
                  typeLabel: m.card?.typeLabel ?? typeLabel(m.record.memory_type),
                  confidence: typeof m.record.confidence === 'number' ? m.record.confidence : null,
                  importance: typeof m.record.importance === 'number' ? m.record.importance : null,
                  entityScore: m.card?.entityScore ?? 0,
                  entities: (m.card?.entities ?? []).map((entity) => entity.name ?? entity.key ?? String(entity)),
                }
              : m.source === 'session'
                ? {
                    source: 'session',
                    id: m.id,
                    speaker: m.session.speaker,
                    at: m.session.at,
                    score: m.session.score,
                    sessionScore: m.session.session_score,
                    excerpt: m.session.text,
                    line: m.line,
                  }
                : {
                    source: 'archive',
                    id: m.id,
                    speaker: m.archive.speaker,
                    at: m.archive.at,
                    score: m.archive.score,
                    excerpt: m.archive.excerpt,
                    line: m.line,
                    ...(m.archive.round_id ? { round_id: m.archive.round_id, turn: m.archive.turn } : {}),
                  },
          ),
          candidates,
          channels: {
            cards: { status: cards.status, items: cards.items.length, candidates: cards.candidates.length },
            sessions: sessionResult
              ? {
                  routeAccepted: sessionResult.accepted,
                  accepted: sessionStrong,
                  acceptedBy: sessionResult.accepted && !archiveStrong ? 'session_summary' : null,
                  candidates: sessionResult.candidates.length,
                  matched: sessionResult.matched.length,
                  items: sessionStrong && !archiveStrong ? sessionResult.items.length : 0,
                  bestScore: sessionResult.matched.length > 0 ? sessionResult.matched[0].score : 0,
                  itemScore: sessionTopItemScore,
                  itemMinScore: SESSION_FALLBACK_MIN_ITEM_SCORE,
                  reason: sessionResult.reason ?? null,
                  truncated: Boolean(sessionResult.truncated),
                  usedAsFallback: sessionStrong && !archiveStrong,
                }
              : { enabled: false },
            archive: archiveResult
              ? {
                  entries: archiveResult.scored,
                  items: archiveResult.items.length,
                  candidates: archiveResult.candidates.length,
                  bestScore: archiveBest,
                  bestCoverage: archiveCoverage,
                  minCoverage: config.archiveIndex.minCoverage,
                  hasLatinCue: archiveResult.hasLatinCue,
                  rareHit: archiveResult.rareHit,
                  accepted: archiveStrong,
                  acceptedBy: archiveResult.acceptedBy ?? null,
                  vector: archiveResult.vector ?? null,
                  vectorMax: archiveResult.vectorMax ?? null,
                  ms: archiveResult.ms,
                  degraded: archiveResult.degraded,
                }
              : { enabled: false },
          },
          tokens: { used, budget },
          // 未降级时不带这个可选字段：DSH 的工具输出 schema 要求 degraded 为 string，
          // 传 null 会触发 "value.degraded must be a string" 并使整次工具调用报错。
          ...(recallState.degraded ? { degraded: recallState.degraded } : {}),
          truncated: Boolean(cards.truncated),
          hint:
            status === 'matched'
              ? '只用这些已核验的条目接续对话，不要补充上下文里没有的细节。'
              : status === 'ambiguous'
                ? '命中多条或只命中弱相关，给用户极短候选让他补一句线索，不要猜。'
                : '未定位到，请如实说明并问一句补充线索；不要编造，也不要声称已想起来。',
        }
      },
    },

    {
      name: 'memory_forget',
      description:
        '管理一条记忆的状态：delete 明确删除（连原文归档一起清理）、supersede 更正并保留旧版本、recall_only 转为「问到再说」、unpin 取消固定、allow_normal 解除「问到再说」限制。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: '目标记忆 id。' },
          mode: { type: 'string', enum: ['delete', 'supersede', 'recall_only', 'unpin', 'allow_normal'], description: '要执行的动作。' },
          superseded_by: { type: 'string', description: '更正后的新记忆 id，仅 supersede 使用。' },
          reason: { type: 'string', description: '操作依据的用户原话片段。' },
        },
        required: ['id', 'mode'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args) {
        const id = cleanString(args.id)
        const mode = cleanString(args.mode)
        const record = store.get(id)
        if (!record) return fail('not_found', `没有 id 为 ${id} 的记忆。`)
        const at = new Date().toISOString()

        if (mode === 'delete') {
          await store.remove(id)
          const purged = await store.purgeArchive(id)
          invalidateRecall(id)
          runLifecycle()
          await store.saveState()
          await recordAudit({ action: 'memory.delete', target: id, count: 1, mode: 'delete' })
          if (purged > 0) await recordAudit({ action: 'archive.purge', target: id, count: purged, scope: 'memory' })
          return { ok: true, id, status: 'deleted', purgedArchiveEntries: purged, note: '原文与派生副本已清理，该条不再可召回。' }
        }

        if (mode === 'supersede') {
          record.status = 'superseded'
          record.tier = 'cold'
          record.stage = 'cold'
          record.superseded_at = at
          const replacement = cleanString(args.superseded_by)
          const replacementRecord = replacement ? store.get(replacement) : undefined
          if (replacement) record.superseded_by = replacement
          record.valid_to = (replacementRecord && replacementRecord.valid_from) || at
          await store.put(record)
          invalidateRecall(id)
          runLifecycle()
          await store.saveState()
          return { ok: true, id, status: 'superseded', superseded_by: replacement || null, note: '旧版本默认退出召回，历史关系保留。' }
        }

        if (mode === 'recall_only') {
          record.recall_only = true
          record.pinned = false
          record.tier = 'cold'
          record.stage = 'cold'
          await store.put(record)
          runLifecycle()
          await store.saveState()
          return { ok: true, id, status: 'recall_only', tier: 'cold', note: '该条优先于热度与进行中状态，只有用户线索能取回。' }
        }

        if (mode === 'allow_normal') {
          if (!cleanString(args.reason)) return fail('missing_reason', '解除「问到再说」需要用户明确解除限制的依据。')
          record.recall_only = false
          record.tier = 'hot'
          record.stage = 'detail'
          record.last_user_mention_at = at
          await store.put(record)
          runLifecycle()
          await store.saveState()
          return { ok: true, id, status: 'allow_normal', tier: record.tier, note: '限制已解除，按正常热度规则参与筛选；不会自动恢复固定。' }
        }

        if (mode === 'unpin') {
          record.pinned = false
          if (record.tier === 'pinned') record.tier = 'hot'
          await store.put(record)
          runLifecycle()
          await store.saveState()
          return { ok: true, id, status: 'unpinned', tier: record.tier }
        }

        return fail('invalid_mode', `不支持的 mode：${mode}`)
      },
    },

    {
      name: 'memory_continuity',
      description:
        '维护跨天的连续性状态：基础人格与当前相处状态。基础人格跨会话保留，当前状态缓慢变化且旧版本进历史档，不要在零点或重启时清空。用户明确要求重置时用 reset。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          base_persona: { type: 'string', description: '基础人格底色，长期保留，不随事件冷却。省略则保持不变。' },
          current_state: { type: 'string', description: '当前相处状态与近期语气的简短快照，受 320 tokens 子预算约束。' },
          note: { type: 'string', description: '变化依据的用户原话片段。' },
          reset: { type: 'boolean', description: '显式清空基础人格与当前相处状态，仅在用户明确要求重置时使用；省略时两者都保持不变。' },
        },
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args) {
        const entity = store.state.entity
        const at = new Date().toISOString()
        let changed = false
        let cleared = false
        if (cleanString(args.base_persona)) {
          entity.base_persona = cleanString(args.base_persona)
          changed = true
        }
        if (args.reset === true) {
          entity.base_persona = ''
          entity.current_state = ''
          entity.state_version = (entity.state_version ?? 1) + 1
          changed = true
          cleared = true
        } else if (cleanString(args.current_state)) {
          entity.current_state = cleanString(args.current_state)
          entity.state_version = (entity.state_version ?? 1) + 1
          changed = true
        }
        if (changed) {
          entity.updated_at = at
          await store.saveState()
          await store.archive({
            at,
            memory_id: 'state',
            kind: 'continuity_state',
            summary: cleared ? '(reset)' : entity.current_state,
            source_excerpt: cleanString(args.note) || null,
          })
        }
        return {
          ok: true,
          changed,
          cleared,
          continuity: {
            base_persona: entity.base_persona,
            current_state: entity.current_state,
            state_version: entity.state_version ?? 1,
            updated_at: entity.updated_at,
          },
          note: cleared
            ? '已重置：基础人格与当前相处状态都已清空，下次写入会重新建立。'
            : '基础人格不参加事件排序；当前状态不计入普通事件的 Top N 淘汰。',
        }
      },
    },

    {
      name: 'memory_archive',
      description:
        '全自动对话归档的管理入口：stats 查看归档量与会话分布，backfill 从会话日志回填历史轮次，purge 清理本插件的归档副本，reclassify_system_context 修复旧版误标为真实用户发言的 <system-reminder>/<goal_round> 归档轮次（默认 dry-run，apply:true 才备份并写盘）。归档只保存用户与助手的对话原文，工具结果与推理不入档。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['stats', 'backfill', 'purge', 'reclassify_system_context'], description: '要执行的动作。' },
          session_id: { type: 'string', description: 'purge 时限定某个会话；与 before、all 三选一。' },
          before: { type: 'string', description: 'purge 时删除早于该 ISO 时间的归档条目。' },
          all: { type: 'boolean', description: 'purge 时清空整个归档，仅在用户明确要求时使用。' },
          reason: { type: 'string', description: 'purge 的用户依据原话。' },
          apply: { type: 'boolean', description: '仅 reclassify_system_context 使用：true 才写盘（先备份归档）；默认 false 只统计候选条目。' },
          limit_per_session: {
            type: 'integer',
            minimum: 0,
            maximum: 100000,
            description: 'backfill 时每个会话回填的轮次上限，0 = 不限。',
          },
        },
        required: ['action'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: (args) => Boolean(args) && args.action === 'stats',
      async execute(args) {
        if (!archive) return fail('archive_unavailable', '归档模块未启用。')
        const action = cleanString(args.action)
        if (action === 'stats') {
          const stats = await archive.stats()
          return {
            ok: true,
            ...stats,
            note: '归档保存每一轮用户与助手原文；工具结果、系统消息与推理不入档。',
          }
        }
        if (action === 'backfill') {
          return normalizeUpstreamResult(await archive.backfill(args.limit_per_session), 'archive_error')
        }
        if (action === 'purge') {
          if (!cleanString(args.reason)) {
            return fail('missing_reason', 'purge 需要用户明确要求清理的依据（reason）。')
          }
          const result = await archive.purge({ session_id: args.session_id, before: args.before, all: args.all })
          if (result && result.ok) {
            await recordAudit({
              action: 'archive.purge',
              count: Number(result.removed) || 0,
              scope: args.all === true ? 'all' : cleanString(args.session_id) ? 'session' : 'before',
            })
          }
          return normalizeUpstreamResult(result, 'archive_error')
        }
        if (action === 'reclassify_system_context') {
          if (typeof archive.reclassifySystemContext !== 'function') return fail('archive_unavailable', '归档维护不可用。')
          try {
            const result = await archive.reclassifySystemContext({ apply: args.apply === true })
            if (result && result.ok && result.applied === true && Number(result.changed) > 0) {
              await recordAudit({ action: 'archive.reclassify', count: Number(result.changed), scope: 'system_context' })
            }
            return normalizeUpstreamResult(result, 'archive_error')
          } catch (error) {
            return fail('archive_error', error && error.message ? error.message : String(error))
          }
        }
        return fail('invalid_action', `不支持的 action：${action}`)
      },
    },

    {
      name: 'memory_export',
      description:
        '导出「灵魂」：连续性状态（基础人格 / 当前相处状态 / state_version）与全部记忆卡（含 superseded 历史），生成可移植 JSON。不含原文归档 archive.jsonl。用户明确要求备份、迁移或查看灵魂快照时使用。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file_path: {
            type: 'string',
            description: '可选：把 soul JSON 写入该路径；省略则直接返回 JSON 文本。文件含私密人格与记忆，请勿随插件分发。',
          },
          redact: {
            type: 'boolean',
            description: '可选：导出前对手机号、邮箱、证件号、银行卡、API 密钥等敏感信息脱敏（替换为 [已脱敏:<类型>]；仅影响导出副本，不改本机数据）。',
          },
        },
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args) {
        try {
          const doc = exportSoul(store)
          let soul = serializeSoul(doc)
          let redaction
          if (args.redact === true) {
            const redacted = redactDeep(doc)
            soul = serializeSoul(redacted.value)
            redaction = { applied: true, total: redacted.total, types: redacted.types }
          }
          const summary = {
            ok: true,
            format: doc.format,
            format_version: doc.format_version,
            exported_at: doc.exported_at,
            counts: doc.counts,
            ...(redaction ? { redaction } : {}),
          }
          await recordAudit({
            action: 'export',
            count: Number(doc.counts && doc.counts.records) || 0,
            mode: args.redact === true ? 'redacted' : 'full',
          })
          const target = cleanString(args.file_path)
          if (target) {
            const resolved = path.resolve(target)
            await fs.mkdir(path.dirname(resolved), { recursive: true })
            await fs.writeFile(resolved, soul, 'utf8')
            return {
              ...summary,
              path: resolved,
              bytes: Buffer.byteLength(soul, 'utf8'),
              note:
                args.redact === true
                  ? '已写入 soul 文件（导出前已脱敏；仍建议妥善保管，不要随插件分发）。'
                  : '已写入 soul 文件（含私密人格与记忆，请妥善保管，不要随插件分发）。',
            }
          }
          return {
            ...summary,
            soul,
            note:
              args.redact === true
                ? 'soul 是完整 JSON 文本（导出前已脱敏：手机号/邮箱/证件号/银行卡/API 密钥等替换为 [已脱敏:<类型>]）；较大的灵魂可改用 file_path 直接写盘。'
                : 'soul 是完整 JSON 文本；较大的灵魂可改用 file_path 直接写盘，避免占用对话上下文。',
          }
        } catch (error) {
          if (error instanceof SoulError) return fail(error.code, error.message)
          throw error
        }
      },
    },

    {
      name: 'memory_import',
      description:
        '导入「灵魂」：从 memory_export 产出的 JSON 文件或文本恢复连续性状态与记忆卡。默认 merge：保留本机已有记录，相同 id 跳过并保留本机版本；replace：清空现有记忆卡与连续性后整份恢复，必须带 confirm:true 与用户依据 reason。只有用户明确要求导入 / 恢复时才调用；导入不会恢复原文归档 archive.jsonl。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file_path: { type: 'string', description: 'soul JSON 文件路径；与 soul 二选一。' },
          soul: { type: 'string', description: 'soul JSON 文本；与 file_path 二选一。' },
          mode: { type: 'string', enum: ['merge', 'replace'], description: 'merge：保留本机、只加新 id；replace：清空记忆卡与连续性后恢复。' },
          confirm: { type: 'boolean', description: 'replace 必须为 true，表示用户已明确确认清空现有记忆。' },
          reason: { type: 'string', description: 'replace 的用户依据原话；merge 可选。' },
        },
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args) {
        const mode = cleanString(args.mode) || 'merge'
        if (mode !== 'merge' && mode !== 'replace') return fail('BAD_MODE', 'mode 必须是 merge 或 replace。')
        const file = cleanString(args.file_path)
        const inline = typeof args.soul === 'string' ? args.soul.trim() : ''
        if (file && inline) return fail('BAD_ARGS', 'file_path 与 soul 只能给一个。')
        if (!file && !inline) return fail('BAD_ARGS', '需要 file_path 或 soul。')
        let source = inline
        if (file) {
          try {
            source = await fs.readFile(path.resolve(file), 'utf8')
          } catch (error) {
            return fail('READ_FAILED', `读取 soul 文件失败：${error && error.message ? error.message : String(error)}`)
          }
        }
        try {
          // 作用域隔离（P4-1 M1（原 P2-5））：绑定到作用域的 store 不允许用其他作用域的 soul 覆盖；
          // 群 / 共享 / 人格作用域不接受无 scope 的旧文档。默认 store 没有 scope，行为不变。
          const storeScope = typeof store.scope === 'string' && store.scope.trim() ? parseScope(store.scope).scope : null
          if (storeScope) {
            const parsed = parseSoul(source)
            if (parsed.scope !== undefined) {
              if (parsed.scope !== storeScope) {
                return fail('SCOPE_MISMATCH', `灵魂作用域 ${parsed.scope} 与当前 store 作用域 ${storeScope} 不一致，拒绝导入。`)
              }
            } else if (!storeScope.startsWith('private:')) {
              return fail('SCOPE_REQUIRED', `当前 store 作用域 ${storeScope} 需要带 scope 的灵魂文档；旧的无 scope 文档只能导入 private 作用域。`)
            }
          }
          const result = await importSoul(store, source, { mode, confirm: args.confirm === true, reason: cleanString(args.reason) })
          if (mode === 'replace') {
            await recordAudit({
              action: 'import.replace',
              count: Number(result && result.counts && result.counts.records) || 0,
              mode: 'replace',
            })
          }
          if (mode === 'replace' && recallState && Array.isArray(recallState.items)) {
            // 旧卡片可能已被整份替换，召回缓存不再可信；下一轮重新召回。
            recallState.items = []
            recallState.status = 'expired'
            recallState.tokens = 0
          }
          runLifecycle(true)
          return {
            ok: true,
            ...result,
            ...(storeScope ? { scope: storeScope } : {}),
            note:
              mode === 'replace'
                ? '已用导入内容替换记忆卡与连续性；archive 原文归档未改动。'
                : '已合并导入内容；相同 id 保留本机版本。',
          }
        } catch (error) {
          if (error instanceof SoulError || error instanceof ScopeError) return fail(error.code, error.message)
          throw error
        }
      },
    },

    {
      name: 'memory_status',
      description: '查看记忆分层状态：各层条目数、Top 热度、预算占用、固定事实超额与最近一次冷却结果。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          top: { type: 'integer', minimum: 1, maximum: 20, description: '按热度列出前几条，默认 8。' },
        },
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args) {
        const report = runLifecycle()
        const now = Date.now()
        const snapshot = buildSnapshot(store, config, now)
        const counts = { total: store.size(), pinned: 0, hot: 0, cold: 0, superseded: 0 }
        for (const record of store.list()) {
          if (record.status === 'superseded') counts.superseded += 1
          if (record.status !== 'valid') continue
          if (record.pinned || record.tier === 'pinned') counts.pinned += 1
          else if (record.tier === 'hot') counts.hot += 1
          else counts.cold += 1
        }
        const topCount = Number.isSafeInteger(args.top) && args.top > 0 ? args.top : 8
        const top = store
          .list()
          .filter((record) => record.status === 'valid')
          .sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0) || (a.id < b.id ? -1 : 1))
          .slice(0, topCount)
          .map((record) => ({
            id: record.id,
            heat: record.heat ?? null,
            tier: record.tier,
            stage: record.stage ?? null,
            topic: record.topic_id ?? null,
            memoryType: record.memory_type ?? null,
            typeLabel: typeLabel(record.memory_type),
            confidence: typeof record.confidence === 'number' ? record.confidence : null,
            importance: typeof record.importance === 'number' ? record.importance : null,
            lastMention: record.last_user_mention_at ?? null,
            line: renderRecordLine(record, now),
          }))
        const fileStats = await store.stats()
        const cueDimensionsUsed = CUE_DIMENSIONS.filter((dimension) =>
          store.list().some((record) => record.status === 'valid' && facetValues(record, dimension).length > 0),
        )
        let indexStats = null
        if (archiveIndex && config.archiveIndex.enabled) {
          try {
            await archiveIndex.ensureFresh(store)
            indexStats = archiveIndex.stats()
          } catch {
            indexStats = null
          }
        }
        let vectorStats = null
        if (vectorIndex) {
          try {
            // 先加载磁盘缓存，否则重启后首次 status 会把已缓存向量显示成 0（实际只是还没 load）。
            if (typeof vectorIndex.load === 'function') await vectorIndex.load()
            vectorStats = vectorIndex.stats()
          } catch {
            vectorStats = null
          }
        }
        return {
          ok: true,
          counts,
          files: fileStats,
          tokens: snapshot.tokens,
          indexDimensionsInUse: cueDimensionsUsed,
          archiveIndex: indexStats,
          vector: vectorStats,
          snapshot: {
            pinned: snapshot.pinned.map((item) => item.id),
            hot: snapshot.hot.map((item) => item.id),
            continuityVersion: snapshot.continuity.state_version,
          },
          lifecycle: {
            lastAt: store.state.last_lifecycle_at ? new Date(store.state.last_lifecycle_at).toISOString() : null,
            changes: report.changes.length,
            recentChanges: report.changes.slice(-10),
            hotPoolSize: report.hotPoolSize,
            hotPoolLimit: config.selection.maxHotPoolItems,
            pinOverflow: report.pinOverflow,
          },
          top,
          budgetMode: 'estimated',
          note: 'top 是上限不是配额；空槽位不会被不相关条目填满。',
        }
      },
    },
    {
      name: 'memory_checkup',
      description:
        '记忆体检（只读）：检查重复 fact_key、近重复摘要、悬空 links、缺少出处、superseded/时间线不一致、类型与分值统计、快照预算占用；返回问题列表、健康结论与「最该做的 N 件事」建议。用户问「记忆健不健康 / 有没有重复 / 该整理什么」或维护记忆时使用；不会修改任何记忆。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回多少条 issues，默认 20。' },
          threshold: { type: 'number', minimum: 0, maximum: 1, description: '近重复摘要阈值，默认 0.7。' },
        },
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args) {
        const options = { now: Date.now() }
        if (typeof args.threshold === 'number' && Number.isFinite(args.threshold)) options.nearDuplicateThreshold = args.threshold
        // runCheckup 内部异常时 error 是字符串；统一规范成对象再展开，保证输出符合 schema。
        const report = normalizeUpstreamResult(runCheckup(store, config, options), 'checkup_failed')
        const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(50, args.limit) : 20
        const issues = Array.isArray(report.issues) ? report.issues : []
        return {
          ...report,
          issues: issues.slice(0, limit),
          issuesTruncated: issues.length > limit,
          summary: report.ok === true ? formatCheckup(report) : '',
        }
      },
    },
    {
      name: 'memory_recap',
      description:
        '生成一段「成长回顾 / 周报」：回顾最近一段时间新增、更新、更正的记忆卡与连续性变化（只读记忆卡摘要，不输出原文归档，不编造）。用户问「最近记住了什么 / 这周有什么变化 / 成长回顾」时使用；手动调用不受 opt-in/安静时段限制。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 90, description: '回顾最近多少天；省略则从上次回顾时间起（无记录则用 growthRecap.intervalDays）。' },
          mark_seen: { type: 'boolean', description: '是否更新 last_recap_at（默认 true）；false 只读不写。' },
        },
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args) {
        const cfg = resolveRecapOptions(config.growthRecap)
        const now = Date.now()
        const lastRaw = store.state.last_recap_at
        const lastMs = typeof lastRaw === 'number' ? lastRaw : Date.parse(lastRaw ?? '')
        const days = Number.isSafeInteger(args.days) && args.days > 0 ? Math.min(90, args.days) : null
        const since = days !== null ? now - days * 86400000 : Number.isFinite(lastMs) ? lastMs : now - cfg.intervalDays * 86400000
        const report = buildRecap({
          records: store.list(),
          continuity: store.state.entity,
          now,
          since,
          options: { ...cfg, maxTextChars: Math.max(400, cfg.maxTextChars ?? 800) },
        })
        let marked = false
        if (args.mark_seen !== false) {
          store.state.last_recap_at = new Date(now).toISOString()
          await store.saveState()
          marked = true
        }
        return { ok: true, ...report, marked }
      },
    },
    {
      name: 'memory_style',
      description:
        '表达风格适配（语感记忆，opt-in；默认关闭，由插件配置 styleProfile.enabled 开启）：只调整表达方式（长度、列表、标题、加粗、emoji、口语度），不改人格与记忆内容。action=show 查看当前画像与偏好；rebuild 从归档只读重算统计（不保存原文，默认保留已有手动偏好，reset_preferences:true 用统计建议覆盖）；set 修改偏好旋钮（含 scene_mode 手动覆盖场景）；add_example 添加用户认可的回复示例（≤3 条、每条 ≤80 字，用于 few-shot）；remove_example 按 example_id 删除；clear 清空画像文件。用户问「表达风格/说话习惯/八股味」或要求调整表达偏好时使用；开启/关闭需改插件配置，不能通过本工具切换。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['show', 'rebuild', 'set', 'clear', 'add_example', 'remove_example'], description: '要执行的动作。' },
          reply_length: { type: 'string', enum: ['auto', 'short', 'medium', 'long'], description: 'set 用：回复长度偏好。' },
          lists: { type: 'string', enum: ['avoid', 'neutral', 'allow'], description: 'set 用：列表使用偏好。' },
          headings: { type: 'string', enum: ['avoid', 'allow'], description: 'set 用：小标题使用偏好。' },
          bold: { type: 'string', enum: ['avoid', 'allow'], description: 'set 用：加粗使用偏好。' },
          emoji: { type: 'string', enum: ['off', 'low', 'normal'], description: 'set 用：emoji 使用偏好。' },
          colloquial: { type: 'string', enum: ['low', 'medium', 'high'], description: 'set 用：口语化程度。' },
          scene_mode: { type: 'string', enum: ['auto', 'chat', 'task'], description: 'set 用：场景模式。auto=模型自判（默认）；chat=强制闲聊少格式；task=强制技术/任务允许列表、小标题和加粗。' },
          banned_phrases: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string', maxLength: 40 },
            description: 'set 用：尽量避开的说法（最多 20 条，每条 ≤40 字）。',
          },
          notes: { type: 'string', maxLength: 200, description: 'set 用：补充说明（≤200 字）。' },
          reset_preferences: { type: 'boolean', description: '仅 rebuild 使用：true 时用统计建议覆盖现有偏好；默认保留已有偏好。' },
          text: { type: 'string', maxLength: 80, description: '仅 add_example 使用：用户认可的回复片段（≤80 字）。' },
          source: { type: 'string', maxLength: 120, description: '仅 add_example 使用：示例来源或场景备注（可选，≤120 字）。' },
          example_id: { type: 'string', description: '仅 remove_example 使用：要删除的示例 id。' },
        },
        required: ['action'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: (args) => Boolean(args) && args.action === 'show',
      async execute(args) {
        if (!style || typeof style.show !== 'function') return fail('style_unavailable', '表达风格适配模块未接入。')
        const action = cleanString(args.action)
        const patch = {}
        if (typeof args.reply_length === 'string') patch.replyLength = args.reply_length
        if (typeof args.lists === 'string') patch.lists = args.lists
        if (typeof args.headings === 'string') patch.headings = args.headings
        if (typeof args.bold === 'string') patch.bold = args.bold
        if (typeof args.emoji === 'string') patch.emoji = args.emoji
        if (typeof args.colloquial === 'string') patch.colloquial = args.colloquial
        if (typeof args.scene_mode === 'string') patch.sceneMode = args.scene_mode
        if (Array.isArray(args.banned_phrases)) patch.bannedPhrases = args.banned_phrases
        if (typeof args.notes === 'string') patch.notes = args.notes
        try {
          if (action === 'show') return style.show()
          if (action === 'clear') {
            const cleared = await style.clear()
            if (cleared && cleared.ok) await recordAudit({ action: 'style.clear', count: 1 })
            return cleared
          }
          if (action === 'rebuild') {
            if (typeof style.rebuild !== 'function') return fail('style_unavailable', '表达风格适配模块未接入。')
            return await style.rebuild({ resetPreferences: args.reset_preferences === true })
          }
          if (action === 'set') {
            if (Object.keys(patch).length === 0) return fail('invalid_preferences', 'set 需要至少一个偏好字段。')
            return await style.set(patch)
          }
          if (action === 'add_example') {
            if (typeof style.addExample !== 'function') return fail('style_unavailable', '表达风格适配模块未接入。')
            return await style.addExample(cleanString(args.text), cleanString(args.source))
          }
          if (action === 'remove_example') {
            if (typeof style.removeExample !== 'function') return fail('style_unavailable', '表达风格适配模块未接入。')
            return await style.removeExample(cleanString(args.example_id))
          }
          return fail('invalid_action', `不支持的 action：${action}`)
        } catch (error) {
          const code = error && typeof error.code === 'string' ? error.code : 'style_error'
          return fail(code, error && error.message ? error.message : String(error))
        }
      },
    },
    {
      name: 'memory_feedback',
      description:
        '记录用户对记忆召回或表达风格的反馈。target 传记忆卡 id（verdict：ok 对 / wrong 不对 / forgot 不记得）或 "style"（verdict：ok / too_official 太官方 / too_long 太长 / too_many_lists 列表太多 / too_many_emoji emoji 太多）。记忆反馈写入该卡 extensions.feedback 并轻调 confidence（ok +0.05、wrong -0.1，夹取 0-1）；风格反馈写入 style-profile.json 的 feedback 并微调对应偏好（太官方→口语度上调一档、太长→short、列表太多→avoid、emoji 太多→下调一档）。用户说「说得不对/记错了/太官方了/别列点」或评价回忆准确性时使用。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', description: '记忆卡 id，或 "style"（表达风格反馈）。' },
          verdict: {
            type: 'string',
            enum: ['ok', 'wrong', 'forgot', 'too_official', 'too_long', 'too_many_lists', 'too_many_emoji'],
            description: '反馈类型：记忆卡用 ok/wrong/forgot；风格用 ok/too_official/too_long/too_many_lists/too_many_emoji。',
          },
          note: { type: 'string', maxLength: 200, description: '可选补充说明（≤200 字）。' },
        },
        required: ['target', 'verdict'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args) {
        const target = cleanString(args.target)
        const verdict = cleanString(args.verdict)
        const note = cleanString(args.note).slice(0, 200)
        if (!target) return fail('missing_target', 'target 不能为空：传记忆卡 id 或 "style"。')
        if (target === 'style') {
          if (!style || typeof style.feedback !== 'function') return fail('style_unavailable', '表达风格适配模块未接入。')
          try {
            return await style.feedback(verdict, note)
          } catch (error) {
            return fail('style_error', error && error.message ? error.message : String(error))
          }
        }
        if (!['ok', 'wrong', 'forgot'].includes(verdict)) {
          return fail('invalid_verdict', '对记忆卡的反馈只能是 ok / wrong / forgot。')
        }
        const record = store.get(target)
        if (!record) return fail('not_found', `没有 id 为 ${target} 的记忆卡。`)
        const at = new Date().toISOString()
        const extensions = record.extensions && typeof record.extensions === 'object' ? { ...record.extensions } : {}
        const stats =
          extensions.feedback && typeof extensions.feedback === 'object'
            ? { ...extensions.feedback }
            : { ok: 0, wrong: 0, forgot: 0 }
        stats[verdict] = (Number(stats[verdict]) || 0) + 1
        stats.lastVerdict = verdict
        stats.lastAt = at
        extensions.feedback = stats
        record.extensions = extensions
        if (verdict === 'ok' || verdict === 'wrong') {
          const current = normalizeUnitScore(record.confidence)
          if (current !== undefined) {
            const delta = verdict === 'ok' ? 0.05 : -0.1
            record.confidence = normalizeUnitScore(Math.round((current + delta) * 100) / 100)
          }
        }
        await store.put(record)
        const result = { ok: true, target, id: record.id, verdict, feedback: stats }
        if (typeof record.confidence === 'number') result.confidence = record.confidence
        if (typeof record.importance === 'number') result.importance = record.importance
        return result
      },
    },
    {
      name: 'memory_dashboard',
      description:
        '只读记忆管理看板：一次返回卡片与分层/预算、归档索引与向量、表达风格画像与偏好、反馈统计、体检结论与一句话摘要。用户问「记忆状态/看板/体检/最近怎么样」或需要总览时使用；不修改任何数据、不调用模型。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute() {
        try {
          return await buildDashboard({ store, config, archiveIndex, vectorIndex, style, now: Date.now() })
        } catch (error) {
          return fail('dashboard_failed', error && error.message ? error.message : String(error))
        }
      },
    },
  ]

  const registered = []
  for (const definition of definitions) {
    ctx.effect(() => ctx.tools.register(definition), `companion-memory: ${definition.name}`)
    registered.push(definition.name)
  }
  return registered
}

export function estimateSnapshotTokens(snapshot) {
  return estimateTokens(JSON.stringify(snapshot))
}
