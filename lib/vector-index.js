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

import { createEmbedder } from './embedder.js'

const CACHE_VERSION = 1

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
    this.dim = Number(config.dim) || 0
    this.vectors = new Map()
    this.embedder = null
    this.loaded = false
    this.embedded = 0
    this.lastError = null
    this.cachePath = path.join(this.dataDir, `vectors-${this.model.replace(/[^a-zA-Z0-9._-]+/g, '_')}.bin`)
  }

  async load() {
    if (this.loaded) return
    this.loaded = true
    try {
      const buf = await readFile(this.cachePath)
      const nl = buf.indexOf(10)
      if (nl < 0) return
      const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'))
      if (meta.version !== CACHE_VERSION || meta.model !== this.model || !Array.isArray(meta.ids)) return
      const dim = Number(meta.dim) || 0
      const count = meta.ids.length
      const body = buf.subarray(nl + 1)
      if (dim <= 0 || body.length < count * dim * 4) return
      for (let i = 0; i < count; i += 1) {
        const v = new Float32Array(dim)
        const off = i * dim * 4
        for (let d = 0; d < dim; d += 1) v[d] = body.readFloatLE(off + d * 4)
        this.vectors.set(meta.ids[i], v)
      }
      this.dim = dim
    } catch {
      // 没有缓存或缓存损坏：下次 sync 会重建
    }
  }

  async save() {
    const ids = [...this.vectors.keys()]
    // 空表也要写回：清理掉最后一个向量后，旧缓存文件必须被清空，而不是原样留在磁盘上。
    const dim = ids.length > 0 ? this.dim || this.vectors.get(ids[0]).length : this.dim || 0
    const header = Buffer.from(JSON.stringify({ version: CACHE_VERSION, model: this.model, dim, ids }) + '\n', 'utf8')
    const body = Buffer.alloc(ids.length * dim * 4)
    let off = 0
    for (const id of ids) {
      const v = this.vectors.get(id)
      for (let i = 0; i < dim; i += 1) body.writeFloatLE(v[i] ?? 0, off + i * 4)
      off += dim * 4
    }
    await mkdir(this.dataDir, { recursive: true })
    const tmp = `${this.cachePath}.tmp-${process.pid}`
    await writeFile(tmp, Buffer.concat([header, body]))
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
    missing.forEach((e, i) => {
      const v = normalize(vectors[i])
      if (!this.dim) this.dim = v.length
      this.vectors.set(e.id, v)
    })
    this.embedded += missing.length
    this.lastError = null
    await this.save()
    return { added: missing.length, total: this.vectors.size }
  }

  async queryVector(text) {
    const q = `${this.config.queryPrefix || ''}${text}`
    const [v] = await this.embedRaw([q])
    if (!v) throw new Error('embedding 返回为空')
    if (!this.dim) this.dim = v.length
    return normalize(v)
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
    }
  }

  async close() {
    try {
      await this.embedder?.close?.()
    } catch {
      // 忽略
    }
    this.embedder = null
  }
}
