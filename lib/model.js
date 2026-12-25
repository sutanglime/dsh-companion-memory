/**
 * 记忆体记录模型（P1-4 优先项）：schema 版本、记忆类型与升级迁移。
 *
 * 当前模型：schema_version = 2
 *   - schema_version：每条记录的模型版本（旧记录缺省视为 1，加载时迁移到 2）
 *   - memory_type：semantic / episodic / procedural（由旧 facets.types 派生，之后可显式指定）
 *   - 其余字段保持现有结构：id / scope / topic / summary / source_refs / facets / keywords / links /
 *     status / tier / heat / valid_from / valid_to / supersedes / superseded_by ...
 *   - extensions：保留给未来能力的对象命名空间（教导、跨群桥接、外部引用等）；当前不强制写入，
 *     只要存在就原样保留（JSON 可序列化）。升级时优先扩展该对象，不随意改核心字段语义。
 *   - confidence / importance（可选，v2 内的可选扩展，为后续反馈校准预留）：
 *     取值约定为 0..1 的有限数（单位分数）。它们不是必填字段：
 *       · 缺失时不补默认值，旧记录保持原样、不因升级而膨胀；
 *       · 存在且为有效有限数时夹取到 [0, 1]；越界（如 1.5 / -0.2）夹取而非丢弃；
 *       · 存在但无效（非数字、NaN、±Infinity、null 等）时由 normalizeRecord 删除该字段，
 *         避免遗留坏数据在加载/写入时崩溃或污染召回；
 *       · 更高 schema_version 的记录完全不改（包括这两个字段）。
 *     由于只是 v2 内新增的可选字段，MEMORY_SCHEMA_VERSION 保持 2、不升版本号：
 *     不认识这两个字段的旧代码会原样忽略它们，具备前向/后向兼容；
 *     灵魂导入侧（lib/transfer.js 的 validateSoul）对「存在的」非法值更严格，直接抛 BAD_RECORD。
 *
 * 升级约定：
 *   1. 只做加法（新增可选字段），不重命名/删除既有字段；旧记录缺少新字段时由迁移补默认值；
 *   2. 迁移必须是幂等的、可重复执行的；内存加载时迁移，下一次写入时随 records.json 落盘；
 *   3. 来自更高 schema_version 的记录不降级、不丢字段，原样保留（新版本插件先升级再读）；
 *   4. 所有迁移都要有对应测试：旧文档 → 新文档 → 再读写 → 关键字段一致；导出/导入往返保留字段。
 *
 * 本模块只做纯计算/原地规范化，不读写文件；MemoryStore.load / put 与 extract / transfer 负责调用。
 */

export const MEMORY_SCHEMA_VERSION = 2
export const LEGACY_MEMORY_SCHEMA_VERSION = 1

/** 记忆类型（与 ROADMAP P1-4 对齐）。 */
export const MEMORY_TYPES = Object.freeze(['semantic', 'episodic', 'procedural'])

/** 记录的可选单位分数字段（0..1 有限数，v2 内可选扩展）。 */
export const UNIT_SCORE_FIELDS = Object.freeze(['confidence', 'importance'])

const EPISODIC_TYPES = new Set(['event', 'experience', 'episodic', 'story'])
const PROCEDURAL_TYPES = new Set(['howto', 'procedure', 'procedural', 'skill', 'method'])

/**
 * 推导一条记录的记忆类型：
 * 1) 已经带合法的 memory_type 就用它；
 * 2) 否则从旧 facets.types 推导：howto/skill 类 → procedural；event/experience 类 → episodic；其余 → semantic。
 * 注意：一个卡片可以同时带多个旧 types，这里按「howto 优先，其次 event/experience」归类；
 * 需要更细的混合语义时，后续可在 extensions 里保留原始 types。
 */
export function deriveMemoryType(record) {
  if (!record || typeof record !== 'object') return 'semantic'
  const explicit = typeof record.memory_type === 'string' ? record.memory_type.trim().toLowerCase() : ''
  if (MEMORY_TYPES.includes(explicit)) return explicit
  const rawTypes = record.facets && Array.isArray(record.facets.types) ? record.facets.types : []
  const types = rawTypes.map((type) => String(type).trim().toLowerCase())
  if (types.some((type) => PROCEDURAL_TYPES.has(type))) return 'procedural'
  if (types.some((type) => EPISODIC_TYPES.has(type))) return 'episodic'
  return 'semantic'
}

/** 记录是否来自更高版本的 schema（不降级）。 */
export function isFutureRecord(record) {
  return Boolean(record && typeof record === 'object' && Number.isInteger(record.schema_version) && record.schema_version > MEMORY_SCHEMA_VERSION)
}

/**
 * 规范化单位分数（confidence / importance）的取值。约定为 0..1 的有限数：
 * - undefined / null → undefined（视为缺失）；
 * - 有限数字 → 夹取到 [0, 1]（越界夹取而不是丢弃）；
 * - NaN / ±Infinity / 非数字（字符串、布尔、对象、数组等）→ undefined（视为无效）。
 * 本函数不抛错：加载遗留坏数据时由调用方删除无效字段，避免崩溃。
 * 只接受原始 number 类型，不做字符串转数字（'0.5' 视为无效）。
 */
export function normalizeUnitScore(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value <= 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * 规范化/迁移单条记录（原地修改并返回同一对象）。
 * - 低于或缺少 schema_version 的记录补到 MEMORY_SCHEMA_VERSION；
 * - 补 memory_type（若已有合法值则不覆盖；非法值按 facets 重新推导）；
 * - confidence / importance（可选）：仅当记录自身带这两个字段（自有属性）时才处理——
 *   有效有限数夹取到 [0, 1] 写回；无效值删除该字段；缺失时不添加；
 * - 更高版本的记录原样返回（不修改、不降级）。
 * 不校验 id/summary 等业务必填字段（那是写入/导入层的职责）。
 */
export function normalizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record
  if (isFutureRecord(record)) return record
  if (record.schema_version !== MEMORY_SCHEMA_VERSION) record.schema_version = MEMORY_SCHEMA_VERSION
  const memoryType = deriveMemoryType(record)
  if (record.memory_type !== memoryType) record.memory_type = memoryType
  for (const field of UNIT_SCORE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) continue
    const normalized = normalizeUnitScore(record[field])
    if (normalized === undefined) delete record[field]
    else if (record[field] !== normalized) record[field] = normalized
  }
  return record
}

/**
 * 把 records.json 文档迁移到当前模型。
 * 返回 { version, records, migrated, fromVersion, changed }。
 * - 输入为空/无 records 数组：返回当前版本空文档；
 * - 旧文档（version 缺省或 1）：保留记录对象并原地迁移；migrated=true；
 * - 未来版本文档（version > 当前）：version 保留较高值，记录中 schema_version 高于当前的原样保留；
 * - changed 表示是否有记录被改写（schema_version / memory_type / confidence / importance 任一变化）。
 */
export function migrateRecordsDocument(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.records)) {
    return { version: MEMORY_SCHEMA_VERSION, records: [], migrated: false, fromVersion: null, changed: false }
  }
  const rawVersion = doc.version
  const fromVersion = Number.isInteger(rawVersion) && rawVersion >= 1 ? rawVersion : LEGACY_MEMORY_SCHEMA_VERSION
  const version = Math.max(MEMORY_SCHEMA_VERSION, fromVersion)
  let changed = false
  const recordSignature = (record) => JSON.stringify([
    record.schema_version,
    record.memory_type,
    Object.prototype.hasOwnProperty.call(record, 'confidence'),
    record.confidence,
    Object.prototype.hasOwnProperty.call(record, 'importance'),
    record.importance,
  ])
  const records = doc.records.map((record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return record
    const before = recordSignature(record)
    normalizeRecord(record)
    if (recordSignature(record) !== before) changed = true
    return record
  })
  return {
    version,
    records,
    migrated: fromVersion < MEMORY_SCHEMA_VERSION,
    fromVersion,
    changed,
  }
}
