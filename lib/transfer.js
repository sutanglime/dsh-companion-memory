/**
 * dsh-companion-memory —— 灵魂导出/导入（BMAM 灵魂可移植性）
 *
 * 把「连续性状态（基础人格 / 当前相处状态 / state_version）+ 全部记忆卡（valid 与 superseded 历史）」
 * 打包成一份可移植的 JSON，供新目录 / 新机器完整恢复。
 *
 * ## 导出格式（format_version = 1）
 * {
 *   format: 'dsh-companion-memory-soul',
 *   format_version: 1,
 *   exported_at: '<ISO 时间>',
 *   plugin_version?: '<包版本，读取失败时省略>',
 *   scope?: '<作用域，如 private:local-user；旧文档可省略（P4-1 M1（原 P2-5））>',
 *   continuity: { base_persona, current_state, state_version, updated_at },
 *   records: [...全部记忆卡，valid 与 superseded 都保留；记录上的可选 confidence / importance
 *             （0..1 有限数，v2 模型的可选扩展）若存在则原样保留，旧文档没有这两个字段也兼容...],
 *   counts: { records, valid, superseded }
 * }
 * 不含 archive.jsonl（隐私与体积考虑）。includeArchive: true 会明确抛 ARCHIVE_NOT_SUPPORTED。
 * `scope` 是 P4-1 M1（原 P2-5） 新增的可选顶层字段：带 scope 的 store 默认写入它；旧文档没有 scope 仍可正常导入。
 *
 * ## API（全部为纯函数，除 importSoul 会调用 store.saveRecords/saveState）
 * - exportSoul(store, options?) -> doc
 *     options: { now?: string|number|Date, plugin_version?: string, includeArchive?: false }
 *     只读 store（要求 store.loaded === true），返回深拷贝文档；不修改 store/文件。
 * - serializeSoul(doc) -> string
 *     先 validateSoul 再 JSON.stringify(doc, null, 2) + '\n'。
 * - parseSoul(textOrObj) -> doc
 *     接受 JSON 字符串（可带 BOM）或普通对象，返回校验并深拷贝后的规范文档。
 * - validateSoul(doc) -> normalizedDoc
 *     返回规范化的深拷贝文档；任何非法输入抛 SoulError（带 .code，消息为中文）。
 * - importSoul(store, doc, options) -> Promise<result>
 *     doc 可以是规范文档对象，也可以是 serializeSoul 产出的 JSON 字符串（内部自动 parseSoul）。
 *     options: { mode: 'replace' | 'merge', confirm?: boolean, reason?: string, now?: string|number|Date }
 *     mode 必须显式指定；'replace' 还必须 confirm === true 且 reason 非空（防误清空）。
 *     所有校验与计划在改动 store 前完成；replace 先清空 records 与 entity 再整份恢复；
 *     merge 保留现有记录与实体非空字段，相同 id 跳过并报告 conflicts，空实体字段用导入值补齐。
 *     导入后统一清理悬空 links（只保留指向最终 store 中存在的 id 的链接），报告 removedLinks。
 *     写盘失败会回滚内存并尽力把旧数据写回磁盘，然后抛 SAVE_FAILED。
 *     返回：{ ok:true, mode, counts:{records, valid, imported, skipped, superseded, linksRemoved, total},
 *             conflicts:[{id, reason:'id_exists'}], skippedIds:[...],
 *             removedLinks:[{record_id, link_id}],
 *             continuity:{replaced, adopted, filled:[...]}, entity:{...} , saved:true }
 * - SoulError：{ code, message }；代码见下方各 throw 处（BAD_FORMAT / UNSUPPORTED_VERSION /
 *   BAD_CONTINUITY / BAD_RECORD / DUPLICATE_ID / BAD_COUNTS / FORBIDDEN_KEY / BAD_STRUCTURE /
 *   INVALID_JSON / BAD_MODE / CONFIRM_REQUIRED / STORE_NOT_LOADED / BAD_STORE / SAVE_FAILED 等）。
 *
 * ## 语义约定
 * - records 里的 links / keywords / facets / source_refs 等字段原样保留（深拷贝）。
 * - 记录级可选字段 confidence / importance（v2 模型的可选扩展，见 lib/model.js）：
 *   若存在必须是 0..1 的有限数，否则 validateSoul 抛 SoulError('BAD_RECORD', ...)；
 *   即使是 JSON 无法表示、但以对象直接传入的 NaN/Infinity，也按 BAD_RECORD 报告。
 *   导出/导入保留有效值；缺失时不补默认值，旧文档仍兼容。
 * - 仅 links 会被清理悬空引用；supersedes / superseded_by 是历史关系元数据，不因目标缺失而删除。
 * - 悬空 links 清理作用于「合并后的全部记录」：merge 时也会清理 store 里已有记录上的悬空 links，
 *   但不会覆盖已有记录的其他内容（清理后的记录是深拷贝副本）。
 * - merge 的实体规则：
 *     1) 现有 base_persona 与 current_state 都为空（或仅空白）且有导入内容：整份采用导入的
 *        base_persona/current_state/state_version/updated_at（adopted=true）。
 *     2) 现有实体只要有一个非空字段：只补空字段；补了任何字段则 state_version =
 *        max(现有, 导入) + 1，entity.updated_at = options.now（默认当前时间）；未补则实体不变。
 * - replace 保留导入的 entity.updated_at 与 state_version 原值（store.saveState 只改 state.updated_at，
 *   不动 entity.updated_at）。exported_at 不参与幂等比较，roundtrip 后除 exported_at 外应完全一致。
 * - archive.jsonl 不在导出范围内，replace 也不会清空目标目录已有归档；归档迁移不在本模块职责内。
 *
 * ## 给 lead 的工具接入建议（memory_export / memory_import）
 * - memory_export（无参数或 { include_archive?: false }）：
 *     const doc = exportSoul(store); const soul = serializeSoul(doc)
 *     返回 { ok:true, format, format_version, exported_at, plugin_version, counts, soul } 或
 *     { ok:true, counts, path }（若工具层决定把 soul 写到用户指定文件）。注意整份 soul 可能很长，
 *     直接塞进模型上下文成本高；建议工具层支持可选 file_path（由 lead 决定），transfer.js 本身不写盘。
 * - memory_import：参数 { soul: string|object（必填）, mode: 'merge'|'replace', confirm?: boolean,
 *     reason?: string }。只在用户明确要求导入/恢复时调用；默认 merge；replace 必须同时传
 *     confirm:true 与用户原话/理由（reason）。execute 内：
 *       try { const result = await importSoul(store, args.soul, { mode: args.mode, confirm: args.confirm, reason: args.reason })
 *             return { ok:true, ...result } } catch (error) {
 *             if (error instanceof SoulError) return fail(error.code, error.message); throw error }
 *     导入成功后如需清空召回缓存/重新计算快照：index.js 的 liveRecall 会按 store.get(id) 自动过滤，
 *     快照每轮按 store 实时构建；如工具层有缓存可在成功后调用相应失效逻辑（由 lead 决定）。
 *     返回摘要建议只含 counts/conflicts/skippedIds/removedLinks 与 entity.state_version，不必回显人格正文。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { parseScope } from './scopes.js'
import { UNIT_SCORE_FIELDS, normalizeRecord as normalizeModelRecord } from './model.js'

export const SOUL_FORMAT = 'dsh-companion-memory-soul'
export const SOUL_FORMAT_VERSION = 1

const RECORD_STATUSES = new Set(['valid', 'superseded'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 带机读 code 的校验/导入错误。 */
export class SoulError extends Error {
  constructor(code, message, cause) {
    super(message)
    this.name = 'SoulError'
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

let cachedPluginVersion

/** 读取本包版本号；失败返回空串（导出时省略 plugin_version）。 */
function readPluginVersion() {
  if (cachedPluginVersion !== undefined) return cachedPluginVersion
  try {
    const file = fileURLToPath(new URL('../package.json', import.meta.url))
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    cachedPluginVersion = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : ''
  } catch {
    cachedPluginVersion = ''
  }
  return cachedPluginVersion
}

function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 校验灵魂文档里的 scope 字段；非法时统一抛 SoulError。 */
function normalizeScopeField(value, where = 'scope') {
  try {
    return parseScope(value).scope
  } catch (error) {
    throw new SoulError('BAD_SCOPE', `${where} 不是合法作用域：${error && error.message ? error.message : String(error)}`)
  }
}

function toIso(value, label) {
  if (value === undefined) return new Date().toISOString()
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new SoulError('BAD_OPTIONS', `${label} 不是合法时间。`)
  return date.toISOString()
}

/**
 * 深拷贝成「纯 JSON 值」：只允许 null/字符串/布尔/有限数字/数组/普通对象。
 * 同时拒绝 __proto__ / constructor / prototype 键、循环引用、undefined 数组项、
 * 函数、Symbol、BigInt、Date/Map/类实例等不可移植内容。
 */
function sanitizeValue(value, where, ancestors = new Set()) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new SoulError('BAD_STRUCTURE', `${where} 含非有限数字（NaN/Infinity），不是合法 JSON。`)
    return value
  }
  if (type !== 'object') {
    throw new SoulError('BAD_STRUCTURE', `${where} 含不可序列化的值（${type}），不是合法 JSON。`)
  }
  if (ancestors.has(value)) throw new SoulError('BAD_STRUCTURE', `${where} 存在循环引用，不是合法 JSON。`)
  if (Array.isArray(value)) {
    ancestors.add(value)
    const out = []
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === undefined) {
        throw new SoulError('BAD_STRUCTURE', `${where}[${index}] 是 undefined，不是合法 JSON。`)
      }
      out.push(sanitizeValue(value[index], `${where}[${index}]`, ancestors))
    }
    ancestors.delete(value)
    return out
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new SoulError('BAD_STRUCTURE', `${where} 不是纯对象（不支持 Date/Map/类实例），不是合法 JSON。`)
  }
  ancestors.add(value)
  const out = {}
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new SoulError('FORBIDDEN_KEY', `${where}.${key} 是禁止的字段名（原型污染风险）。`)
    }
    const item = value[key]
    // 与 JSON.stringify 一致：对象里的 undefined 视为缺省字段。
    if (item === undefined) continue
    out[key] = sanitizeValue(item, `${where}.${key}`, ancestors)
  }
  ancestors.delete(value)
  return out
}

function normalizeContinuity(raw) {
  if (!isPlainObject(raw)) throw new SoulError('BAD_CONTINUITY', 'continuity 必须是对象。')
  const basePersona = raw.base_persona === undefined ? '' : raw.base_persona
  if (typeof basePersona !== 'string') {
    throw new SoulError('BAD_CONTINUITY', 'continuity.base_persona 必须是字符串。')
  }
  const currentState = raw.current_state === undefined ? '' : raw.current_state
  if (typeof currentState !== 'string') {
    throw new SoulError('BAD_CONTINUITY', 'continuity.current_state 必须是字符串。')
  }
  const stateVersion = raw.state_version === undefined ? 1 : raw.state_version
  if (!Number.isInteger(stateVersion) || stateVersion < 1) {
    throw new SoulError('BAD_CONTINUITY', 'continuity.state_version 必须是 >= 1 的整数。')
  }
  let updatedAt = raw.updated_at === undefined ? null : raw.updated_at
  if (updatedAt !== null) {
    if (typeof updatedAt !== 'string' || !updatedAt.trim() || Number.isNaN(Date.parse(updatedAt))) {
      throw new SoulError('BAD_CONTINUITY', 'continuity.updated_at 必须是合法日期时间字符串或 null。')
    }
  }
  return {
    base_persona: basePersona,
    current_state: currentState,
    state_version: stateVersion,
    updated_at: updatedAt,
  }
}

function normalizeRecord(raw, index, seenIds) {
  const at = `records[${index}]`
  if (!isPlainObject(raw)) throw new SoulError('BAD_RECORD', `${at} 必须是对象。`)
  if (typeof raw.id !== 'string' || !raw.id.trim()) {
    throw new SoulError('BAD_RECORD', `${at}.id 必须是非空字符串。`)
  }
  const id = raw.id
  if (seenIds.has(id)) throw new SoulError('DUPLICATE_ID', `记忆 id 重复：${id}（${at}）。`)
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) {
    throw new SoulError('BAD_RECORD', `${at}.summary（id=${id}）必须是非空字符串。`)
  }
  if (typeof raw.status !== 'string' || !RECORD_STATUSES.has(raw.status)) {
    throw new SoulError('BAD_RECORD', `${at}.status（id=${id}）必须是 valid 或 superseded。`)
  }
  if (raw.links !== undefined) {
    if (!Array.isArray(raw.links)) throw new SoulError('BAD_RECORD', `${at}.links（id=${id}）必须是字符串数组。`)
    for (const link of raw.links) {
      if (typeof link !== 'string' || !link.trim()) {
        throw new SoulError('BAD_RECORD', `${at}.links（id=${id}）只能包含非空字符串 id。`)
      }
    }
  }
  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords)) throw new SoulError('BAD_RECORD', `${at}.keywords（id=${id}）必须是字符串数组。`)
    for (const keyword of raw.keywords) {
      if (typeof keyword !== 'string') {
        throw new SoulError('BAD_RECORD', `${at}.keywords（id=${id}）只能包含字符串。`)
      }
    }
  }
  if (raw.facets !== undefined && !isPlainObject(raw.facets)) {
    throw new SoulError('BAD_RECORD', `${at}.facets（id=${id}）必须是对象。`)
  }
  if (raw.supersedes !== undefined && raw.supersedes !== null && (typeof raw.supersedes !== 'string' || !raw.supersedes.trim())) {
    throw new SoulError('BAD_RECORD', `${at}.supersedes（id=${id}）必须是记忆 id 字符串或 null。`)
  }
  if (
    raw.superseded_by !== undefined &&
    raw.superseded_by !== null &&
    (typeof raw.superseded_by !== 'string' || !raw.superseded_by.trim())
  ) {
    throw new SoulError('BAD_RECORD', `${at}.superseded_by（id=${id}）必须是记忆 id 字符串或 null。`)
  }
  if (raw.pinned !== undefined && typeof raw.pinned !== 'boolean') {
    throw new SoulError('BAD_RECORD', `${at}.pinned（id=${id}）必须是布尔值。`)
  }
  if (raw.recall_only !== undefined && typeof raw.recall_only !== 'boolean') {
    throw new SoulError('BAD_RECORD', `${at}.recall_only（id=${id}）必须是布尔值。`)
  }
  assertUnitScoreFields(raw, at)
  seenIds.add(id)
  return raw
}

/**
 * 校验记录上的可选单位分数字段（confidence / importance）：
 * 若存在（自有属性且非 undefined），必须是 0..1 的有限数，否则抛 BAD_RECORD。
 * 与 lib/model.js 的 normalizeUnitScore 不同：导入校验不夹取、不静默删除，直接拒绝坏文档。
 */
function assertUnitScoreFields(record, at) {
  const id = typeof record.id === 'string' && record.id.trim() ? record.id : '?'
  for (const field of UNIT_SCORE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field) || record[field] === undefined) continue
    const value = record[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new SoulError('BAD_RECORD', `${at}.${field}（id=${id}）必须是 0..1 的有限数。`)
    }
  }
}

/**
 * 在整份清洗（sanitizeValue）之前先检查记录上的 confidence / importance：
 * 这样对象直接传入的 NaN / Infinity（JSON 无法表示）也统一报 BAD_RECORD，
 * 而不是被 sanitizeValue 报成通用的 BAD_STRUCTURE。只做只读检查，不修改输入。
 */
function checkRecordUnitScoreFields(doc) {
  if (!isPlainObject(doc) || !Array.isArray(doc.records)) return
  for (let index = 0; index < doc.records.length; index += 1) {
    const record = doc.records[index]
    if (!isPlainObject(record)) continue
    assertUnitScoreFields(record, `records[${index}]`)
  }
}

function countRecords(records) {
  let superseded = 0
  for (const record of records) {
    if (record.status === 'superseded') superseded += 1
  }
  return { records: records.length, valid: records.length - superseded, superseded }
}

/**
 * 校验并规范化灵魂文档，返回深拷贝。非法输入抛 SoulError。
 */
export function validateSoul(doc) {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new SoulError('BAD_DOCUMENT', '灵魂文档必须是一个 JSON 对象。')
  }
  // 可选模型字段 confidence / importance 先做记录级校验（见 checkRecordUnitScoreFields 注释）。
  checkRecordUnitScoreFields(doc)
  // 先做全量清洗：拒绝原型污染键/不可序列化值/循环引用，并得到与调用方隔离的副本。
  const raw = sanitizeValue(doc, 'soul')

  if (raw.format !== SOUL_FORMAT) {
    throw new SoulError('BAD_FORMAT', `format 必须是 "${SOUL_FORMAT}"，收到 ${describe(raw.format)}。`)
  }
  if (raw.format_version !== SOUL_FORMAT_VERSION) {
    throw new SoulError(
      'UNSUPPORTED_VERSION',
      `不支持的 format_version=${JSON.stringify(raw.format_version)}，当前只支持 ${SOUL_FORMAT_VERSION}。`,
    )
  }
  if (typeof raw.exported_at !== 'string' || !raw.exported_at.trim() || Number.isNaN(Date.parse(raw.exported_at))) {
    throw new SoulError('BAD_EXPORTED_AT', 'exported_at 必须是合法的日期时间字符串。')
  }
  let pluginVersion
  if (raw.plugin_version !== undefined) {
    if (typeof raw.plugin_version !== 'string' || !raw.plugin_version.trim()) {
      throw new SoulError('BAD_PLUGIN_VERSION', 'plugin_version 必须是非空字符串（或省略）。')
    }
    pluginVersion = raw.plugin_version
  }
  let scope
  if (raw.scope !== undefined) {
    if (typeof raw.scope !== 'string' || !raw.scope.trim()) {
      throw new SoulError('BAD_SCOPE', 'scope 必须是非空作用域字符串（或省略）。')
    }
    scope = normalizeScopeField(raw.scope, 'scope')
  }
  const continuity = normalizeContinuity(raw.continuity)
  if (!Array.isArray(raw.records)) throw new SoulError('BAD_RECORDS', 'records 必须是数组。')
  const seenIds = new Set()
  const records = raw.records.map((record, index) => normalizeRecord(record, index, seenIds))
  if (!isPlainObject(raw.counts)) throw new SoulError('BAD_COUNTS', 'counts 必须是对象，且 counts.records 必须等于记录数。')
  if (!Number.isInteger(raw.counts.records) || raw.counts.records !== records.length) {
    throw new SoulError('BAD_COUNTS', `counts.records 必须等于 records 数量（${records.length}）。`)
  }

  const out = {
    format: SOUL_FORMAT,
    format_version: SOUL_FORMAT_VERSION,
    exported_at: raw.exported_at,
  }
  if (pluginVersion !== undefined) out.plugin_version = pluginVersion
  if (scope !== undefined) out.scope = scope
  out.continuity = continuity
  out.records = records
  out.counts = countRecords(records)
  return out
}

function assertStore(store, action) {
  const usable =
    store &&
    typeof store === 'object' &&
    store.records instanceof Map &&
    store.state &&
    typeof store.state === 'object' &&
    typeof store.saveRecords === 'function' &&
    typeof store.saveState === 'function'
  if (!usable) {
    throw new SoulError('BAD_STORE', `${action} 需要已加载的 MemoryStore（records 为 Map、state 为对象，且有 saveRecords/saveState）。`)
  }
  if (store.loaded !== true) {
    throw new SoulError('STORE_NOT_LOADED', `${action} 前必须先 await store.load()，避免读写未加载的空 store。`)
  }
}

/**
 * 导出「灵魂」：全部连续性状态 + 全部记忆卡（含 superseded 历史）。
 * 只读 store；返回深拷贝文档；不含 archive。
 */
export function exportSoul(store, options = {}) {
  assertStore(store, '导出')
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new SoulError('BAD_OPTIONS', 'options 必须是对象。')
  }
  if (options.includeArchive === true) {
    throw new SoulError('ARCHIVE_NOT_SUPPORTED', 'v1 导出不包含 archive.jsonl（隐私与体积考虑）；归档暂不支持随灵魂迁移。')
  }
  // 作用域（P4-1 M1（原 P2-5））：MemoryCenter 绑定的 store 会带 store.scope；显式 options.scope 优先。
  // 旧 store 没有 scope 时不写该字段，文档格式与 v1 完全兼容。
  let scope
  if (options.scope !== undefined) scope = normalizeScopeField(options.scope, 'options.scope')
  else if (typeof store.scope === 'string' && store.scope.trim()) scope = normalizeScopeField(store.scope, 'store.scope')
  let pluginVersion = ''
  if (options.plugin_version !== undefined) {
    if (typeof options.plugin_version !== 'string' || !options.plugin_version.trim()) {
      throw new SoulError('BAD_OPTIONS', 'options.plugin_version 必须是非空字符串。')
    }
    pluginVersion = options.plugin_version.trim()
  } else {
    pluginVersion = readPluginVersion()
  }
  const exportedAt = toIso(options.now, 'options.now')

  const rawEntity = store.state.entity && typeof store.state.entity === 'object' ? store.state.entity : {}
  const continuity = normalizeContinuity(sanitizeValue(rawEntity, 'state.entity'))
  const rawRecords = store.list()
  if (!Array.isArray(rawRecords)) throw new SoulError('BAD_STORE', 'store.list() 必须返回数组。')
  const seenIds = new Set()
  const records = rawRecords.map((record, index) =>
    normalizeRecord(sanitizeValue(record, `store.records[${index}]`), index, seenIds),
  )

  const doc = {
    format: SOUL_FORMAT,
    format_version: SOUL_FORMAT_VERSION,
    exported_at: exportedAt,
  }
  if (pluginVersion) doc.plugin_version = pluginVersion
  if (scope) doc.scope = scope
  doc.continuity = continuity
  doc.records = records
  doc.counts = countRecords(records)
  return doc
}

/** 校验并序列化为格式化 JSON 文本（末尾带换行）。 */
export function serializeSoul(doc) {
  return `${JSON.stringify(validateSoul(doc), null, 2)}\n`
}

/** 解析 JSON 文本或对象并校验，返回规范化深拷贝文档。 */
export function parseSoul(textOrObj) {
  let raw = textOrObj
  if (typeof raw === 'string') {
    const text = raw.replace(/^\uFEFF/, '').trim()
    if (!text) throw new SoulError('INVALID_JSON', '灵魂 JSON 文本为空。')
    try {
      raw = JSON.parse(text)
    } catch (error) {
      throw new SoulError('INVALID_JSON', `灵魂 JSON 解析失败：${error && error.message ? error.message : String(error)}`, error)
    }
  } else if (raw === null || typeof raw !== 'object') {
    throw new SoulError('BAD_INPUT', 'parseSoul 只接受 JSON 字符串或对象。')
  }
  return validateSoul(raw)
}

/**
 * merge 模式的实体合并计划。返回 { entity, info }。
 * 规则见文件顶部注释。
 */
function buildMergedEntity(existing, incoming, nowIso) {
  const cur = existing && typeof existing === 'object' ? existing : {}
  const curBase = typeof cur.base_persona === 'string' ? cur.base_persona : ''
  const curState = typeof cur.current_state === 'string' ? cur.current_state : ''
  const curVersion = Number.isInteger(cur.state_version) && cur.state_version >= 1 ? cur.state_version : 1
  const next = { ...cur }
  const info = { replaced: false, adopted: false, filled: [] }
  const baseEmpty = curBase.trim() === ''
  const stateEmpty = curState.trim() === ''
  const inBase = incoming.base_persona.trim() !== ''
  const inState = incoming.current_state.trim() !== ''

  if (baseEmpty && stateEmpty) {
    // 现有实体为空（或仅空白）：整份采用导入的连续性（版本号与时间戳一起采用）。
    if (inBase || inState) {
      next.base_persona = incoming.base_persona
      next.current_state = incoming.current_state
      next.state_version = incoming.state_version
      next.updated_at = incoming.updated_at
      info.adopted = true
      if (inBase) info.filled.push('base_persona')
      if (inState) info.filled.push('current_state')
    }
    return { entity: next, info }
  }

  let changed = false
  if (baseEmpty && inBase) {
    next.base_persona = incoming.base_persona
    info.filled.push('base_persona')
    changed = true
  }
  if (stateEmpty && inState) {
    next.current_state = incoming.current_state
    info.filled.push('current_state')
    changed = true
  }
  if (changed) {
    next.state_version = Math.max(curVersion, incoming.state_version) + 1
    next.updated_at = nowIso
  }
  return { entity: next, info }
}

/**
 * 导入灵魂。
 * options: { mode: 'replace' | 'merge', confirm?: boolean, reason?: string, now?: string|number|Date }
 * 校验与计划全部完成后才改动 store；写盘失败会回滚。
 */
export async function importSoul(store, doc, options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new SoulError('BAD_OPTIONS', 'options 必须是对象：{ mode, confirm?, reason?, now? }。')
  }
  const mode = options.mode
  if (mode !== 'replace' && mode !== 'merge') {
    throw new SoulError('BAD_MODE', "options.mode 必须显式指定为 'replace' 或 'merge'。")
  }
  if (mode === 'replace') {
    const reason = typeof options.reason === 'string' ? options.reason.trim() : ''
    if (options.confirm !== true || !reason) {
      throw new SoulError('CONFIRM_REQUIRED', 'replace 会清空现有记忆与连续性，必须同时传入 confirm: true 与 reason（用户确认依据/理由）。')
    }
  }
  const nowIso = toIso(options.now, 'options.now')
  assertStore(store, '导入')

  // 1) 整份校验（失败不改 store）。doc 也可以是 serializeSoul 得到的 JSON 文本，内部自动 parseSoul。
  const normalized = typeof doc === 'string' ? parseSoul(doc) : validateSoul(doc)

  // 2) 生成导入计划（全部在副本上进行，不触碰 store）。
  const previousRecords = new Map(store.records)
  const previousState = store.state
  const nextRecords = new Map()
  if (mode === 'merge') {
    for (const [id, record] of store.records) {
      if (!record || typeof record !== 'object' || Array.isArray(record) || record.id !== id) {
        throw new SoulError('BAD_STORE_RECORD', `store 中已有记录的 id 不一致或结构异常：${id}`)
      }
      nextRecords.set(id, sanitizeValue(record, `store.records[${id}]`))
    }
  }

  const conflicts = []
  const skippedIds = []
  let imported = 0
  for (const record of normalized.records) {
    // 导入时把旧记录补齐到当前记录模型（schema_version / memory_type）；更高版本的记录保持原样。
    normalizeModelRecord(record)
    if (nextRecords.has(record.id)) {
      conflicts.push({ id: record.id, reason: 'id_exists' })
      skippedIds.push(record.id)
      continue
    }
    nextRecords.set(record.id, record)
    imported += 1
  }

  // 3) 实体计划。
  let nextEntity
  let continuityInfo
  if (mode === 'replace') {
    nextEntity = { ...normalized.continuity }
    continuityInfo = { replaced: true, adopted: false, filled: [] }
  } else {
    const mergedEntity = buildMergedEntity(previousState.entity, normalized.continuity, nowIso)
    nextEntity = mergedEntity.entity
    continuityInfo = mergedEntity.info
  }

  // 4) 清理悬空 links：只保留指向最终 store 中存在的 id 的链接。
  const idSet = new Set(nextRecords.keys())
  const removedLinks = []
  for (const [recordId, record] of nextRecords) {
    if (!Array.isArray(record.links)) continue
    const kept = []
    for (const link of record.links) {
      if (idSet.has(link)) kept.push(link)
      else removedLinks.push({ record_id: recordId, link_id: link })
    }
    if (kept.length !== record.links.length) record.links = kept
  }

  const superseded = [...nextRecords.values()].filter((record) => record.status === 'superseded').length
  const counts = {
    records: normalized.records.length,
    valid: [...nextRecords.values()].filter((record) => record.status === 'valid').length,
    imported,
    skipped: conflicts.length,
    superseded,
    linksRemoved: removedLinks.length,
    total: nextRecords.size,
  }

  // 5) 提交到 store；任一步失败则回滚内存并尽力恢复磁盘。
  const applyInMemory = () => {
    store.records.clear()
    for (const [id, record] of nextRecords) store.records.set(id, record)
    store.state = { ...previousState, entity: nextEntity }
  }
  applyInMemory()
  try {
    await store.saveRecords()
    await store.saveState()
  } catch (error) {
    store.records.clear()
    for (const [id, record] of previousRecords) store.records.set(id, record)
    store.state = previousState
    let rollbackError = null
    try {
      await store.saveRecords()
      await store.saveState()
    } catch (restoreError) {
      rollbackError = restoreError
    }
    const message = error && error.message ? error.message : String(error)
    const suffix = rollbackError
      ? `；磁盘回滚也失败：${rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError)}`
      : '；已回滚到导入前状态'
    throw new SoulError('SAVE_FAILED', `导入写盘失败：${message}${suffix}`, error)
  }

  return {
    ok: true,
    mode,
    counts,
    conflicts,
    skippedIds,
    removedLinks,
    continuity: continuityInfo,
    entity: {
      base_persona_present: typeof nextEntity.base_persona === 'string' && nextEntity.base_persona.trim() !== '',
      current_state_present: typeof nextEntity.current_state === 'string' && nextEntity.current_state.trim() !== '',
      state_version: nextEntity.state_version,
      updated_at: nextEntity.updated_at ?? null,
    },
    saved: true,
  }
}
