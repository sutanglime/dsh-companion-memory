/**
 * 记忆体检（P2-2）：只读、纯计算的健康检查，为 `memory_checkup` 工具提供核心。
 *
 * 设计约束：
 *   - 只读：不写文件、不改 store / records / state、不调用 lifecyclePass、不调 LLM；
 *   - 确定性：不读取系统时钟（now 由调用方传入，缺省才退回 Date.now() 仅作兜底）；
 *     同样的输入 + 同样的 options 得到同样的报告（排序稳定）；
 *   - 低噪音：只报可操作的问题，同类问题合并成一条；所有列表都有上限，截断时明说。
 *
 * API：
 *   runCheckup(store, config, options?) -> report
 *     store    MemoryStore，或 { list(), state } 的最小假对象，或 records 数组；空值按空库处理
 *     config   原始或已经 resolveConfig() 的配置
 *     options  {
 *       now,                      // number | string | Date，体检基准时间
 *       nearDuplicateThreshold,   // 默认 0.7（词法 Jaccard）
 *       maxNearDuplicatePairs,    // 默认 8
 *       maxDuplicateKeys,         // 默认 10
 *       maxDanglingSources,       // 默认 10
 *       maxIdsPerIssue,           // 默认 12
 *       maxSuggestions,           // 默认 5
 *       nearDuplicateScanLimit,   // 默认 500，参与近重复扫描的有效卡上限
 *       maxNearCandidatePairs,    // 默认 20000，候选对计算的保护上限
 *     }
 *   formatCheckup(report) -> string   // 给工具/日志用的紧凑中文文本（纯函数）
 *   CHECKUP_OPTION_DEFAULTS           // 默认上限，常量冻结
 *
 * 报告字段：
 *   ok            体检是否正常完成；内部异常时为 false 并带 error，其余字段给出零值壳
 *   generatedAt   new Date(now).toISOString()，now 无法成日期时为 null
 *   healthy       无 high / medium 问题即 true（low 只是可选优化，不影响 healthy）
 *   issueCounts   { high, medium, low, total }（去重后的口径）
 *   counts        {
 *                   total, malformed, valid, superseded, otherStatus,
 *                   pinned, hot, cold,            // 有效卡分层，与 memory_status 口径一致
 *                   recallOnly, ongoingActive, ongoingExpired,
 *                   byType: { semantic, episodic, procedural },   // 有效卡，按 deriveMemoryType 归类
 *                   scores: { confidence: { present, valid, invalid, coverage },
 *                             importance: { present, valid, invalid, coverage } },
 *                   links: { sources, dangling },  // 有有效链接的有效卡数 / 悬空边数
 *                   privacy: { cardsWithSensitive, types }, // 疑似含敏感信息的有效卡数 / 按类型计数
 *                 }
 *   budget        {
 *                   mode: 'estimated',
 *                   snapshotTokens, snapshotBudget,     // 快照已用（pinned + hot，hot 含连续性）/ 总预算
 *                   pinnedTokens, pinnedBudget,         // 固定事实已用 token / 预算
 *                   hotTokens, hotBudget,               // 活跃快照已用 token（含连续性）/ 预算
 *                   continuityTokens,                   // 连续性状态占用（已计入 hotTokens）
 *                   recalledTokens, recalledBudget,     // 本轮快照不含临时召回，已用恒为 0；上限 480
 *                   pinnedUsed, pinnedLimit,            // 进入快照的固定事实条数 / 条数上限
 *                   hotUsed, hotLimit,                  // 进入快照的活跃条数 / 单轮条数上限
 *                   pinnedPool, pinnedExcluded,         // 固定事实候选总数 / 未能进入快照的条数
 *                   hotPoolSize, hotPoolLimit,          // 活跃候选池（不含固定）/ 池容量上限
 *                   perTopicLimit,                      // 每个主题最多进入快照的条数
 *                 }
 *   issues        [{ code, severity: 'high'|'medium'|'low', message, ids? }]
 *                 按 severity(high→medium→low)、code、ids、message 稳定排序并去重
 *   suggestions   [{ code, priority, action, count? }]，按 priority、count、code 排序，取最该做的 N 件
 *   omitted       因上限未列出的条数 { duplicateFactKeys, nearDuplicatePairs, danglingSources,
 *                 nearDuplicateScanRecords, nearDuplicateCandidateScan }
 *   limits        本次生效的 options 上限（便于调用方对账）
 *
 * 体检项与严重度：
 *   high    pinned_overflow                固定事实超限，有固定卡进不了快照
 *   medium  duplicate_fact_key             有效卡共用同一稳定 fact_key（event / 带日期键不算）
 *           missing_source                 有效卡没有 source_refs.excerpt
 *           dangling_link                  有效卡 links 指向不存在或非 valid 的记录
 *           superseded_incomplete          superseded 卡缺 superseded_by 或 valid_to
 *           valid_has_valid_to             valid 卡却带 valid_to
 *           empty_summary                  有效卡 summary 为空或非字符串
 *           sensitive_data                有效卡疑似含手机号/邮箱/证件号/银行卡/API 密钥等（只报计数与 id，不回显原值）
 *   low     near_duplicate_summary         有效卡摘要近重复（lexicalSimilarity >= 阈值）
 *           missing_valid_from             valid 卡缺 valid_from
 *           invalid_score                  confidence / importance 出现非 0..1 有限数
 *           invalid_memory_type            memory_type 不在 semantic/episodic/procedural 内
 *           ongoing_expired                valid 卡 ongoing_until 已过期（按传入的 now 判断）
 *           dangling_superseded_by         superseded_by 指向不存在或非 valid 的记录
 *           invalid_links                  links 不是字符串 id 数组
 *           malformed_record               非对象条目（只能是坏数据）
 *           missing_id                     记录缺有效 id
 *           unknown_status                 status 不是 valid / superseded
 *           snapshot_over_budget           固定 + 活跃占用超过快照总预算（buildSnapshot 不拦这个）
 *           checkup_truncated             有结果因上限未列出
 *   （ok=false 时另有 internal_error，仅表示体检自身失败）
 *
 * lead 集成建议（改动在 lib/tools.js，属于 lead 的写入范围）：
 *   1. `import { runCheckup } from './checkup.js'`
 *   2. 在 registerMemoryTools 的 definitions 数组末尾加一项，和 memory_status 并列：
 *        name: 'memory_checkup',
 *        description: '记忆体检：只读检查重复 fact_key、近重复摘要、悬空 links、缺出处、时间线不一致、分值与类型统计、快照预算；返回问题、建议与健康结论。',
 *        parameters: { type: 'object', additionalProperties: false, properties: {
 *          limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回多少条 issues，默认 20' },
 *          threshold: { type: 'number', minimum: 0, maximum: 1, description: '近重复摘要阈值，默认 0.7' },
 *        }, required: [] },
 *        output: TEXT_OUTPUT,
 *        isConcurrencySafe: () => true,
 *        async execute(args) {
 *          const report = runCheckup(store, config, { now: Date.now(), nearDuplicateThreshold: args.threshold })
 *          const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : 20
 *          return { ...report, issues: report.issues.slice(0, limit), issuesTruncated: report.issues.length > limit }
 *        }
 *      （TEXT_OUTPUT 的 render 会对返回值 JSON.stringify；不需要额外渲染。formatCheckup 可用于日志/摘要。）
 *   3. 不要先跑 runLifecycle()：它会写 store（heat / tier / pin_overflow / last_lifecycle_at），破坏“只读”。
 *      体检的 pinned 超限是按当前记录即时重算的，不依赖 store.state.pin_overflow（那个可能过期）。
 *   4. 本模块对 buildSnapshot 传入的是记录浅拷贝，buildSnapshot 给缺 heat 的记录补 heat 只落在拷贝上，
 *      不会污染真实记录（测试已覆盖）。若以后 buildSnapshot 改成修改嵌套字段，需要在本模块同步改为深拷贝。
 *   5. 空库 / 坏数据不会抛错（除非 store.list() 本身抛错，此时返回 ok:false + internal_error）。
 */

import { buildSnapshot, isStableFactKey, lexicalSimilarity, resolveConfig, tokenize } from './engine.js'
import { MEMORY_TYPES, UNIT_SCORE_FIELDS, deriveMemoryType } from './model.js'
import { SENSITIVE_LABELS, scanRecordSensitive } from './privacy.js'

/** options 的默认值与硬上限（冻结，调用方只读）。 */
export const CHECKUP_OPTION_DEFAULTS = Object.freeze({
  nearDuplicateThreshold: 0.7,
  maxNearDuplicatePairs: 8,
  maxDuplicateKeys: 10,
  maxDanglingSources: 10,
  maxIdsPerIssue: 12,
  maxSuggestions: 5,
  nearDuplicateScanLimit: 500,
  maxNearCandidatePairs: 20000,
})

const SEVERITY_RANK = Object.freeze({ high: 0, medium: 1, low: 2 })
const KNOWN_STATUSES = new Set(['valid', 'superseded'])

/** 问题 code -> 建议动作与优先级；未知 code 回退到该 code 的最高严重度与通用动作。 */
const SUGGESTION_LIBRARY = Object.freeze({
  pinned_overflow: {
    priority: 'high',
    action: '精简或合并固定事实，或调大 budgets.pinnedTokens / selection.maxPinnedItems，确保所有固定项都能进入快照。',
  },
  duplicate_fact_key: {
    priority: 'medium',
    action: '合并同一稳定 fact_key 的重复有效卡：保留最新一条，其余通过更正/显式 supersedes 标记为 superseded。',
  },
  missing_source: {
    priority: 'medium',
    action: '为无出处的有效卡补充 source_refs.excerpt（用户原话）；无法追溯的记忆建议删除或重新记录。',
  },
  dangling_link: {
    priority: 'medium',
    action: '修正或移除指向不存在 / 非 valid 记录的 links；目标已被替代时改链到它的替代卡。',
  },
  superseded_incomplete: {
    priority: 'medium',
    action: '补齐 superseded 卡的 superseded_by 与 valid_to，保持时间线完整、可追溯。',
  },
  valid_has_valid_to: {
    priority: 'medium',
    action: '有效卡不应带 valid_to：确认是否已过期；是则标记 superseded，否则清除 valid_to。',
  },
  empty_summary: {
    priority: 'medium',
    action: '为空摘要的有效卡补写一句话摘要，或删除该卡；摘要为空无法被正常渲染与召回。',
  },
  sensitive_data: {
    priority: 'medium',
    action:
      '核对体检列出的疑似敏感信息卡片：用 memory_remember 更正或 memory_forget 删除；导出时加 redact:true 可对手机号/邮箱/证件号/银行卡/API 密钥等脱敏。',
  },
  near_duplicate_summary: {
    priority: 'low',
    action: '核对摘要近重复的卡是否描述同一事实：是则合并，否则补充区分性细节。',
  },
  missing_valid_from: {
    priority: 'low',
    action: '为缺少 valid_from 的有效卡补充有效起点（ISO 时间），便于时间线排序与冲突判断。',
  },
  invalid_score: {
    priority: 'low',
    action: '把 confidence / importance 规范为 0..1 的有限数或删除非法值；下次加载或写入时也会自动规范化。',
  },
  invalid_memory_type: {
    priority: 'low',
    action: '把 memory_type 设为 semantic / episodic / procedural 之一；非法值只影响统计口径。',
  },
  ongoing_expired: {
    priority: 'low',
    action: '复核已到期的 ongoing_until：已完成就清空该字段，仍在进行中则延期。',
  },
  dangling_superseded_by: {
    priority: 'low',
    action: 'superseded_by 指向的记录已不存在或非 valid：补建替代卡、修正指向，或清理旧卡的该字段。',
  },
  invalid_links: {
    priority: 'low',
    action: 'links 应为字符串 id 数组；把非数组 / 非字符串项整理成有效的 id 列表。',
  },
  malformed_record: {
    priority: 'low',
    action: 'records 中出现非对象条目：检查 records.json 是否有损坏数据，坏条目不会被召回。',
  },
  missing_id: {
    priority: 'low',
    action: '为缺少 id 的记录补齐唯一 id，否则无法被链接、更正或删除。',
  },
  unknown_status: {
    priority: 'low',
    action: '把 status 规范为 valid 或 superseded；其他状态的记录不参与召回与体检。',
  },
  snapshot_over_budget: {
    priority: 'low',
    action: '固定 + 活跃快照占用超过 memorySnapshotTokens 总预算：调小 budgets.pinnedTokens / hotTokens，或调大总预算。',
  },
  checkup_truncated: {
    priority: 'low',
    action: '体检输出被上限截断：先处理已列出的问题，或调大 options 上限后重新体检。',
  },
  internal_error: {
    priority: 'high',
    action: '先确认 store.list() 与 store.state 可读，再重新运行体检。',
  },
})

function compareText(a, b) {
  const left = String(a ?? '')
  const right = String(b ?? '')
  return left < right ? -1 : left > right ? 1 : 0
}

function sortIds(ids) {
  return [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].sort(compareText)
}

function isRecordObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function statusOf(record) {
  return typeof record.status === 'string' ? record.status : '(missing)'
}

/** “有值”：非 null/undefined，字符串需非空白；数字 0 也算有值。 */
function hasValue(value) {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return value.trim().length > 0
  return true
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** 仅当 ongoing_until 是字符串时才解析，避免把对象/数组误当日期。 */
function deadlineOf(record) {
  return typeof record.ongoing_until === 'string' ? Date.parse(record.ongoing_until) : NaN
}

/** 与 engine.js 的 lastMentionOf 同口径；只用于固定池排序，和 buildSnapshot 保持一致。 */
function lastMentionOf(record) {
  const at = Date.parse(record.last_user_mention_at ?? record.created_at)
  return Number.isFinite(at) ? at : 0
}

function resolveNow(value) {
  if (value instanceof Date) {
    const ms = value.getTime()
    if (Number.isFinite(ms)) return ms
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return Date.now()
}

function intOption(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  if (rounded < min) return fallback
  return Math.min(rounded, max)
}

function numberOption(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/** 只读取出记录数组：支持 MemoryStore、{ list() } 假 store、records 数组 / Map、null。 */
function listRecords(store) {
  if (Array.isArray(store)) return store
  if (!store || typeof store !== 'object') return []
  if (typeof store.list === 'function') {
    const list = store.list()
    return Array.isArray(list) ? list : []
  }
  if (Array.isArray(store.records)) return store.records
  if (store.records instanceof Map) return [...store.records.values()]
  return []
}

function readState(store) {
  if (!store || typeof store !== 'object') return {}
  const state = store.state
  return isRecordObject(state) ? state : {}
}

/** 连续性状态只取 buildSnapshot 关心的字符串字段，坏类型一律按空/默认值处理。 */
function readEntity(state) {
  const raw = isRecordObject(state.entity) ? state.entity : {}
  return {
    base_persona: typeof raw.base_persona === 'string' ? raw.base_persona : '',
    current_state: typeof raw.current_state === 'string' ? raw.current_state : '',
    state_version: raw.state_version ?? 1,
    updated_at: raw.updated_at ?? null,
  }
}

function extractEntries(rawList) {
  const objects = []
  let malformed = 0
  for (let index = 0; index < rawList.length; index += 1) {
    const record = rawList[index]
    if (!isRecordObject(record)) {
      malformed += 1
      continue
    }
    objects.push({ record, index, id: isNonEmptyString(record.id) ? record.id.trim() : `#${index}` })
  }
  return { objects, malformed }
}

function joinIds(ids, max = 5) {
  const list = Array.isArray(ids) ? ids : []
  const shown = list.slice(0, max)
  if (list.length > shown.length) return `${shown.join('、')} 等 ${list.length} 条`
  return shown.join('、')
}

function zeroCounts() {
  return {
    total: 0,
    malformed: 0,
    valid: 0,
    superseded: 0,
    otherStatus: 0,
    pinned: 0,
    hot: 0,
    cold: 0,
    recallOnly: 0,
    ongoingActive: 0,
    ongoingExpired: 0,
    byType: { semantic: 0, episodic: 0, procedural: 0 },
    scores: {
      confidence: { present: 0, valid: 0, invalid: 0, coverage: 0 },
      importance: { present: 0, valid: 0, invalid: 0, coverage: 0 },
    },
    links: { sources: 0, dangling: 0 },
  }
}

/**
 * 运行一次记忆体检。纯只读：不修改传入的 store / records / state。
 * @param {object|Array|null} store
 * @param {object} [config]
 * @param {object} [options]
 * @returns {object} 结构化报告（字段见文件头）
 */
export function runCheckup(store, config, options = {}) {
  const settings = isRecordObject(options) ? options : {}
  const now = resolveNow(settings.now)
  const generatedAt = Number.isFinite(new Date(now).getTime()) ? new Date(now).toISOString() : null

  try {
    const resolved = resolveConfig(config)
    const limits = {
      nearDuplicateThreshold: numberOption(
        settings.nearDuplicateThreshold,
        CHECKUP_OPTION_DEFAULTS.nearDuplicateThreshold,
        0,
        1,
      ),
      maxNearDuplicatePairs: intOption(settings.maxNearDuplicatePairs, CHECKUP_OPTION_DEFAULTS.maxNearDuplicatePairs, 0, 200),
      maxDuplicateKeys: intOption(settings.maxDuplicateKeys, CHECKUP_OPTION_DEFAULTS.maxDuplicateKeys, 0, 200),
      maxDanglingSources: intOption(settings.maxDanglingSources, CHECKUP_OPTION_DEFAULTS.maxDanglingSources, 0, 200),
      maxIdsPerIssue: intOption(settings.maxIdsPerIssue, CHECKUP_OPTION_DEFAULTS.maxIdsPerIssue, 1, 200),
      maxSuggestions: intOption(settings.maxSuggestions, CHECKUP_OPTION_DEFAULTS.maxSuggestions, 0, 50),
      nearDuplicateScanLimit: intOption(
        settings.nearDuplicateScanLimit,
        CHECKUP_OPTION_DEFAULTS.nearDuplicateScanLimit,
        1,
        5000,
      ),
      maxNearCandidatePairs: intOption(
        settings.maxNearCandidatePairs,
        CHECKUP_OPTION_DEFAULTS.maxNearCandidatePairs,
        1,
        200000,
      ),
    }

    const rawList = listRecords(store)
    const state = readState(store)
    const { objects, malformed } = extractEntries(rawList)
    const objectEntries = [...objects].sort((a, b) => compareText(a.id, b.id) || a.index - b.index)
    const validEntries = objectEntries.filter((entry) => statusOf(entry.record) === 'valid')
    const supersededEntries = objectEntries.filter((entry) => statusOf(entry.record) === 'superseded')

    const knownById = new Map()
    for (const entry of objectEntries) if (!knownById.has(entry.id)) knownById.set(entry.id, entry)
    const validById = new Map()
    for (const entry of validEntries) if (!validById.has(entry.id)) validById.set(entry.id, entry)

    const issues = []
    const omitted = {
      duplicateFactKeys: 0,
      nearDuplicatePairs: 0,
      danglingSources: 0,
      nearDuplicateScanRecords: 0,
      nearDuplicateCandidateScan: 0,
    }
    const capIds = (ids) => sortIds(ids).slice(0, limits.maxIdsPerIssue)
    /** 登记问题：ids 会排序去重并截断到 maxIdsPerIssue。 */
    const addIssue = (code, severity, message, ids) => {
      const issue = { code, severity, message }
      if (Array.isArray(ids) && ids.length > 0) issue.ids = capIds(ids)
      issues.push(issue)
    }

    // ------------------------------------------------------------------
    // 统计：类型分布、分值覆盖、分层与进行中事项
    // ------------------------------------------------------------------
    const byType = { semantic: 0, episodic: 0, procedural: 0 }
    const scores = {}
    for (const field of UNIT_SCORE_FIELDS) scores[field] = { present: 0, valid: 0, invalid: 0, coverage: 0 }
    const invalidScoreIds = []
    const invalidMemoryTypeIds = []
    const expiredOngoingIds = []
    let pinnedCount = 0
    let hotCount = 0
    let coldCount = 0
    let recallOnlyCount = 0
    let ongoingActive = 0
    let ongoingExpired = 0

    for (const entry of validEntries) {
      const record = entry.record
      byType[deriveMemoryType(record)] += 1
      if (hasValue(record.memory_type) && !MEMORY_TYPES.includes(String(record.memory_type).trim().toLowerCase())) {
        invalidMemoryTypeIds.push(entry.id)
      }
      let hasInvalidScore = false
      for (const field of UNIT_SCORE_FIELDS) {
        const stat = scores[field]
        const value = record[field]
        if (value === undefined) continue
        stat.present += 1
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) stat.valid += 1
        else {
          stat.invalid += 1
          hasInvalidScore = true
        }
      }
      if (hasInvalidScore) invalidScoreIds.push(entry.id)

      if (record.pinned || record.tier === 'pinned') pinnedCount += 1
      else if (record.tier === 'hot') hotCount += 1
      else coldCount += 1
      if (record.recall_only === true) recallOnlyCount += 1

      const deadline = deadlineOf(record)
      if (Number.isFinite(deadline)) {
        if (deadline > now) ongoingActive += 1
        else {
          ongoingExpired += 1
          expiredOngoingIds.push(entry.id)
        }
      }
    }
    for (const field of UNIT_SCORE_FIELDS) {
      const stat = scores[field]
      stat.coverage = validEntries.length > 0 ? Number((stat.valid / validEntries.length).toFixed(4)) : 0
    }

    // ------------------------------------------------------------------
    // 隐私：敏感信息检测（P2-4）；只报类型计数与卡片 id，不回显原值
    // ------------------------------------------------------------------
    const sensitiveCardIds = []
    const sensitiveByType = {}
    for (const entry of validEntries) {
      const scan = scanRecordSensitive(entry.record)
      if (scan.total === 0) continue
      sensitiveCardIds.push(entry.id)
      for (const type of Object.keys(scan.types)) {
        sensitiveByType[type] = (sensitiveByType[type] ?? 0) + 1
      }
    }
    if (sensitiveCardIds.length > 0) {
      const parts = Object.entries(sensitiveByType).map(([type, count]) => `${SENSITIVE_LABELS[type] ?? type} ${count} 张`)
      addIssue(
        'sensitive_data',
        'medium',
        `${sensitiveCardIds.length} 张有效卡疑似包含敏感信息（${parts.join('、')}）；报告不回显原值，建议核对后更正或删除，导出时可用 redact:true 脱敏。`,
        sensitiveCardIds,
      )
    }

    // ------------------------------------------------------------------
    // 稳定 fact_key 重复（event / 带日期键不算）
    // ------------------------------------------------------------------
    const factGroups = new Map()
    for (const entry of validEntries) {
      const record = entry.record
      const types = record.facets && Array.isArray(record.facets.types) ? record.facets.types : []
      if (!isStableFactKey(record.fact_key, types)) continue
      const key = record.fact_key.trim().toLowerCase()
      const group = factGroups.get(key) ?? { key, display: record.fact_key.trim(), ids: [] }
      group.ids.push(entry.id)
      factGroups.set(key, group)
    }
    const duplicateGroups = [...factGroups.values()]
      .filter((group) => group.ids.length > 1)
      .sort((a, b) => compareText(a.key, b.key))
    for (const group of duplicateGroups.slice(0, limits.maxDuplicateKeys)) {
      const ids = sortIds(group.ids)
      addIssue(
        'duplicate_fact_key',
        'medium',
        `稳定 fact_key "${group.display}" 有 ${ids.length} 张有效卡（${joinIds(ids)}）：应只保留一条当前值，其余标记 superseded。`,
        ids,
      )
    }
    omitted.duplicateFactKeys = Math.max(0, duplicateGroups.length - limits.maxDuplicateKeys)

    // ------------------------------------------------------------------
    // 摘要近重复：先按共享 token 取候选对，再用 lexicalSimilarity 复核
    // ------------------------------------------------------------------
    const nearEntries = validEntries.filter((entry) => isNonEmptyString(entry.record.summary))
    const scanEntries = nearEntries.slice(0, limits.nearDuplicateScanLimit)
    omitted.nearDuplicateScanRecords = nearEntries.length - scanEntries.length
    const tokenOwners = new Map()
    for (let i = 0; i < scanEntries.length; i += 1) {
      for (const token of tokenize(scanEntries[i].record.summary)) {
        let owners = tokenOwners.get(token)
        if (!owners) {
          owners = []
          tokenOwners.set(token, owners)
        }
        owners.push(i)
      }
    }
    const candidatePairs = new Set()
    let candidateLimitReached = false
    for (const owners of tokenOwners.values()) {
      if (owners.length < 2) continue
      for (let x = 0; x < owners.length && !candidateLimitReached; x += 1) {
        for (let y = x + 1; y < owners.length; y += 1) {
          candidatePairs.add(`${owners[x]}:${owners[y]}`)
          if (candidatePairs.size >= limits.maxNearCandidatePairs) {
            candidateLimitReached = true
            break
          }
        }
      }
      if (candidateLimitReached) break
    }
    omitted.nearDuplicateCandidateScan = candidateLimitReached ? 1 : 0
    const nearPairs = []
    for (const key of candidatePairs) {
      const [i, j] = key.split(':').map(Number)
      const left = scanEntries[i]
      const right = scanEntries[j]
      if (!left || !right || left.id === right.id) continue
      const similarity = lexicalSimilarity(left.record.summary, right.record.summary)
      if (similarity < limits.nearDuplicateThreshold) continue
      nearPairs.push({ ids: sortIds([left.id, right.id]), similarity })
    }
    nearPairs.sort((a, b) => b.similarity - a.similarity || compareText(a.ids.join(','), b.ids.join(',')))
    for (const pair of nearPairs.slice(0, limits.maxNearDuplicatePairs)) {
      addIssue(
        'near_duplicate_summary',
        'low',
        `摘要近重复（词法相似度 ${pair.similarity.toFixed(2)}）：${pair.ids.join(' 与 ')}。请核对是否描述同一事实。`,
        pair.ids,
      )
    }
    omitted.nearDuplicatePairs = Math.max(0, nearPairs.length - limits.maxNearDuplicatePairs)

    // ------------------------------------------------------------------
    // links：有效卡上的悬空链接 / 非法 links 结构
    // ------------------------------------------------------------------
    const invalidLinkIds = []
    const danglingGroups = []
    let linkSources = 0
    let danglingEdges = 0
    for (const entry of validEntries) {
      const links = entry.record.links
      if (links === undefined || links === null) continue
      if (!Array.isArray(links)) {
        invalidLinkIds.push(entry.id)
        continue
      }
      if (links.length === 0) continue
      const targets = []
      let hasBadEntry = false
      for (const raw of links) {
        if (typeof raw !== 'string') {
          hasBadEntry = true
          continue
        }
        const target = raw.trim()
        if (!target) {
          hasBadEntry = true
          continue
        }
        targets.push(target)
      }
      if (hasBadEntry) invalidLinkIds.push(entry.id)
      const uniqueTargets = sortIds(targets)
      if (uniqueTargets.length === 0) continue
      linkSources += 1
      const missing = uniqueTargets.filter((target) => !validById.has(target))
      if (missing.length === 0) continue
      danglingEdges += missing.length
      const descriptions = missing.map((target) => {
        const known = knownById.get(target)
        if (!known) return `${target}（不存在）`
        const status = statusOf(known.record)
        const replacement = isNonEmptyString(known.record.superseded_by) ? known.record.superseded_by.trim() : ''
        return replacement ? `${target}（${status}，可改链到 ${replacement}）` : `${target}（${status}）`
      })
      danglingGroups.push({ sourceId: entry.id, targetIds: missing, descriptions })
    }
    for (const group of danglingGroups.slice(0, limits.maxDanglingSources)) {
      const maxTargets = Math.max(1, limits.maxIdsPerIssue - 1)
      const shown = group.descriptions.slice(0, maxTargets)
      const more = group.targetIds.length > shown.length ? ` 等 ${group.targetIds.length} 个目标` : ''
      addIssue(
        'dangling_link',
        'medium',
        `记忆卡 ${group.sourceId} 的 links 指向无效目标：${shown.join('、')}${more}。`,
        [group.sourceId, ...group.targetIds],
      )
    }
    omitted.danglingSources = Math.max(0, danglingGroups.length - limits.maxDanglingSources)
    if (invalidLinkIds.length > 0) {
      const ids = capIds(invalidLinkIds)
      addIssue(
        'invalid_links',
        'low',
        `${sortIds(invalidLinkIds).length} 张有效卡的 links 不是字符串 id 数组（非法项已忽略）：${joinIds(ids)}。`,
        ids,
      )
    }

    // ------------------------------------------------------------------
    // 出处、摘要、valid_from、valid_to、时间线
    // ------------------------------------------------------------------
    const missingSourceIds = []
    const emptySummaryIds = []
    const missingValidFromIds = []
    const validWithValidToIds = []
    for (const entry of validEntries) {
      const record = entry.record
      const refs = Array.isArray(record.source_refs) ? record.source_refs : []
      const hasExcerpt = refs.some((ref) => isRecordObject(ref) && isNonEmptyString(ref.excerpt))
      if (!hasExcerpt) missingSourceIds.push(entry.id)
      if (!isNonEmptyString(record.summary)) emptySummaryIds.push(entry.id)
      if (!isNonEmptyString(record.valid_from)) missingValidFromIds.push(entry.id)
      if (hasValue(record.valid_to)) validWithValidToIds.push(entry.id)
    }
    if (missingSourceIds.length > 0) {
      const total = sortIds(missingSourceIds).length
      addIssue(
        'missing_source',
        'medium',
        `${total} 张有效卡缺少可追溯出处（source_refs 为空或无 excerpt）：${joinIds(sortIds(missingSourceIds))}。`,
        capIds(missingSourceIds),
      )
    }
    if (emptySummaryIds.length > 0) {
      const total = sortIds(emptySummaryIds).length
      addIssue(
        'empty_summary',
        'medium',
        `${total} 张有效卡缺少摘要（summary 为空或非字符串），无法被正常渲染与召回：${joinIds(sortIds(emptySummaryIds))}。`,
        capIds(emptySummaryIds),
      )
    }
    if (missingValidFromIds.length > 0) {
      const total = sortIds(missingValidFromIds).length
      addIssue(
        'missing_valid_from',
        'low',
        `${total} 张有效卡缺少 valid_from：${joinIds(sortIds(missingValidFromIds))}。`,
        capIds(missingValidFromIds),
      )
    }
    if (validWithValidToIds.length > 0) {
      const total = sortIds(validWithValidToIds).length
      addIssue(
        'valid_has_valid_to',
        'medium',
        `${total} 张有效卡仍带 valid_to（有效卡不应有失效时间；若已过期请标记 superseded）：${joinIds(sortIds(validWithValidToIds))}。`,
        capIds(validWithValidToIds),
      )
    }

    const incompleteSupersededIds = []
    const danglingSupersededIds = []
    const danglingSupersededPairs = []
    let missingSupersededByCount = 0
    let missingValidToCount = 0
    for (const entry of supersededEntries) {
      const record = entry.record
      const hasSupersededBy = isNonEmptyString(record.superseded_by)
      const hasValidTo = hasValue(record.valid_to)
      if (!hasSupersededBy) missingSupersededByCount += 1
      if (!hasValidTo) missingValidToCount += 1
      if (!hasSupersededBy || !hasValidTo) incompleteSupersededIds.push(entry.id)
      if (hasSupersededBy) {
        const target = record.superseded_by.trim()
        if (!validById.has(target)) {
          danglingSupersededPairs.push(`${entry.id}→${target}`)
          danglingSupersededIds.push(entry.id, target)
        }
      }
    }
    if (incompleteSupersededIds.length > 0) {
      const total = sortIds(incompleteSupersededIds).length
      addIssue(
        'superseded_incomplete',
        'medium',
        `${total} 张 superseded 卡时间线不完整（缺 superseded_by ${missingSupersededByCount} 张、缺 valid_to ${missingValidToCount} 张）：${joinIds(sortIds(incompleteSupersededIds))}。`,
        capIds(incompleteSupersededIds),
      )
    }
    if (danglingSupersededPairs.length > 0) {
      const shownPairs = danglingSupersededPairs.slice(0, 5)
      const more = danglingSupersededPairs.length > shownPairs.length ? ` 等 ${danglingSupersededPairs.length} 组` : ''
      addIssue(
        'dangling_superseded_by',
        'low',
        `${danglingSupersededPairs.length} 张 superseded 卡的 superseded_by 指向不存在或非 valid 的记录：${shownPairs.join('、')}${more}。`,
        danglingSupersededIds,
      )
    }

    // ------------------------------------------------------------------
    // 进行中到期、非法类型、非法分值
    // ------------------------------------------------------------------
    if (expiredOngoingIds.length > 0) {
      const total = sortIds(expiredOngoingIds).length
      addIssue(
        'ongoing_expired',
        'low',
        `${total} 张有效卡的 ongoing_until 已过期（按传入的 now 判断）：${joinIds(sortIds(expiredOngoingIds))}。可复核是否已完成或延期。`,
        capIds(expiredOngoingIds),
      )
    }
    if (invalidMemoryTypeIds.length > 0) {
      const total = sortIds(invalidMemoryTypeIds).length
      addIssue(
        'invalid_memory_type',
        'low',
        `${total} 张有效卡的 memory_type 不是 semantic/episodic/procedural（统计已按 facets.types 推导）：${joinIds(sortIds(invalidMemoryTypeIds))}。`,
        capIds(invalidMemoryTypeIds),
      )
    }
    if (invalidScoreIds.length > 0) {
      const total = sortIds(invalidScoreIds).length
      addIssue(
        'invalid_score',
        'low',
        `${total} 张有效卡的 confidence / importance 存在非法值（应为 0..1 的有限数）：${joinIds(sortIds(invalidScoreIds))}。`,
        capIds(invalidScoreIds),
      )
    }

    // ------------------------------------------------------------------
    // 坏数据：非对象条目、缺 id、未知 status
    // ------------------------------------------------------------------
    if (malformed > 0) {
      addIssue('malformed_record', 'low', `records 中有 ${malformed} 条非对象条目，已跳过（不会被召回）。`)
    }
    const missingIdEntries = objectEntries.filter((entry) => !isNonEmptyString(entry.record.id))
    if (missingIdEntries.length > 0) {
      addIssue(
        'missing_id',
        'low',
        `${missingIdEntries.length} 条记录缺少有效 id（用 #序号 临时标记）：${joinIds(missingIdEntries.map((entry) => entry.id))}。`,
        missingIdEntries.map((entry) => entry.id),
      )
    }
    const unknownStatusEntries = objectEntries.filter((entry) => !KNOWN_STATUSES.has(statusOf(entry.record)))
    if (unknownStatusEntries.length > 0) {
      addIssue(
        'unknown_status',
        'low',
        `${unknownStatusEntries.length} 条记录的 status 不是 valid / superseded（不参与召回与有效卡体检）：${joinIds(unknownStatusEntries.map((entry) => entry.id))}。`,
        unknownStatusEntries.map((entry) => entry.id),
      )
    }

    // ------------------------------------------------------------------
    // 快照预算：用记录浅拷贝喂给 buildSnapshot，避免它给缺 heat 的记录补 heat 时改到真实记录
    // ------------------------------------------------------------------
    const safeEntity = readEntity(state)
    const snapshotInput = {
      list: () => objects.map((entry) => ({ ...entry.record })),
      state: { entity: { ...safeEntity } },
    }
    const snapshot = buildSnapshot(snapshotInput, resolved, now)
    const snapshotTokens = snapshot.tokens ?? {}
    const budgets = snapshotTokens.budgets ?? {}
    const pinnedTokens = Number.isFinite(snapshotTokens.pinned) ? snapshotTokens.pinned : 0
    const hotTokens = Number.isFinite(snapshotTokens.hot) ? snapshotTokens.hot : 0
    const continuityTokens = Number.isFinite(snapshotTokens.continuity) ? snapshotTokens.continuity : 0
    const snapshotBudget = Number.isFinite(budgets.snapshot) ? budgets.snapshot : resolved.budgets.memorySnapshotTokens
    const pinnedBudget = Number.isFinite(budgets.pinned) ? budgets.pinned : resolved.budgets.pinnedTokens
    const hotBudget = Number.isFinite(budgets.hot) ? budgets.hot : resolved.budgets.hotTokens
    const recalledBudget = Number.isFinite(budgets.recalled) ? budgets.recalled : resolved.budgets.recalledTokens
    const snapshotUsed = pinnedTokens + hotTokens

    const pinnedPool = validEntries.filter((entry) => entry.record.pinned || entry.record.tier === 'pinned')
    const sortedPinned = [...pinnedPool].sort(
      (a, b) => lastMentionOf(a.record) - lastMentionOf(b.record) || compareText(a.id, b.id) || a.index - b.index,
    )
    // buildSnapshot 对固定池是按排序顺序“装不下就 break”，所以快照里的固定项一定是池子的前缀。
    const pinnedShown = Array.isArray(snapshot.pinned) ? snapshot.pinned.length : 0
    const pinnedExcluded = sortedPinned.slice(Math.min(pinnedShown, sortedPinned.length))
    const hotPoolSize = validEntries.filter(
      (entry) =>
        !(entry.record.pinned || entry.record.tier === 'pinned') &&
        entry.record.tier === 'hot' &&
        !entry.record.recall_only,
    ).length

    const budget = {
      mode: 'estimated',
      snapshotTokens: snapshotUsed,
      snapshotBudget,
      pinnedTokens,
      pinnedBudget,
      hotTokens,
      hotBudget,
      continuityTokens,
      recalledTokens: 0,
      recalledBudget,
      pinnedUsed: pinnedShown,
      pinnedLimit: resolved.selection.maxPinnedItems,
      hotUsed: Array.isArray(snapshot.hot) ? snapshot.hot.length : 0,
      hotLimit: resolved.selection.maxHotItemsPerRequest,
      pinnedPool: sortedPinned.length,
      pinnedExcluded: pinnedExcluded.length,
      hotPoolSize,
      hotPoolLimit: resolved.selection.maxHotPoolItems,
      perTopicLimit: resolved.selection.maxHotItemsPerTopic,
    }

    if (pinnedExcluded.length > 0) {
      const causes = []
      if (sortedPinned.length > resolved.selection.maxPinnedItems) {
        causes.push(`条数上限 ${resolved.selection.maxPinnedItems}`)
      }
      if (pinnedShown < Math.min(sortedPinned.length, resolved.selection.maxPinnedItems)) {
        causes.push(`token 预算 ${pinnedTokens}/${pinnedBudget}`)
      }
      const excludedIds = sortIds(pinnedExcluded.map((entry) => entry.id))
      const maxExcluded = sortedPinned.length
      addIssue(
        'pinned_overflow',
        'high',
        `固定事实超出快照上限：固定 ${maxExcluded} 条，仅 ${pinnedShown} 条进入快照（${causes.join('、') || '上限'}）；未进入的：${joinIds(excludedIds)}。`,
        excludedIds,
      )
    }
    if (snapshotUsed > snapshotBudget) {
      addIssue(
        'snapshot_over_budget',
        'low',
        `快照实际占用 ${snapshotUsed} tokens 超过总预算 ${snapshotBudget}：固定 ${pinnedTokens}/${pinnedBudget}、活跃 ${hotTokens}/${hotBudget}（含连续性 ${continuityTokens}）。`,
      )
    }

    // ------------------------------------------------------------------
    // 截断提示、去重、排序、建议
    // ------------------------------------------------------------------
    const truncatedBits = []
    if (omitted.duplicateFactKeys > 0) truncatedBits.push(`重复 fact_key 分组 ${omitted.duplicateFactKeys} 个`)
    if (omitted.nearDuplicatePairs > 0) truncatedBits.push(`近重复对 ${omitted.nearDuplicatePairs} 对`)
    if (omitted.danglingSources > 0) truncatedBits.push(`悬空链接来源 ${omitted.danglingSources} 条`)
    if (omitted.nearDuplicateScanRecords > 0) {
      truncatedBits.push(`未参与近重复扫描的有效卡 ${omitted.nearDuplicateScanRecords} 张`)
    }
    if (omitted.nearDuplicateCandidateScan > 0) truncatedBits.push('近重复候选对扫描提前达到保护上限')
    if (truncatedBits.length > 0) {
      addIssue(
        'checkup_truncated',
        'low',
        `体检结果已截断（${truncatedBits.join('、')}）；可先处理已列出的问题，或调大 options 里的上限。`,
      )
    }

    // 去重（code + ids + message 全同才算重复）+ 稳定排序
    const seen = new Set()
    const uniqueIssues = []
    for (const issue of issues) {
      const key = `${issue.code}\u0000${(issue.ids ?? []).join('\u0000')}\u0000${issue.message}`
      if (seen.has(key)) continue
      seen.add(key)
      uniqueIssues.push(issue)
    }
    uniqueIssues.sort(
      (a, b) =>
        (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) ||
        compareText(a.code, b.code) ||
        compareText((a.ids ?? []).join(','), (b.ids ?? []).join(',')) ||
        compareText(a.message, b.message),
    )

    const issueCounts = { high: 0, medium: 0, low: 0, total: uniqueIssues.length }
    for (const issue of uniqueIssues) {
      if (issueCounts[issue.severity] !== undefined) issueCounts[issue.severity] += 1
    }

    // 建议：每个 code 一条，取最该做的 maxSuggestions 件
    const byCode = new Map()
    for (const issue of uniqueIssues) {
      const item = byCode.get(issue.code) ?? { code: issue.code, priority: issue.severity, count: 0 }
      item.count += 1
      if ((SEVERITY_RANK[issue.severity] ?? 9) < (SEVERITY_RANK[item.priority] ?? 9)) item.priority = issue.severity
      byCode.set(issue.code, item)
    }
    const suggestions = [...byCode.values()]
      .map((item) => {
        const library = SUGGESTION_LIBRARY[item.code]
        return {
          code: item.code,
          priority: library ? library.priority : item.priority,
          action: library ? library.action : `查看并处理 ${item.code} 相关记录后重新体检。`,
          count: item.count,
        }
      })
      .sort(
        (a, b) =>
          (SEVERITY_RANK[a.priority] ?? 9) - (SEVERITY_RANK[b.priority] ?? 9) ||
          b.count - a.count ||
          compareText(a.code, b.code),
      )
      .slice(0, limits.maxSuggestions)

    const counts = {
      total: rawList.length,
      malformed,
      valid: validEntries.length,
      superseded: supersededEntries.length,
      otherStatus: objects.length - validEntries.length - supersededEntries.length,
      pinned: pinnedCount,
      hot: hotCount,
      cold: coldCount,
      recallOnly: recallOnlyCount,
      ongoingActive,
      ongoingExpired,
      byType,
      scores,
      links: { sources: linkSources, dangling: danglingEdges },
      privacy: { cardsWithSensitive: sensitiveCardIds.length, types: sensitiveByType },
    }
    const healthy = issueCounts.high + issueCounts.medium === 0

    return {
      ok: true,
      generatedAt,
      counts,
      budget,
      issues: uniqueIssues,
      issueCounts,
      suggestions,
      omitted,
      limits,
      healthy,
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    return {
      ok: false,
      generatedAt,
      error: message,
      counts: zeroCounts(),
      budget: {},
      issues: [{ code: 'internal_error', severity: 'high', message: `体检过程出错：${message}` }],
      issueCounts: { high: 1, medium: 0, low: 0, total: 1 },
      suggestions: [{ code: 'internal_error', ...SUGGESTION_LIBRARY.internal_error }],
      omitted: {},
      limits: {},
      healthy: false,
    }
  }
}

/**
 * 把体检报告格式化成紧凑的中文文本（纯函数，无 IO），供工具输出摘要、日志或人工查看。
 * @param {object} report runCheckup 的返回值
 * @returns {string}
 */
export function formatCheckup(report) {
  if (!isRecordObject(report)) return '记忆体检没有可用报告。'
  if (report.ok !== true) return `记忆体检失败：${report.error || '未知错误'}`
  const counts = isRecordObject(report.counts) ? report.counts : {}
  const budget = isRecordObject(report.budget) ? report.budget : {}
  const byType = isRecordObject(counts.byType) ? counts.byType : {}
  const scores = isRecordObject(counts.scores) ? counts.scores : {}
  const coverage = (field) => {
    const stat = isRecordObject(scores[field]) ? scores[field] : {}
    const ratio = typeof stat.coverage === 'number' && Number.isFinite(stat.coverage) ? stat.coverage : 0
    return `${Math.round(ratio * 100)}%`
  }
  const issueCounts = isRecordObject(report.issueCounts) ? report.issueCounts : {}
  const lines = []
  lines.push(`记忆体检（${report.generatedAt || '生成时间未知'}）：${report.healthy ? '健康' : '需关注'}`)
  lines.push(
    `记忆卡：有效 ${counts.valid ?? 0}，superseded ${counts.superseded ?? 0}，其他 ${counts.otherStatus ?? 0}，坏条目 ${counts.malformed ?? 0}；固定 ${counts.pinned ?? 0} / 活跃 ${counts.hot ?? 0} / 冷 ${counts.cold ?? 0}`,
  )
  lines.push(
    `类型：semantic ${byType.semantic ?? 0}，episodic ${byType.episodic ?? 0}，procedural ${byType.procedural ?? 0}；confidence 覆盖 ${coverage('confidence')}，importance 覆盖 ${coverage('importance')}`,
  )
  lines.push(
    `快照预算：${budget.snapshotTokens ?? 0}/${budget.snapshotBudget ?? 0} tokens（固定 ${budget.pinnedUsed ?? 0}/${budget.pinnedLimit ?? 0} 条、${budget.pinnedTokens ?? 0}/${budget.pinnedBudget ?? 0}；活跃 ${budget.hotUsed ?? 0}/${budget.hotLimit ?? 0} 条、${budget.hotTokens ?? 0}/${budget.hotBudget ?? 0}，含连续性 ${budget.continuityTokens ?? 0}；临时召回 ${budget.recalledTokens ?? 0}/${budget.recalledBudget ?? 0}）`,
  )
  const issues = Array.isArray(report.issues) ? report.issues : []
  if (issues.length === 0) lines.push('问题：无')
  else {
    lines.push(
      `问题：${issues.length} 项（high ${issueCounts.high ?? 0} / medium ${issueCounts.medium ?? 0} / low ${issueCounts.low ?? 0}）`,
    )
    for (const issue of issues) lines.push(`- [${issue.severity}] ${issue.code}：${issue.message}`)
  }
  const suggestions = Array.isArray(report.suggestions) ? report.suggestions : []
  if (suggestions.length > 0) {
    lines.push('建议：')
    suggestions.forEach((suggestion, index) => {
      lines.push(`${index + 1}. [${suggestion.priority}] ${suggestion.action}`)
    })
  }
  lines.push('说明：healthy 只反映 high/medium；low 项是可选优化。')
  return lines.join('\n')
}
