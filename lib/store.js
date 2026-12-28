import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MEMORY_SCHEMA_VERSION, migrateRecordsDocument, normalizeRecord } from './model.js'
import { ensurePreMigrationBackup } from './store-backup.js'
import {
  decodeDocument,
  decodeLine,
  encodeDocument,
  encodeLine,
  isEncryptedEnvelope,
  isEncryptionError,
  normalizeEncryptionKey,
} from './encryption.js'

/** 解析数据目录：显式配置优先，其次 $DSH_HOME/companion-memory。 */
export function resolveDataDir(config) {
  const configured = config && typeof config.dataDir === 'string' ? config.dataDir.trim() : ''
  if (configured) return path.resolve(configured)
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = envHome || path.join(os.homedir(), '.dsh')
  return path.join(home, 'companion-memory')
}

function emptyState() {
  return {
    version: 1,
    entity: { base_persona: '', current_state: '', state_version: 1, updated_at: null },
    counters: { interactions: 0 },
    recall_permits: [],
    pin_overflow: [],
    archive_watermarks: {},
    last_lifecycle_at: 0,
    last_recap_at: null,
    updated_at: null,
  }
}

async function readJson(file, key = null) {
  let raw
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
  try {
    return JSON.parse(decodeDocument(raw, key))
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}

/**
 * 读取 records.json，并保留原始字节（迁移前备份要用逐字节的原文件）。
 * 文件不存在或不是合法 JSON 时 doc 为 null（沿用 readJson 的旧行为），raw 在坏 JSON 时仍保留。
 */
async function readRecordsFile(file, key = null) {
  let raw
  try {
    raw = await fs.readFile(file)
  } catch (error) {
    if (error && error.code === 'ENOENT') return { doc: null, raw: null }
    throw error
  }
  try {
    return { doc: JSON.parse(decodeDocument(raw.toString('utf8'), key)), raw }
  } catch (error) {
    if (error instanceof SyntaxError) return { doc: null, raw }
    throw error
  }
}

let tmpSequence = 0

/**
 * 同一目标的写入必须串行。
 *
 * 只做"唯一临时文件名"还不够：Windows 上两个并发 rename 指向同一个目标会返回
 * EPERM/EBUSY（目标正被替换）。归档写入与连续性写入确实会并发调用 saveState()，
 * 所以这里按目标路径排队，并保留少量重试应对杀毒/索引器短暂占用。
 */
const writeQueues = new Map()

function runExclusive(file, task) {
  const previous = writeQueues.get(file) ?? Promise.resolve()
  const run = previous.then(task, task)
  // 队列本身永不 reject，否则后续写入会被前一次的失败连坐。
  writeQueues.set(
    file,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

async function writeAtomic(file, text) {
  return runExclusive(file, async () => {
    tmpSequence = (tmpSequence + 1) % 1000000000
    const tmp = `${file}.${process.pid}.${tmpSequence}.tmp`
    await fs.writeFile(tmp, text, 'utf8')
    let lastError = null
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.rename(tmp, file)
        return
      } catch (error) {
        lastError = error
        const code = error && error.code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOENT') break
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
      }
    }
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw lastError
  })
}

/** 文件支撑的记忆存储：记忆卡、状态与原文归档。 */
export class MemoryStore {
  constructor(dir, options = {}) {
    this.dir = dir
    // 静态加密（P2-4，可选）：key 为 null 时所有读写保持明文（旧行为）。
    this.encryptionKey = normalizeEncryptionKey(options && (options.encryptionKey ?? options.key))
    this.records = new Map()
    this.state = emptyState()
    this.recordsPath = path.join(dir, 'records.json')
    this.statePath = path.join(dir, 'state.json')
    this.archivePath = path.join(dir, 'archive.jsonl')
    this.loaded = false
    this.recordsDocVersion = MEMORY_SCHEMA_VERSION
    this.recordsMigratedFrom = null
    /** 待落盘的旧库原始字节：load() 见到 v1/无 version 文档时记下，首次写 records.json 前备份一次。 */
    this.pendingMigrationBackup = null
    /** 最近一次迁移前备份结果 { file, status, targetVersion }；没有创建/复用备份时为 null。 */
    this.recordsBackup = null
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true })
    const { doc, raw } = await readRecordsFile(this.recordsPath, this.encryptionKey)
    this.pendingMigrationBackup = null
    this.recordsMigratedFrom = null
    if (doc && Array.isArray(doc.records)) {
      // 兼容旧 records.json（version 1 或无 version）：加载时在内存中迁移到当前模型，
      // 下一次 saveRecords 时以当前 schema 版本落盘。迁移幂等，不删除旧字段。
      // 原始字节先记在内存里，首次落盘前由 backupMigratedRecords() 备份（只读加载不写盘）。
      const migration = migrateRecordsDocument(doc)
      this.recordsDocVersion = migration.version
      this.recordsMigratedFrom = migration.migrated ? migration.fromVersion : null
      if (migration.migrated && raw) {
        this.pendingMigrationBackup = { bytes: raw, fromVersion: migration.fromVersion }
      }
      for (const record of migration.records) {
        if (record && typeof record.id === 'string' && record.id) this.records.set(record.id, record)
      }
    }
    const state = await readJson(this.statePath, this.encryptionKey)
    if (state && typeof state === 'object') {
      const base = emptyState()
      this.state = {
        ...base,
        ...state,
        entity: { ...base.entity, ...(state.entity && typeof state.entity === 'object' ? state.entity : {}) },
        counters: { ...base.counters, ...(state.counters && typeof state.counters === 'object' ? state.counters : {}) },
        recall_permits: Array.isArray(state.recall_permits) ? state.recall_permits : [],
        pin_overflow: Array.isArray(state.pin_overflow) ? state.pin_overflow : [],
        archive_watermarks:
          state.archive_watermarks && typeof state.archive_watermarks === 'object' ? state.archive_watermarks : {},
      }
    }
    if (this.encryptionKey) await this._encryptExistingStorage()
    this.loaded = true
    return this
  }

  /**
   * 开启加密后，把仍是明文的 records / state / archive 立即改写成加密信封（只在 load 成功后做）。
   * 已有加密文件跳过；混合归档逐行处理后统一写成加密行。
   */
  async _encryptExistingStorage() {
    for (const file of [this.recordsPath, this.statePath]) {
      try {
        const raw = await fs.readFile(file, 'utf8')
        if (isEncryptedEnvelope(raw)) continue
        await writeAtomic(file, encodeDocument(raw, this.encryptionKey))
      } catch (error) {
        if (error && error.code === 'ENOENT') continue
        throw error
      }
    }
    let archiveText = ''
    try {
      archiveText = await fs.readFile(this.archivePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      throw error
    }
    const lines = archiveText.split('\n').filter((line) => line.trim().length > 0)
    let changed = false
    const rewritten = []
    for (const line of lines) {
      const plaintext = decodeDocument(line, this.encryptionKey)
      if (!isEncryptedEnvelope(line)) changed = true
      rewritten.push(encodeDocument(plaintext, this.encryptionKey))
    }
    if (changed) await writeAtomic(this.archivePath, rewritten.length ? `${rewritten.join('\n')}\n` : '')
  }

  list() {
    return [...this.records.values()]
  }

  get(id) {
    return this.records.get(id)
  }

  has(id) {
    return this.records.has(id)
  }

  size() {
    return this.records.size
  }

  async put(record) {
    normalizeRecord(record)
    this.records.set(record.id, record)
    await this.saveRecords()
    return record
  }

  async remove(id) {
    if (!this.records.delete(id)) return false
    await this.saveRecords()
    await this.purgeArchive(id)
    return true
  }

  /**
   * 首次把迁移结果写回 records.json 之前，保留迁移前的原始文件（只做一次）。
   * - v1 / 无 version 的库：load() 记下原始字节，第一次 saveRecords() 触发；
   * - 已有同名备份不覆盖；v2 及更高版本的库没有待备份状态，不创建备份、不降级；
   * - 备份失败会抛错，saveRecords 随之中止且不写 records.json（原文件保持旧版原样）；
   *   待备份状态保留，修复原因后下一次保存会重试。
   */
  async backupMigratedRecords() {
    const pending = this.pendingMigrationBackup
    if (!pending) return null
    // 开启加密时，迁移前备份同样以加密信封保存（旧明文备份不会被创建）。
    const backupBytes = this.encryptionKey
      ? Buffer.from(encodeDocument(pending.bytes.toString('utf8'), this.encryptionKey), 'utf8')
      : pending.bytes
    const result = await ensurePreMigrationBackup({
      dir: this.dir,
      targetVersion: this.recordsDocVersion ?? MEMORY_SCHEMA_VERSION,
      bytes: backupBytes,
    })
    // 只有备份成功（新建或已存在）才解除待备份状态；失败时保留，便于下次重试。
    this.pendingMigrationBackup = null
    this.recordsBackup = result
    return result
  }

  async saveRecords() {
    await this.backupMigratedRecords()
    const doc = { version: this.recordsDocVersion ?? MEMORY_SCHEMA_VERSION, updated_at: new Date().toISOString(), records: this.list() }
    await writeAtomic(this.recordsPath, encodeDocument(JSON.stringify(doc, null, 2), this.encryptionKey))
  }

  async saveState() {
    this.state.updated_at = new Date().toISOString()
    await writeAtomic(this.statePath, encodeDocument(JSON.stringify(this.state, null, 2), this.encryptionKey))
  }

  async archive(entry) {
    await fs.appendFile(this.archivePath, `${encodeLine(entry, this.encryptionKey)}\n`, 'utf8')
  }

  async readArchive(limit) {
    let text = ''
    try {
      text = await fs.readFile(this.archivePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return []
      throw error
    }
    const lines = text.split('\n').filter((line) => line.trim().length > 0)
    const tail = typeof limit === 'number' && limit > 0 ? lines.slice(-limit) : lines
    const entries = []
    for (const line of tail) {
      try {
        entries.push(JSON.parse(decodeDocument(line, this.encryptionKey)))
      } catch (error) {
        if (isEncryptionError(error)) throw error
        // 损坏的归档行只跳过，不影响召回。
      }
    }
    return entries
  }

  /** 追加一条归档记录（对话轮次或记忆卡）。 */
  async archiveTurn(entry) {
    await fs.appendFile(this.archivePath, `${encodeLine(entry, this.encryptionKey)}\n`, 'utf8')
  }

  async readArchiveLines() {
    let text = ''
    try {
      text = await fs.readFile(this.archivePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return []
      throw error
    }
    const lines = text.split('\n').filter((line) => line.trim().length > 0)
    const entries = []
    for (const line of lines) {
      try {
        entries.push(JSON.parse(decodeDocument(line, this.encryptionKey)))
      } catch (error) {
        if (isEncryptionError(error)) throw error
        // 损坏的归档行只跳过，不影响召回与统计。
      }
    }
    return entries
  }

  /** 明确删除时连带清理归档里引用该记忆的派生副本。 */
  async purgeArchive(memoryId) {
    return this.purgeArchiveWhere((entry) => entry.memory_id === memoryId)
  }

  /** 按条件重写归档并返回删除条数；损坏行原样保留。 */
  async purgeArchiveWhere(predicate) {
    let text = ''
    try {
      text = await fs.readFile(this.archivePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return 0
      throw error
    }
    const lines = text.split('\n').filter((line) => line.trim().length > 0)
    const kept = []
    let removed = 0
    for (const line of lines) {
      let entry = null
      try {
        entry = decodeLine(line, this.encryptionKey)
      } catch (error) {
        if (isEncryptionError(error)) throw error
        kept.push(line)
        continue
      }
      let drop = false
      try {
        drop = predicate(entry) === true
      } catch {
        drop = false
      }
      if (drop) removed += 1
      else kept.push(line)
    }
    if (removed > 0) await writeAtomic(this.archivePath, kept.length ? `${kept.join('\n')}\n` : '')
    return removed
  }

  /** 归档总量与分布（按会话、按说话方、时间跨度）。 */
  async archiveStats() {
    const entries = await this.readArchiveLines()
    let bytes = 0
    try {
      bytes = (await fs.stat(this.archivePath)).size
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
    const bySession = {}
    const bySpeaker = { user: 0, assistant: 0, other: 0 }
    let turns = 0
    let memoryCards = 0
    let first = null
    let last = null
    for (const entry of entries) {
      if (entry.kind === 'turn') {
        turns += 1
        const id = entry.session_id ?? '(unknown)'
        bySession[id] = (bySession[id] ?? 0) + 1
        if (entry.speaker === 'user') bySpeaker.user += 1
        else if (entry.speaker === 'assistant') bySpeaker.assistant += 1
        else bySpeaker.other += 1
      } else {
        memoryCards += 1
      }
      if (typeof entry.at === 'string') {
        if (first === null || entry.at < first) first = entry.at
        if (last === null || entry.at > last) last = entry.at
      }
    }
    return {
      entries: entries.length,
      turns,
      memoryCards,
      bytes,
      first,
      last,
      bySpeaker,
      sessions: Object.keys(bySession).length,
      bySession,
      watermarks: Object.keys(this.state.archive_watermarks ?? {}).length,
    }
  }

  async stats() {
    let archiveEntries = 0
    try {
      const text = await fs.readFile(this.archivePath, 'utf8')
      archiveEntries = text.split('\n').filter((line) => line.trim().length > 0).length
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
    return { records: this.records.size, archiveEntries }
  }
}
