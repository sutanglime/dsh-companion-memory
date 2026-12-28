/**
 * 轻量实体索引（P1-4 后续）：从记忆卡 facets 派生「实体表 → 线索匹配 → 记录打分」的纯计算。
 *
 * 定位：不上图数据库，不读写文件、不调用 LLM、不依赖时钟；索引可随时由 facets 重建。
 * 事实源始终是 facets（people / places / objects / topics）；本模块只读不写，不修改任何入参。
 * 宁缺毋滥：默认只收 valid 卡、拉丁/数字整词边界、最长匹配避免重叠、短实体名默认忽略。
 *
 * API 摘要：
 *   ENTITY_DIMENSIONS
 *     实体维度顺序：['people', 'places', 'objects', 'topics']。
 *   normalizeEntityName(name) -> string
 *     统一规范化：NFKC → 去首尾空白 → 连续空白折叠为单空格 → 小写；空/非字符串返回 ''。
 *   entitiesForRecord(record) -> Array<{kind, name, norm, key}>
 *     从 facets 提取实体并规范化；同记录同 kind/norm 去重，保留首次出现的显示名（仅 trim，不改大小写）；
 *     不修改 record。people/places/objects 接受字符串或 {name} 对象，topics 只接受字符串（与 engine.facetValues 一致）。
 *   buildEntityIndex(records, options?) -> {entities: Map, byRecord: Map, recordCount}
 *     - options.includeSuperseded（默认 false）：默认只收 status === 'valid' 且有非空字符串 id 的记录；
 *       true 时再收 status === 'superseded'（缺 status / 其他 status 仍不收）。同 id 的记录只收第一条。
 *     - entities: Map<key, {key, kind, name, norm, recordIds}>；recordIds 按输入顺序去重汇总；
 *       name 为该实体首次出现时的显示名；Map 插入顺序 = 首次出现顺序。
 *     - byRecord: Map<recordId, Array<{kind, name, norm, key}>>，顺序同 entitiesForRecord。
 *     - recordCount: 被索引的记录数（等于 byRecord.size）。
 *   matchCueEntities(index, cue, options?) -> Array<{key, kind, name, norm, start, end}>
 *     - options.minNameLength（默认 2）：norm 长度小于该值的实体名忽略；传 1 可放行单字名。
 *     - options.stopNames（默认 []）：停用名列表（按 normalizeEntityName 归一化后比较）。
 *     - options.kinds（默认全部）：仅在这些维度中匹配，如 ['people', 'objects']；空数组 = 不匹配任何维度。
 *     - 匹配规则：纯 CJK（全部为中/日/韩字符）实体名按子串匹配；含拉丁/数字/其他字符的实体名要求整词边界
 *       （命中位置前后不能紧邻拉丁字母、数字或下划线），因此 api 不匹配 rapid、api 可以匹配「用api接口」。
 *     - 最长优先、避免重叠；同一文本跨多个维度（如 objects:相机 与 topics:相机）视为不同实体、会各自命中；
 *       同一实体（同 key）在线索中出现多次时只保留首次命中。
 *     - start/end 是针对「规范化后的线索」（normalizeEntityName(cue)）的 UTF-16 偏移，不是原始字符串偏移。
 *     - 返回按 start 升序，其次维度顺序，再按 key 稳定排序。
 *   scoreRecordEntities(record, matchedEntities, index?) -> {score, matched}
 *     - score = 该记录拥有的命中实体数 / 线索命中的去重实体总数（0..1）；无命中返回 0。
 *     - 记录实体优先取 index.byRecord（若该 id 已被索引），否则从 record.facets 现取；不修改入参。
 *     - matched 为该记录命中的实体（{key, kind, name, norm}），顺序同记录实体顺序。
 *   recallByEntities(storeOrRecords, cue, options?) -> {matchedEntities, candidates}
 *     - storeOrRecords 可以是记录数组、带 list() 的 store（如 MemoryStore），或 buildEntityIndex 的结果。
 *     - options 同时接受 buildEntityIndex（includeSuperseded）与 matchCueEntities 的选项，
 *       以及 maxCandidates（默认不截断）。options.index 也可传入预建索引以跳过重建。
 *     - candidates: [{recordId, score, entities: [{key, kind, name, norm}]}]，只含 score > 0 的记录，
 *       按 score 降序、recordId 升序稳定排序；不返回 summary 等正文。
 *
 * 给 lead 的集成建议：
 *   1. 在 lib/engine.js 的 recallByCue 内，用 scoped（已是 valid 卡）建一次索引：
 *        const entityIndex = buildEntityIndex(scoped)
 *        const entityMatches = matchCueEntities(entityIndex, cue)
 *        再对每个候选调用 scoreRecordEntities(record, entityMatches, entityIndex)，把 entityScore
 *        作为新的候选字段/排序参考。是否进入 matchScore 公式（0.80*S + 0.20*C）与权重由 lead 决定，
 *        本模块不内置权重，避免暗中改变现有召回公式。
 *   2. 索引只在每次召回时构建（或按 records 版本缓存），不要逐卡重建；store 变更后重建即可。
 *   3. 实体命中建议作为「增强信号」而非唯一依据：宁缺毋滥，可要求 entityScore >= 1 或命中 ≥2 个实体
 *      才提升 strong/排序，避免单字词、同名异义把弱相关的卡片顶上来。
 *   4. 展示时只使用 candidates[].entities 的名字；不要把实体表整表写入快照，避免挤占 1600 tokens 预算。
 *   5. 未接入 selfcheck / npm test / README（按分工由 lead 统一补）；本文件与测试均无 IO。
 *
 * 未决问题（详见交付回报）：
 *   - 是否把实体分并入 matchScore 及权重；
 *   - 是否需要内置停用词/默认 stopNames（当前默认空）；
 *   - 跨维度同名实体是否应合并（当前按 kind 区分，key 不同会同时命中）；
 *   - 若需在原始线索上高亮，需额外提供 offset 映射（当前 start/end 基于规范化线索）。
 *
 * 测试：tests/entity-index.test.mjs（合成数据，不读真实用户数据）。
 */

/** 实体维度；顺序即提取顺序、也是匹配结果的维度排序。 */
export const ENTITY_DIMENSIONS = Object.freeze(['people', 'places', 'objects', 'topics'])

const WORD_CHAR = /[\p{Script=Latin}\p{Nd}_]/u
const CJK_ONLY = /^[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+$/

/**
 * 规范化实体名/线索：NFKC → 折叠空白 → trim → 小写。
 * 空字符串、非字符串（null/undefined/数字/对象）一律返回 ''。
 */
export function normalizeEntityName(name) {
  if (typeof name !== 'string') return ''
  return name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

function entityKey(kind, norm) {
  return `${kind}:${norm}`
}

/** 从单个维度的 facets 里取原始名称；只读，不修改记录。 */
function facetNames(record, kind) {
  const facets = record && record.facets && typeof record.facets === 'object' ? record.facets : null
  if (!facets) return []
  const raw = facets[kind]
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim()) out.push(item.trim())
      continue
    }
    if (kind !== 'topics' && item && typeof item === 'object' && !Array.isArray(item)) {
      if (typeof item.name === 'string' && item.name.trim()) out.push(item.name.trim())
    }
  }
  return out
}

/**
 * 从一条记录的 facets 提取实体。
 * 返回 [{kind, name, norm, key}]；同记录同 kind/norm 去重并保留首次出现的显示名；不修改 record。
 */
export function entitiesForRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return []
  const out = []
  const seen = new Set()
  for (const kind of ENTITY_DIMENSIONS) {
    for (const name of facetNames(record, kind)) {
      const norm = normalizeEntityName(name)
      if (!norm) continue
      const key = entityKey(kind, norm)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ kind, name, norm, key })
    }
  }
  return out
}

/**
 * 由记录列表构建实体索引。
 * 返回 { entities: Map<key, {key, kind, name, norm, recordIds}>, byRecord: Map<recordId, entities>, recordCount }。
 * 默认只收 status === 'valid' 且有非空字符串 id 的记录；includeSuperseded 为 true 时额外收 superseded 卡。
 * 同 id 记录只收第一条；不修改 records / options。
 */
export function buildEntityIndex(records, options = {}) {
  const includeSuperseded = Boolean(options && typeof options === 'object' && options.includeSuperseded === true)
  const entities = new Map()
  const byRecord = new Map()
  const list = Array.isArray(records) ? records : []
  let recordCount = 0
  for (const record of list) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue
    const id = record.id
    if (typeof id !== 'string' || !id.trim()) continue
    const status = record.status
    if (status !== 'valid' && !(includeSuperseded && status === 'superseded')) continue
    if (byRecord.has(id)) continue
    const owned = entitiesForRecord(record)
    byRecord.set(id, owned)
    recordCount += 1
    for (const entity of owned) {
      let entry = entities.get(entity.key)
      if (!entry) {
        entry = { key: entity.key, kind: entity.kind, name: entity.name, norm: entity.norm, recordIds: [] }
        entities.set(entity.key, entry)
      }
      if (!entry.recordIds.includes(id)) entry.recordIds.push(id)
    }
  }
  return { entities, byRecord, recordCount }
}

/** 非纯 CJK 实体名（含拉丁字母/数字/符号/空格）要求首尾整词边界。 */
function atWordBoundary(text, start, end) {
  const before = start > 0 ? text[start - 1] : ''
  const after = end < text.length ? text[end] : ''
  return !(before && WORD_CHAR.test(before)) && !(after && WORD_CHAR.test(after))
}

function kindOrderOf(kind) {
  const index = ENTITY_DIMENSIONS.indexOf(kind)
  return index < 0 ? ENTITY_DIMENSIONS.length : index
}

function groupKindWeight(group) {
  let weight = Number.POSITIVE_INFINITY
  for (const entity of group) weight = Math.min(weight, kindOrderOf(entity.kind))
  return weight
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 在线索中匹配索引里的实体。
 * 返回 [{key, kind, name, norm, start, end}]；start/end 基于规范化后的线索，按 start 升序稳定排序。
 * 同一实体（同 key）多次出现只保留首次命中；最长优先且不重叠。
 */
export function matchCueEntities(index, cue, options = {}) {
  if (!index || !(index.entities instanceof Map) || index.entities.size === 0) return []
  const text = normalizeEntityName(cue)
  if (!text) return []
  const opts = options && typeof options === 'object' ? options : {}
  const minNameLength = Number.isFinite(opts.minNameLength) ? Math.max(0, Math.floor(opts.minNameLength)) : 2
  const stop = new Set()
  if (Array.isArray(opts.stopNames)) {
    for (const name of opts.stopNames) {
      const norm = normalizeEntityName(name)
      if (norm) stop.add(norm)
    }
  }
  const kinds = Array.isArray(opts.kinds) ? new Set(opts.kinds.filter((kind) => ENTITY_DIMENSIONS.includes(kind))) : null

  // 先按规范化名称分组：同名的跨维度实体共享扫描位置与边界判断。
  const byNorm = new Map()
  for (const entity of index.entities.values()) {
    if (!entity || typeof entity.norm !== 'string' || !entity.norm) continue
    if (entity.norm.length < minNameLength) continue
    if (stop.has(entity.norm)) continue
    if (kinds && !kinds.has(entity.kind)) continue
    if (!byNorm.has(entity.norm)) byNorm.set(entity.norm, [])
    byNorm.get(entity.norm).push(entity)
  }
  if (byNorm.size === 0) return []

  const spans = []
  for (const [norm, group] of byNorm) {
    const pureCjk = CJK_ONLY.test(norm)
    let from = 0
    while (from <= text.length - norm.length) {
      const start = text.indexOf(norm, from)
      if (start < 0) break
      const end = start + norm.length
      if (pureCjk || atWordBoundary(text, start, end)) spans.push({ start, end, norm, group })
      from = start + 1
    }
  }
  if (spans.length === 0) return []

  // 最长优先、同长取更靠前；重叠的短匹配直接丢弃。
  spans.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      a.start - b.start ||
      groupKindWeight(a.group) - groupKindWeight(b.group) ||
      compareText(a.norm, b.norm),
  )
  const occupied = []
  const selected = []
  for (const span of spans) {
    if (occupied.some((taken) => span.start < taken.end && taken.start < span.end)) continue
    occupied.push(span)
    selected.push(span)
  }

  selected.sort(
    (a, b) =>
      a.start - b.start ||
      b.end - b.start - (a.end - a.start) ||
      groupKindWeight(a.group) - groupKindWeight(b.group) ||
      compareText(a.norm, b.norm),
  )
  const out = []
  const seenKeys = new Set()
  for (const span of selected) {
    const group = [...span.group].sort((a, b) => kindOrderOf(a.kind) - kindOrderOf(b.kind) || compareText(a.key, b.key))
    for (const entity of group) {
      if (seenKeys.has(entity.key)) continue
      seenKeys.add(entity.key)
      out.push({ key: entity.key, kind: entity.kind, name: entity.name, norm: entity.norm, start: span.start, end: span.end })
    }
  }
  return out
}

function keyOfMatched(entry) {
  if (!entry || typeof entry !== 'object') return ''
  if (typeof entry.key === 'string' && entry.key) return entry.key
  if (typeof entry.kind === 'string' && typeof entry.norm === 'string' && entry.norm) return entityKey(entry.kind, entry.norm)
  return ''
}

function ownedEntitiesOf(record, index) {
  const id = record && typeof record === 'object' ? record.id : undefined
  if (index && index.byRecord instanceof Map && typeof id === 'string' && index.byRecord.has(id)) {
    return index.byRecord.get(id)
  }
  return entitiesForRecord(record)
}

/**
 * 给单条记录打实体分：拥有命中实体数 / 线索命中的去重实体总数（0..1）。
 * 返回 {score, matched}；matched 为该记录命中的实体（{key, kind, name, norm}），顺序同记录实体顺序。
 * 不修改 record / matchedEntities / index。
 */
export function scoreRecordEntities(record, matchedEntities, index) {
  const matchedKeys = new Set()
  if (Array.isArray(matchedEntities)) {
    for (const entry of matchedEntities) {
      const key = keyOfMatched(entry)
      if (key) matchedKeys.add(key)
    }
  }
  if (matchedKeys.size === 0) return { score: 0, matched: [] }
  const matched = []
  for (const entity of ownedEntitiesOf(record, index)) {
    if (!entity || !matchedKeys.has(entity.key)) continue
    matched.push({ key: entity.key, kind: entity.kind, name: entity.name, norm: entity.norm })
  }
  return { score: matched.length / matchedKeys.size, matched }
}

function isEntityIndex(value) {
  return Boolean(value && typeof value === 'object' && value.entities instanceof Map && value.byRecord instanceof Map)
}

function recordsOf(storeOrRecords) {
  if (Array.isArray(storeOrRecords)) return storeOrRecords
  if (storeOrRecords && typeof storeOrRecords.list === 'function') {
    try {
      const list = storeOrRecords.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }
  return []
}

/**
 * 实体召回：buildEntityIndex → matchCueEntities → 逐记录打分。
 * 返回 {matchedEntities, candidates:[{recordId, score, entities}]}，不含正文。
 * candidates 只保留 score > 0 的记录，按 score 降序、recordId 升序稳定排序；maxCandidates 可选截断。
 */
export function recallByEntities(storeOrRecords, cue, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const providedIndex = isEntityIndex(opts.index) ? opts.index : isEntityIndex(storeOrRecords) ? storeOrRecords : null
  const index = providedIndex || buildEntityIndex(recordsOf(storeOrRecords), { includeSuperseded: opts.includeSuperseded === true })
  const matchedEntities = matchCueEntities(index, cue, opts)
  if (matchedEntities.length === 0) return { matchedEntities: [], candidates: [] }
  const matchedKeys = new Set(matchedEntities.map((entry) => entry.key))
  const candidates = []
  for (const [recordId, owned] of index.byRecord) {
    const hits = []
    for (const entity of owned) {
      if (matchedKeys.has(entity.key)) hits.push({ key: entity.key, kind: entity.kind, name: entity.name, norm: entity.norm })
    }
    if (hits.length === 0) continue
    candidates.push({ recordId, score: hits.length / matchedKeys.size, entities: hits })
  }
  candidates.sort((a, b) => b.score - a.score || compareText(a.recordId, b.recordId))
  const limited =
    Number.isFinite(opts.maxCandidates) && opts.maxCandidates >= 0 ? candidates.slice(0, Math.floor(opts.maxCandidates)) : candidates
  return { matchedEntities, candidates: limited }
}
