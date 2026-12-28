/**
 * 向量索引：给归档条目算 embedding，落盘缓存，按余弦排序。
 *
 * 设计要点：
 *  - 可选增强：没配置 / 启动失败 / 模型下载失败，都抛给调用方退回 BM25。
 *  - 增量：只给缺失的条目算向量；归档被 purge 掉的条目向量会被丢弃。
 *  - 缓存：向量是派生数据，放在 dataDir 的 vectors-<model>.bin（删掉会自动重建）。
 *  - 归一化：入库即 L2 归一化，查询时点积即余弦。
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { createEmbedder } from './embedder.js'
import { decodeBuffer, encodeBuffer, isEncryptedBuffer, isEncryptionError, normalizeEncryptionKey } from './encryption.js'

const CACHE_VERSION = 1

/**
 * 缓存指纹（P2-1）：决定入库向量是否可比。model / provider / HTTP endpoint / maxChars 任一变化
 * 都让旧缓存失效并重建；queryPrefix 只影响查询文本，不影响入库向量，故不参与。
 */
export function embeddingCacheFingerprint(config, model) {
  const source = config && typeof config === 'object' ? config : {}
  const provider = source.provider || 'python'
  const endpoint = provider === 'http' ? String(source.endpoint || '') : ''
  const maxChars = Number(source.maxChars) || 2000
  return createHash('sha256')
    .update(JSON.stringify({ version: CACHE_VERSION, provider, model: model || '', endpoint, maxChars }))
    .digest('hex')
    .slice(0, 24)
}

function normalize(vec) {
  const f = vec instanceof Float32Array ? vec : Float32Array.from(vec)
  let n = 0
  for (let i = 0; i < f.length; i += 1) n += f[i] * f[i]
  n = Math.sqrt(n) || 1
  const out = new Float32Array(f.length)
  for (let i = 0; i < f.length; i += 1) out[i] = f[i] / n
  return out
}

export class VectorIndex {
  constructor(config, options = {}) {
    this.config = config
    this.dataDir = options.dataDir || '.'
    this.model = config.model || 'BAAI/bge-small-zh-v1.5'
    this.provider = config.provider || 'python'
    this.fingerprint = embeddingCacheFingerprint(config, this.model)
    this.dim = Number(config.dim) || 0
    this.vectors = new Map()
    this.embedder = null
    this.loaded = false
    this.embedded = 0
    this.lastError = null
    this.store =
      options.store && typeof options.store.load === 'function' && typeof options.store.save === 'function'
        ? options.store
        : null
    this.encryptionKey = normalizeEncryptionKey(options && (options.encryptionKey ?? options.key))
    if (this.store && this.encryptionKey) {
      throw new Error('SQLite 向量表不支持静态加密；请关闭 archiveIndex.vector.sqlite 或静态加密。')
    }
    this.loadError = null
    this._cacheWasEncrypted = true
    this.fileCachePath = path.join(this.dataDir, `vectors-${this.model.replace(/[^a-zA-Z0-9._-]+/g, '_')}.bin`)
    this.cachePath = this.store && typeof this.store.path === 'string' ? this.store.path : this.fileCachePath
  }

  async load() {
    if (this.loaded) {
      if (this.loadError) throw this.loadError
      return
    }
    this.loaded = true
    try {
      if (this.store) {
        const cached = await this.store.load()
        const accepted = this._validateCache(cached)
        if (accepted) {
          this.vectors = accepted.vectors
          this.dim = accepted.dim
          return
        }
        if (cached !== null) return
        // 首次切到 SQLite 向量表：若旧的二进制缓存仍有效，迁进去避免全量重算 embedding。
        const legacy = await this._loadFileCache().catch(() => null)
        const migrated = this._validateCache(legacy)
        if (!migrated) return
        this.vectors = migrated.vectors
        this.dim = migrated.dim
        await this.store.save({
          version: CACHE_VERSION,
          model: this.model,
          provider: this.provider,
          fingerprint: this.fingerprint,
          dim: this.dim,
          ids: [...this.vectors.keys()],
          vectors: this.vectors,
        })
        return
      }
      const accepted = this._validateCache(await this._loadFileCache())
      if (!accepted) return
      this.vectors = accepted.vectors
      this.dim = accepted.dim
      if (this.encryptionKey && this._cacheWasEncrypted === false) {
        // 开启加密后首次读到旧明文缓存：立即改写为加密文件。
        await this.save()
      }
    } catch (error) {
      if (isEncryptionError(error)) {
        this.loadError = error
        this.lastError = error.message
        throw error
      }
      // 没有缓存或缓存损坏：下次 sync 会重建
    }
  }

  /** 校验缓存元数据与向量维度；接受则返回归一化后的 Map/dim，否则返回 null。 */
  _validateCache(cached) {
    if (!cached || typeof cached !== 'object') return null
    const meta = cached
    if (meta.version !== CACHE_VERSION || meta.model !== this.model || !Array.isArray(meta.ids)) return null
    if (typeof meta.fingerprint === 'string') {
      if (meta.fingerprint !== this.fingerprint) return null
    } else if (this.provider !== 'python') {
      // 旧缓存没有指纹：默认 python 本地提供方可沿用；http 端点/model 来源无法确认，必须重建。
      return null
    }
    const dim = Number(meta.dim) || 0
    const configuredDim = Number(this.config.dim) || 0
    if (configuredDim > 0 && dim !== configuredDim) return null
    const source = meta.vectors instanceof Map ? meta.vectors : null
    if (!source || dim <= 0 || source.size !== meta.ids.length) return null
    const next = new Map()
    for (const id of meta.ids) {
      const vector = source.get(String(id))
      if (!vector || vector.length !== dim) return null
      next.set(String(id), vector)
    }
    return { vectors: next, dim }
  }

  /** 读取二进制文件缓存，统一成 store 的返回形状；无缓存/损坏返回 null。 */
  async _loadFileCache() {
    const rawBuffer = await readFile(this.fileCachePath)
    this._cacheWasEncrypted = isEncryptedBuffer(rawBuffer)
    const buf = decodeBuffer(rawBuffer, this.encryptionKey)
    const nl = buf.indexOf(10)
    if (nl < 0) return null
    const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'))
    if (!meta || typeof meta !== 'object' || !Array.isArray(meta.ids)) return null
    const dim = Number(meta.dim) || 0
    const count = meta.ids.length
    const body = buf.subarray(nl + 1)
    if (dim <= 0 || body.length < count * dim * 4) return null
    const vectors = new Map()
    for (let i = 0; i < count; i += 1) {
      const v = new Float32Array(dim)
      const off = i * dim * 4
      for (let d = 0; d < dim; d += 1) v[d] = body.readFloatLE(off + d * 4)
      vectors.set(String(meta.ids[i]), v)
    }
    return { ...meta, dim, vectors }
  }

  async save() {
    const ids = [...this.vectors.keys()]
    // 空表也要写回：清理掉最后一个向量后，旧缓存文件必须被清空，而不是原样留在磁盘上。
    const dim = ids.length > 0 ? this.dim || this.vectors.get(ids[0]).length : this.dim || 0
    const headerMeta = {
      version: CACHE_VERSION,
      model: this.model,
      provider: this.provider,
      fingerprint: this.fingerprint,
      dim,
      ids,
    }
    if (this.store) {
      await this.store.save({ ...headerMeta, vectors: this.vectors })
      return
    }
    const header = Buffer.from(JSON.stringify(headerMeta) + '\n', 'utf8')
    const body = Buffer.alloc(ids.length * dim * 4)
    let off = 0
    for (const id of ids) {
      const v = this.vectors.get(id)
      for (let i = 0; i < dim; i += 1) body.writeFloatLE(v[i] ?? 0, off + i * 4)
      off += dim * 4
    }
    await mkdir(this.dataDir, { recursive: true })
    const tmp = `${this.cachePath}.tmp-${process.pid}`
    const payload = Buffer.concat([header, body])
    await writeFile(tmp, this.encryptionKey ? encodeBuffer(payload, this.encryptionKey) : payload)
    await rename(tmp, this.cachePath)
  }

  _embedder() {
    if (!this.embedder) this.embedder = createEmbedder(this.config)
    return this.embedder
  }

  async embedRaw(texts) {
    return this._embedder().embed(texts)
  }

  /**
   * 对齐索引：删掉已不在归档里的向量，给新条目补向量并落盘。
   * 返回 { added, total }。
   */
  async sync(entries) {
    await this.load()
    const live = new Set(entries.map((e) => e.id))
    let removed = 0
    for (const id of [...this.vectors.keys()]) {
      if (!live.has(id)) {
        this.vectors.delete(id)
        removed += 1
      }
    }
    const missing = entries.filter((e) => !this.vectors.has(e.id))
    if (missing.length === 0) {
      // 只删除、没有新增时也要落盘，否则缓存文件会一直保留已删条目的向量。
      if (removed > 0) await this.save()
      return { added: 0, total: this.vectors.size }
    }

    const maxChars = Number(this.config.maxChars) || 2000
    const texts = missing.map((e) => String(e.text ?? '').slice(0, maxChars))
    const vectors = await this.embedRaw(texts)
    if (!Array.isArray(vectors) || vectors.length !== missing.length) {
      throw new Error('embedding 返回数量不匹配')
    }
    // 先整体校验再写入，避免维度不一致时把一半坏向量留进内存/缓存。
    const prepared = []
    let nextDim = this.dim
    for (let i = 0; i < vectors.length; i += 1) {
      const raw = vectors[i]
      if (!raw || typeof raw.length !== 'number' || raw.length === 0) {
        throw new Error('embedding 返回空向量')
      }
      const v = normalize(vectors[i])
      if (nextDim > 0 && v.length !== nextDim) {
        throw new Error(`embedding 维度不一致：期望 ${nextDim}，实际 ${v.length}`)
      }
      if (!nextDim) nextDim = v.length
      prepared.push({ id: missing[i].id, vector: v })
    }
    if (!this.dim) this.dim = nextDim
    for (const item of prepared) this.vectors.set(item.id, item.vector)
    this.embedded += missing.length
    this.lastError = null
    await this.save()
    return { added: missing.length, total: this.vectors.size }
  }

  async queryVector(text) {
    const q = `${this.config.queryPrefix || ''}${text}`
    const [v] = await this.embedRaw([q])
    if (!v || typeof v.length !== 'number' || v.length === 0) throw new Error('embedding 返回为空')
    const vector = normalize(v)
    if (this.dim > 0 && vector.length !== this.dim) {
      throw new Error(`查询向量维度不一致：期望 ${this.dim}，实际 ${vector.length}`)
    }
    if (!this.dim) this.dim = v.length
    return vector
  }

  stats() {
    return {
      enabled: true,
      provider: this.config.provider || 'python',
      model: this.model,
      dim: this.dim || null,
      vectors: this.vectors.size,
      embedded: this.embedded,
      lastError: this.lastError,
      cache: this.cachePath,
      cacheBackend: this.store ? 'sqlite' : 'file',
    }
  }

  async close() {
    try {
      await this.embedder?.close?.()
    } catch {
      // 忽略
    }
    this.embedder = null
    try {
      await this.store?.close?.()
    } catch {
      // 忽略
    }
  }
}
