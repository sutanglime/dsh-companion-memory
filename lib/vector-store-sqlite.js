/**
 * SQLite 向量表（P1-3 续）：把归档向量存进独立 SQLite 文件（默认 dataDir/vectors.sqlite）。
 *
 * 为什么不是 sqlite-vec：本插件不绑定原生扩展与平台二进制；这里用可移植的
 * `vectors(entry_id, dim, vec BLOB)` 表持久化 Float32 向量，余弦计算仍在 JS 里完成
 * （与现有 RRF 流程一致）。表结构简单、可增量对齐/删除；失败时 VectorIndex 会退回
 * 二进制缓存（index.js 动态加载本模块，node:sqlite 不可用不影响插件加载）。
 *
 * 隐私：向量是派生数据，但能反映语义，隐私级别低于原文、高于普通配置；同样不进版本库。
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const META_KEY = 'cache'

export class SqliteVectorStore {
  constructor(options = {}) {
    const dataDir = typeof options.dataDir === 'string' ? options.dataDir : ''
    const rawPath = typeof options.path === 'string' && options.path.trim() ? options.path.trim() : 'vectors.sqlite'
    this.path = path.isAbsolute(rawPath) ? rawPath : path.resolve(dataDir || '.', rawPath)
    this.closed = false
    mkdirSync(path.dirname(this.path), { recursive: true })
    this.db = new DatabaseSync(this.path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS vectors (
        entry_id TEXT PRIMARY KEY,
        dim INTEGER NOT NULL,
        vec BLOB NOT NULL
      );
    `)
    this.stmt = {
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      deleteMeta: this.db.prepare('DELETE FROM meta WHERE key = ?'),
      selectVectors: this.db.prepare('SELECT entry_id, dim, vec FROM vectors'),
      insertVector: this.db.prepare('INSERT INTO vectors(entry_id, dim, vec) VALUES (?, ?, ?)'),
      deleteAll: this.db.prepare('DELETE FROM vectors'),
      count: this.db.prepare('SELECT COUNT(*) AS n FROM vectors'),
    }
  }

  /** 读取缓存：返回 { version, model, provider, fingerprint, dim, ids, vectors: Map }；无缓存返回 null。 */
  async load() {
    const row = this.stmt.getMeta.get(META_KEY)
    if (!row || typeof row.value !== 'string') return null
    let meta
    try {
      meta = JSON.parse(row.value)
    } catch {
      return null
    }
    if (!meta || typeof meta !== 'object' || !Array.isArray(meta.ids)) return null
    const dim = Number(meta.dim) || 0
    if (dim <= 0) return null
    const rows = this.stmt.selectVectors.all()
    const byId = new Map()
    for (const item of rows) {
      if (Number(item.dim) !== dim) return null
      const bytes = Buffer.isBuffer(item.vec) ? item.vec : Buffer.from(item.vec ?? [])
      if (bytes.length !== dim * 4) return null
      const vector = new Float32Array(dim)
      for (let d = 0; d < dim; d += 1) vector[d] = bytes.readFloatLE(d * 4)
      byId.set(String(item.entry_id), vector)
    }
    if (byId.size !== meta.ids.length) return null
    const vectors = new Map()
    for (const id of meta.ids) {
      const vector = byId.get(String(id))
      if (!vector) return null
      vectors.set(String(id), vector)
    }
    return { ...meta, dim, vectors }
  }

  /** 整体替换（事务内）：先清空旧行与旧 meta，再写入新 ids 对应的向量与 meta。 */
  async save(payload = {}) {
    const source = payload && typeof payload === 'object' ? payload : {}
    const ids = Array.isArray(source.ids) ? source.ids : []
    const vectors = source.vectors instanceof Map ? source.vectors : new Map()
    const dim = Number(source.dim) || 0
    const meta = {
      version: source.version,
      model: source.model,
      provider: source.provider,
      fingerprint: source.fingerprint,
      dim,
      ids,
    }
    this.db.exec('BEGIN')
    try {
      this.stmt.deleteAll.run()
      this.stmt.deleteMeta.run(META_KEY)
      this.stmt.setMeta.run(META_KEY, JSON.stringify(meta))
      for (const id of ids) {
        const vector = vectors.get(id)
        if (!vector || vector.length !== dim) continue
        const bytes = Buffer.alloc(dim * 4)
        for (let d = 0; d < dim; d += 1) bytes.writeFloatLE(vector[d], d * 4)
        this.stmt.insertVector.run(String(id), dim, bytes)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败时让调用方处理原始错误；VectorIndex 会退回内存/下次重建。
      }
      throw error
    }
  }

  count() {
    const row = this.stmt.count.get()
    return row ? Number(row.n) || 0 : 0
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
