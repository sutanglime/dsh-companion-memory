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
 * 规范化/迁移单条记录（原地修改并返回同一对象）。
 * - 低于或缺少 schema_version 的记录补到 MEMORY_SCHEMA_VERSION；
 * - 补 memory_type（若已有合法值则不覆盖；非法值按 facets 重新推导）；
 * - 更高版本的记录原样返回（不修改、不降级）。
 * 不校验 id/summary 等业务必填字段（那是写入/导入层的职责）。
 */
export function normalizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record
  if (isFutureRecord(record)) return record
  if (record.schema_version !== MEMORY_SCHEMA_VERSION) record.schema_version = MEMORY_SCHEMA_VERSION
  const memoryType = deriveMemoryType(record)
  if (record.memory_type !== memoryType) record.memory_type = memoryType
  return record
}

/**
 * 把 records.json 文档迁移到当前模型。
 * 返回 { version, records, migrated, fromVersion, changed }。
 * - 输入为空/无 records 数组：返回当前版本空文档；
 * - 旧文档（version 缺省或 1）：保留记录对象并原地迁移；migrated=true；
 * - 未来版本文档（version > 当前）：version 保留较高值，记录中 schema_version 高于当前的原样保留。
 */
export function migrateRecordsDocument(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.records)) {
    return { version: MEMORY_SCHEMA_VERSION, records: [], migrated: false, fromVersion: null, changed: false }
  }
  const rawVersion = doc.version
  const fromVersion = Number.isInteger(rawVersion) && rawVersion >= 1 ? rawVersion : LEGACY_MEMORY_SCHEMA_VERSION
  const version = Math.max(MEMORY_SCHEMA_VERSION, fromVersion)
  let changed = false
  const records = doc.records.map((record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return record
    const beforeSchema = record.schema_version
    const beforeType = record.memory_type
    normalizeRecord(record)
    if (record.schema_version !== beforeSchema || record.memory_type !== beforeType) changed = true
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
