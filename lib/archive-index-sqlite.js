/**
 * 归档词法索引的 SQLite 后端（可选，默认关闭）：P1-3。
 *
 * 与内存版 ArchiveIndex 保持同一检索口径（复用 archive-search.js），
 * 但把块级 token 倒排（FTS5）、chunk 正文与条目级 df 落到 SQLite 文件，
 * 减少常驻内存的 postings 与 chunks；消息级 entries / byId 仍留在内存，
 * 以便向量同步、自动提炼与会话摘要继续使用。
 *
 * 只通过动态 import 加载（node:sqlite 在较旧 Node 上可能不可用）；
 * 开启方式：archiveIndex.sqlite.enabled = true（见 README）。
 * 数据库文件含归档原文 token 与 chunk 文本，隐私级别等同于 archive.jsonl，不提交到版本库。
 */
import { mkdirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { ARCHIVE_INDEX_DEFAULTS } from './engine.js'
import { splitLongText } from './archive-index.js'
import { searchArchive } from './archive-search.js'

const SCHEMA_VERSION = '1'

export class SqliteArchiveIndex {
  constructor(rawConfig, options = {}) {
    const source = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
    this.config = { ...ARCHIVE_INDEX_DEFAULTS, ...source }
    this.entries = []
    this.byId = new Map()
    this.totalTokens = 0
    this.chunkCountValue = 0
    this.postingsCount = 0
    this.degraded = null
    this.builtOnce = false
    this.builtAt = 0
    this.lastCheckAt = 0
    this.lastFileBytes = -1
    this.vectors = new Map()
    this.bulk = false
    this.closed = false

    const sqliteCfg = this.config.sqlite && typeof this.config.sqlite === 'object' ? this.config.sqlite : {}
    const dataDir = options.dataDir || ''
    const rawPath = typeof sqliteCfg.path === 'string' && sqliteCfg.path.trim() ? sqliteCfg.path.trim() : 'archive-index.sqlite'
    this.dbPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(dataDir || '.', rawPath)
    mkdirSync(path.dirname(this.dbPath), { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    this._initializeSchema()
    this._prepare()
    this._loadFromDb()
  }

  get size() {
    return this.entries.length
  }

  _initializeSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS entries (
        idx INTEGER PRIMARY KEY,
        id TEXT UNIQUE NOT NULL,
        session_id TEXT,
        seq INTEGER,
        at TEXT,
        speaker TEXT,
        text TEXT,
        len INTEGER NOT NULL,
        turn INTEGER,
        round_id TEXT
      );
      CREATE TABLE IF NOT EXISTS chunks (
        idx INTEGER PRIMARY KEY,
        entry_idx INTEGER NOT NULL,
        text TEXT NOT NULL,
        tokens TEXT NOT NULL,
        len INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS doc_freq (token TEXT PRIMARY KEY, df INTEGER NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(tokens, tokenize='unicode61');
    `)
    const version = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('schemaVersion')
    if (!version || version.value !== SCHEMA_VERSION) {
      // 旧库或空库：清空重建（索引可从归档重建，不必迁移）。
      this.db.exec('DELETE FROM chunk_fts; DELETE FROM chunks; DELETE FROM entries; DELETE FROM doc_freq; DELETE FROM meta;')
      this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schemaVersion', SCHEMA_VERSION)
    }
  }

  _prepare() {
    this.stmt = {
      insertEntry: this.db.prepare(
        'INSERT INTO entries(idx, id, session_id, seq, at, speaker, text, len, turn, round_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      insertChunk: this.db.prepare('INSERT INTO chunks(idx, entry_idx, text, tokens, len) VALUES (?, ?, ?, ?, ?)'),
      insertFts: this.db.prepare('INSERT INTO chunk_fts(rowid, tokens) VALUES (?, ?)'),
      upsertDf: this.db.prepare('INSERT INTO doc_freq(token, df) VALUES (?, 1) ON CONFLICT(token) DO UPDATE SET df = df + 1'),
      getDf: this.db.prepare('SELECT df FROM doc_freq WHERE token = ?'),
      countDf: this.db.prepare('SELECT COUNT(*) AS n FROM doc_freq'),
      chunksForToken: this.db.prepare(
        'SELECT c.idx AS chunkIdx, c.entry_idx AS entryIdx, c.text AS text, c.len AS len, c.tokens AS tokens FROM chunks c WHERE c.idx IN (SELECT rowid - 1 FROM chunk_fts WHERE chunk_fts MATCH ?) ORDER BY c.idx',
      ),
      firstChunk: this.db.prepare('SELECT idx AS chunkIdx, text FROM chunks WHERE entry_idx = ? ORDER BY idx LIMIT 1'),
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    }
  }

  _getMeta(key) {
    const row = this.stmt.getMeta.get(key)
    return row && row.value !== undefined && row.value !== null ? String(row.value) : null
  }

  _loadFromDb() {
    const num = (key, fallback) => {
      const raw = this._getMeta(key)
      if (raw === null || raw === '') return fallback
      const value = Number(raw)
      return Number.isFinite(value) ? value : fallback
    }
    this.builtAt = num('builtAt', 0)
    this.lastFileBytes = num('lastFileBytes', -1)
    this.totalTokens = num('totalTokens', 0)
    this.chunkCountValue = num('chunkCount', 0)
    this.postingsCount = num('postings', 0)
    const degradedMeta = this._getMeta('degraded')
    this.degraded = degradedMeta ? degradedMeta : null
    this.builtOnce = this.builtAt > 0
    // 首次 ensureFresh 立即按文件大小校验，避免重启后漏掉归档变化。
    this.lastCheckAt = 0
    // 即使尚未做过全量构建（builtAt=0，例如只发生过增量 addEntry），也把已写入的 entries 载入，
    // 保持 byId / 搜索可用；首次 ensureFresh 仍会因 builtOnce=false 而做一次全量重建。
    const rows = this.db.prepare('SELECT idx, id, session_id, seq, at, speaker, text, len, turn, round_id FROM entries ORDER BY idx').all()
    for (const row of rows) {
      const turn = row.turn === null || row.turn === undefined ? null : Number(row.turn)
      const roundId = row.round_id || (turn !== null ? `${row.session_id ?? '?'}#t${turn}` : row.id)
      const entry = {
        idx: row.idx,
        id: row.id,
        session_id: row.session_id ?? null,
        seq: row.seq ?? null,
        at: row.at ?? null,
        speaker: row.speaker ?? 'unknown',
        text: row.text ?? '',
        len: Number(row.len) || 0,
        turn,
        roundId,
      }
      this.entries.push(entry)
      this.byId.set(entry.id, entry.idx)
    }
  }

  _persistMeta() {
    this.stmt.setMeta.run('builtAt', String(this.builtAt || 0))
    this.stmt.setMeta.run('lastFileBytes', String(this.lastFileBytes))
    this.stmt.setMeta.run('totalTokens', String(this.totalTokens))
    this.stmt.setMeta.run('chunkCount', String(this.chunkCountValue))
    this.stmt.setMeta.run('postings', String(this.postingsCount))
    this.stmt.setMeta.run('degraded', this.degraded ? String(this.degraded) : '')
  }

  /** 注入外部向量表（id → 归一化 Float32Array）；由 VectorIndex 提供。 */
  setVectors(map) {
    this.vectors = map instanceof Map ? map : new Map()
  }

  clear() {
    this.db.exec('DELETE FROM chunk_fts; DELETE FROM chunks; DELETE FROM entries; DELETE FROM doc_freq; DELETE FROM meta;')
    this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schemaVersion', SCHEMA_VERSION)
    this.entries = []
    this.byId = new Map()
    this.totalTokens = 0
    this.chunkCountValue = 0
    this.postingsCount = 0
    this.degraded = null
    this.builtOnce = false
    this.builtAt = 0
    this.lastCheckAt = 0
    this.lastFileBytes = -1
  }

  /**
   * 把一条归档记录加入索引。返回是否真的加入。
   * 只收对话轮次，明确排除 harness 注入的运行时上下文与空正文。
   * 语义与内存版 ArchiveIndex.addEntry 完全一致（同 id、同 roundId、同切块）。
   */
  addEntry(entry) {
    if (!this.config.enabled) return false
    if (!entry || entry.kind !== 'turn') return false
    if (entry.system_context === true) return false
    const text = typeof entry.text === 'string' ? entry.text.trim() : ''
    if (!text) return false
    const id = `${entry.session_id ?? '?'}#${entry.seq ?? '?'}`
    if (this.byId.has(id)) return false
    if (this.entries.length >= this.config.maxEntries) {
      if (this.degraded === null) {
        this.degraded = 'max_entries'
        if (!this.bulk) this._persistMeta()
      }
      return false
    }
    const maxTokens = Math.max(1, Number(this.config.maxEntryTokens) || 600)
    const maxChunks = Math.max(1, Number(this.config.maxChunksPerEntry) || 40)
    const pieces = splitLongText(text, maxTokens, maxChunks)
    if (pieces.length === 0) return false
    const turn = Number.isFinite(Number(entry.turn)) ? Number(entry.turn) : null
    const roundId = turn !== null ? `${entry.session_id ?? '?'}#t${turn}` : id
    const idx = this.entries.length
    const entryRow = {
      idx,
      id,
      session_id: entry.session_id ?? null,
      seq: entry.seq ?? null,
      at: entry.at ?? null,
      speaker: entry.speaker ?? 'unknown',
      text,
      len: 0,
      turn,
      roundId,
    }
    const entryTokenSet = new Set()
    let nextChunkIdx = this.chunkCountValue
    for (const piece of pieces) {
      const tf = new Map()
      for (const token of piece.tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
      const tokensText = piece.tokens.join(' ')
      this.stmt.insertChunk.run(nextChunkIdx, idx, piece.text, tokensText, piece.tokens.length)
      this.stmt.insertFts.run(nextChunkIdx + 1, tokensText)
      for (const token of tf.keys()) {
        entryTokenSet.add(token)
        this.postingsCount += 1
      }
      entryRow.len += piece.tokens.length
      this.totalTokens += piece.tokens.length
      nextChunkIdx += 1
      this.chunkCountValue += 1
    }
    for (const token of entryTokenSet) this.stmt.upsertDf.run(token)
    this.stmt.insertEntry.run(
      idx,
      id,
      entryRow.session_id,
      entryRow.seq,
      entryRow.at,
      entryRow.speaker,
      text,
      entryRow.len,
      entryRow.turn,
      entryRow.roundId,
    )
    this.entries.push(entryRow)
    this.byId.set(id, idx)
    if (!this.bulk) this._persistMeta()
    return true
  }

  async rebuild(store) {
    this.clear()
    let lines = []
    try {
      lines = await store.readArchiveLines()
    } catch {
      lines = []
    }
    this.bulk = true
    this.db.exec('BEGIN')
    try {
      for (const entry of lines) this.addEntry(entry)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败时下面仍会 clear 重置状态。
      }
      this.bulk = false
      this.clear()
      throw error
    }
    this.bulk = false
    this.builtOnce = true
    this.builtAt = Date.now()
    this.lastCheckAt = this.builtAt
    try {
      this.lastFileBytes = (await stat(store.archivePath)).size
    } catch {
      this.lastFileBytes = -1
    }
    this._persistMeta()
    return this.entries.length
  }

  /**
   * 惰性保鲜：与内存版一致。重启后从 SQLite 载入已有索引，
   * 首次调用立即按归档文件大小校验；之后按 recheckMs 间隔检查。
   */
  async ensureFresh(store) {
    if (!this.config.enabled) return { rebuilt: false, skipped: 'disabled' }
    if (!this.builtOnce) {
      const entries = await this.rebuild(store)
      return { rebuilt: true, entries }
    }
    const now = Date.now()
    if (now - this.lastCheckAt < this.config.recheckMs) return { rebuilt: false }
    this.lastCheckAt = now
    let bytes = -1
    try {
      bytes = (await stat(store.archivePath)).size
    } catch {
      bytes = -1
    }
    if (bytes !== this.lastFileBytes) {
      const entries = await this.rebuild(store)
      return { rebuilt: true, entries }
    }
    return { rebuilt: false }
  }

  // ---- searchArchive 数据源接口 ----

  chunkCount() {
    return this.chunkCountValue
  }

  docFreq(token) {
    const row = this.stmt.getDf.get(String(token))
    return row ? Number(row.df) || 0 : 0
  }

  chunksForToken(token) {
    const key = String(token)
    const match = `"${key.replace(/"/g, '""')}"`
    const rows = this.stmt.chunksForToken.all(match)
    const out = []
    for (const row of rows) {
      const tokens = row.tokens ? String(row.tokens).split(' ') : []
      let tf = 0
      for (const item of tokens) if (item === key) tf += 1
      out.push({
        entryIdx: row.entryIdx,
        chunkIdx: row.chunkIdx,
        tf,
        len: Number(row.len) || 0,
        text: row.text ?? '',
      })
    }
    return out
  }

  entryAt(idx) {
    return this.entries[idx]
  }

  firstChunkForEntry(entryIdx) {
    const row = this.stmt.firstChunk.get(entryIdx)
    if (!row) return { chunkIdx: 0, text: '' }
    return { chunkIdx: row.chunkIdx, text: row.text ?? '' }
  }

  /** 与内存版同口径的检索（shared algorithm）。 */
  search(cue, limit = 3, options = {}) {
    return searchArchive(this, this.config, cue, limit, options)
  }

  stats() {
    let distinctTokens = 0
    try {
      const row = this.stmt.countDf.get()
      distinctTokens = row ? Number(row.n) || 0 : 0
    } catch {
      distinctTokens = 0
    }
    return {
      enabled: this.config.enabled,
      entries: this.entries.length,
      chunks: this.chunkCountValue,
      rounds: new Set(this.entries.map((entry) => entry.roundId || entry.id)).size,
      distinctTokens,
      postings: this.postingsCount,
      avgTokensPerEntry: this.entries.length > 0 ? Number((this.totalTokens / this.entries.length).toFixed(1)) : 0,
      avgTokensPerChunk: this.chunkCountValue > 0 ? Number((this.totalTokens / this.chunkCountValue).toFixed(1)) : 0,
      builtAt: this.builtAt > 0 ? new Date(this.builtAt).toISOString() : null,
      degraded: this.degraded,
      minScore: this.config.minScore,
      minCoverage: this.config.minCoverage,
      maxEntries: this.config.maxEntries,
      maxChunksPerEntry: Number(this.config.maxChunksPerEntry) || 40,
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.db.close()
    } catch {
      // 关闭失败不影响退出。
    }
  }
}
