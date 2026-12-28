/**
 * 归档词法索引：把 archive.jsonl 里的对话原文建成内存倒排表，供线索召回。
 *
 * 为什么是词法而不是向量：见 README「已知边界」。这里用 BM25 + IDF，
 * 让专有名词、项目名这类稀有词压过泛词；
 * 排序**不使用**时间或新近衰减（方案硬性要求：旧事不因年头久被压下去）。
 *
 * 该模块只做内存计算，不写盘：索引里含原文 token，落盘等于多一份隐私副本。
 */
import { stat } from 'node:fs/promises'

import { ARCHIVE_INDEX_DEFAULTS, tokenList } from './engine.js'

const DAY_MS = 86400000
// 只有明确问「当前状态」时才启用时间重排；问「当年/之前」的旧事仍不惩罚年代。
const CURRENT_STATE_CUE = /(?:现在|目前|当前|如今|眼下|现时|最近|currently|nowadays|\bnow\b|\bcurrent(?:ly)?\b|\blatest\b)/i
const HISTORICAL_CUE = /(?:之前|以前|当初|当年|那时|小时候|过去|从前|曾经|previously|formerly|\bused to\b|in the past)/i

function isCurrentStateCue(cue) {
  const text = String(cue ?? '')
  return CURRENT_STATE_CUE.test(text) && !HISTORICAL_CUE.test(text)
}

function excerptOf(text, cueTokens, width) {
  if (!text) return ''
  const lower = text.toLowerCase()
  let best = -1
  for (const token of cueTokens) {
    const at = lower.indexOf(token)
    if (at >= 0 && (best < 0 || at < best)) best = at
  }
  if (best < 0) {
    return text.length > width * 2 ? `${text.slice(0, width * 2)}…` : text
  }
  const start = Math.max(0, best - width)
  const end = Math.min(text.length, best + width)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

/**
 * 把长文本切成不超过 maxTokens 的块：
 *  - 短文本（token 数 ≤ maxTokens）原样一块；
 *  - 长文本按换行 / 句末标点切分，贪心合并到 ≤ maxTokens；
 *  - 单句仍过长时按字符硬切（每块 ≤ maxTokens 字符，token 数必然 ≤ maxTokens）；
 *  - 最多 maxChunks 块，避免超长粘贴把索引撑爆。
 */
export function splitLongText(text, maxTokens, maxChunks) {
  const trimmed = text.trim()
  if (!trimmed) return []
  const fullTokens = tokenList(trimmed)
  if (fullTokens.length <= maxTokens) return [{ text: trimmed, tokens: fullTokens }]
  const segments = []
  for (const rawLine of trimmed.split(/\n+/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (tokenList(line).length <= maxTokens) {
      segments.push(line)
      continue
    }
    for (const rawSentence of line.split(/(?<=[。！？!?；;])/)) {
      const sentence = rawSentence.trim()
      if (!sentence) continue
      if (tokenList(sentence).length <= maxTokens) {
        segments.push(sentence)
        continue
      }
      for (let i = 0; i < sentence.length; i += maxTokens) {
        const part = sentence.slice(i, i + maxTokens)
        if (part) segments.push(part)
      }
    }
  }
  const chunks = []
  let current = ''
  const flush = () => {
    const text = current.trim()
    if (text) {
      const tokens = tokenList(text)
      if (tokens.length > 0) chunks.push({ text, tokens })
    }
    current = ''
  }
  for (const segment of segments) {
    if (chunks.length >= maxChunks) break
    const candidate = current ? `${current}\n${segment}` : segment
    if (tokenList(candidate).length <= maxTokens) {
      current = candidate
    } else {
      flush()
      if (chunks.length >= maxChunks) break
      current = segment
    }
  }
  flush()
  return chunks.slice(0, maxChunks)
}

export class ArchiveIndex {
  constructor(rawConfig) {
    const source = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
    this.config = { ...ARCHIVE_INDEX_DEFAULTS, ...source }
    this.entries = []
    this.chunks = []
    this.postings = new Map()
    this.docFreq = new Map()
    this.byId = new Map()
    this.totalTokens = 0
    this.degraded = null
    this.builtOnce = false
    this.builtAt = 0
    this.lastCheckAt = 0
    this.lastFileBytes = -1
    this.vectors = new Map()
  }

  get size() {
    return this.entries.length
  }

  /** 注入外部向量表（id → 归一化 Float32Array）；由 VectorIndex 提供。 */
  setVectors(map) {
    this.vectors = map instanceof Map ? map : new Map()
  }

  clear() {
    this.entries = []
    this.chunks = []
    this.postings = new Map()
    this.docFreq = new Map()
    this.byId = new Map()
    this.totalTokens = 0
    this.degraded = null
    this.builtOnce = false
    this.builtAt = 0
    this.lastFileBytes = -1
  }

  /**
   * 把一条归档记录加入索引。返回是否真的加入。
   * 只收对话轮次，明确排除 harness 注入的运行时上下文与空正文。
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
      if (this.degraded === null) this.degraded = 'max_entries'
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
      tf: new Map(),
      turn,
      roundId,
      chunkIndexes: [],
    }
    const entryTokenSet = new Set()
    for (const piece of pieces) {
      const tf = new Map()
      for (const token of piece.tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
      const chunkIdx = this.chunks.length
      this.chunks.push({
        idx: chunkIdx,
        entryIdx: idx,
        entryId: id,
        text: piece.text,
        len: piece.tokens.length,
        tf,
      })
      entryRow.chunkIndexes.push(chunkIdx)
      for (const token of tf.keys()) {
        let list = this.postings.get(token)
        if (!list) {
          list = []
          this.postings.set(token, list)
        }
        list.push(chunkIdx)
        entryTokenSet.add(token)
      }
      entryRow.len += piece.tokens.length
      for (const [token, count] of tf) entryRow.tf.set(token, (entryRow.tf.get(token) ?? 0) + count)
      this.totalTokens += piece.tokens.length
    }
    for (const token of entryTokenSet) this.docFreq.set(token, (this.docFreq.get(token) ?? 0) + 1)
    this.entries.push(entryRow)
    this.byId.set(id, idx)
    return true
  }

  /** 全量重建。归档只有几 MB 时是几十毫秒的量级。 */
  async rebuild(store) {
    this.clear()
    let lines = []
    try {
      lines = await store.readArchiveLines()
    } catch {
      lines = []
    }
    for (const entry of lines) this.addEntry(entry)
    this.builtOnce = true
    this.builtAt = Date.now()
    this.lastCheckAt = this.builtAt
    try {
      this.lastFileBytes = (await stat(store.archivePath)).size
    } catch {
      this.lastFileBytes = -1
    }
    return this.entries.length
  }

  /**
   * 惰性保鲜：首次调用做全量构建；之后按间隔检查归档文件大小，
   * 变了才重建。运行期新增的轮次由 addEntry 增量加入，不需要走这里。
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

  /**
   * 按线索打分。BM25 + IDF；不读时间字段，因此不惩罚年代。
   * 返回 items（达到阈值的前 limit 条）与 candidates（候选卡，含弱命中）。
   */
  search(cue, limit = 3, options = {}) {
    const started = Date.now()
    const result = {
      enabled: this.config.enabled,
      items: [],
      candidates: [],
      bestScore: 0,
      bestCoverage: 0,
      hasLatinCue: false,
      accepted: false,
      rareHit: false,
      scored: this.entries.length,
      degraded: this.degraded,
      ms: 0,
    }
    if (!this.config.enabled) {
      result.degraded = 'disabled'
      return result
    }
    const cueTokens = [...new Set(tokenList(cue))]
    const total = this.entries.length
    // 拉丁/数字 token（项目名、工具名、api、年份）判别力远高于中文二元组：
    // 后者会跨词边界产生「站那」「个刷」这种稀有但无意义的碎片。
    result.hasLatinCue = cueTokens.some((token) => /[a-z0-9]/.test(token))
    if (total === 0 || cueTokens.length === 0) {
      result.ms = Date.now() - started
      return result
    }

    const avgdl = this.chunks.length > 0 ? this.totalTokens / this.chunks.length : 1
    const entryRaw = new Map()
    const chunkAccum = new Map()
    const entryCovers = new Map()
    let maxIdfSum = 0
    let rareHit = false

    for (const token of cueTokens) {
      const list = this.postings.get(token)
      if (!list || list.length === 0) continue
      const df = this.docFreq.get(token) ?? 0
      if (df === 0) continue
      const dfRatio = df / total
      if (dfRatio > this.config.maxDfRatio) continue
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5))
      maxIdfSum += idf
      if (dfRatio <= this.config.rareDfRatio) rareHit = true
      const bestForToken = new Map()
      const seenEntries = new Set()
      for (const chunkIdx of list) {
        const chunk = this.chunks[chunkIdx]
        const tf = chunk.tf.get(token) ?? 0
        if (tf === 0) continue
        const norm = 1 - this.config.b + (this.config.b * chunk.len) / avgdl
        const partial = idf * ((tf * (this.config.k1 + 1)) / (tf + this.config.k1 * norm))
        chunkAccum.set(chunkIdx, (chunkAccum.get(chunkIdx) ?? 0) + partial)
        const prev = bestForToken.get(chunk.entryIdx)
        if (!prev || partial > prev.partial) bestForToken.set(chunk.entryIdx, { partial, chunkIdx })
        if (!seenEntries.has(chunk.entryIdx)) {
          seenEntries.add(chunk.entryIdx)
          entryCovers.set(chunk.entryIdx, (entryCovers.get(chunk.entryIdx) ?? 0) + idf)
        }
      }
      // 每个线索 token 只取该条目最优块的部分分（避免长消息因块多被重复加权），再跨 token 求和；
      // 单块条目与旧版逐 token 累加公式完全一致。
      for (const [entryIdx, best] of bestForToken) {
        entryRaw.set(entryIdx, (entryRaw.get(entryIdx) ?? 0) + best.partial)
      }
    }

    const ranked = []
    for (const [idx, raw] of entryRaw) {
      const entry = this.entries[idx]
      let score = maxIdfSum > 0 ? raw / maxIdfSum : 0
      const coverage = maxIdfSum > 0 ? (entryCovers.get(idx) ?? 0) / maxIdfSum : 0
      if (entry.speaker === 'user') score *= this.config.userWeight
      // 代表块：该条目所有块中累计 partial 最高的一块（用于把摘录定位到命中附近）。
      let bestChunkIdx = entry.chunkIndexes[0]
      let bestAccum = -1
      for (const chunkIdx of entry.chunkIndexes) {
        const accum = chunkAccum.get(chunkIdx) ?? -1
        if (accum > bestAccum) {
          bestAccum = accum
          bestChunkIdx = chunkIdx
        }
      }
      ranked.push({ entry, chunk: this.chunks[bestChunkIdx], score: Math.min(1, score), coverage: Math.min(1, coverage) })
    }
    // 冷召回：只用分数排序，同分按 id 升序（稳定、可复现）。
    ranked.sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : 1))
    // P1-2：同一条 session+turn 的多条消息命中合并为一个交互轮（按轮聚合），
    // 避免用户一句 + 助手一串中间说明/长回答同时挤进结果；保留排在最前的代表行。
    const collapseByRound = (rows) => {
      const seen = new Map()
      for (const row of rows) {
        const key = row.entry.roundId || row.entry.id
        const existing = seen.get(key)
        if (!existing) {
          seen.set(key, row)
          continue
        }
        const maxCosine = Math.max(existing.cosine ?? -Infinity, row.cosine ?? -Infinity)
        if (Number.isFinite(maxCosine) && (existing.cosine === undefined || maxCosine > existing.cosine)) {
          seen.set(key, { ...existing, cosine: maxCosine })
        }
      }
      return [...seen.values()]
    }
    const roundRanked = collapseByRound(ranked)

    const build = (row, width) => {
      const out = {
        id: row.entry.id,
        session_id: row.entry.session_id,
        seq: row.entry.seq,
        at: row.entry.at,
        speaker: row.entry.speaker,
        score: Number(row.score.toFixed(4)),
        coverage: Number(row.coverage.toFixed(4)),
        excerpt: excerptOf(row.chunk ? row.chunk.text : row.entry.text, cueTokens, width),
      }
      if (row.entry.roundId && row.entry.roundId !== row.entry.id) {
        out.round_id = row.entry.roundId
        out.turn = row.entry.turn
      }
      if (row.cosine !== undefined) {
        out.cosine = Number(row.cosine.toFixed(4))
        out.rrf = Number((row.rrf ?? 0).toFixed(6))
      }
      if (row.recencyFactor !== undefined) {
        out.rawScore = Number(row.rawScore.toFixed(4))
        out.recencyFactor = Number(row.recencyFactor.toFixed(4))
      }
      return out
    }

    result.bestScore = roundRanked.length > 0 ? Number(roundRanked[0].score.toFixed(4)) : 0
    result.bestCoverage = roundRanked.length > 0 ? Number(roundRanked[0].coverage.toFixed(4)) : 0
    result.rareHit = rareHit

    // ---- 向量通道（可选）：与 BM25 做 RRF 融合 ----
    const vecCfg = this.config.vector || {}
    let finalRanked = roundRanked
    let vectorMax = 0
    let vectorTop = null
    let vectorUsed = false
    if (options && options.queryVector && this.vectors && this.vectors.size > 0) {
      const fused = this._fuse(roundRanked, options.queryVector)
      if (fused) {
        finalRanked = fused.rows
        vectorMax = fused.vectorMax
        vectorTop = fused.vectorTop
        vectorUsed = true
        result.vector = {
          scored: fused.scored,
          maxCosine: Number(vectorMax.toFixed(4)),
          topId: vectorTop,
          rrfK: vecCfg.rrfK ?? 60,
        }
      }
    }

    // ---- 当前状态时间重排（P1-1）：只对「现在/目前…」类线索生效 ----
    // 旧事召回依然不惩罚年代；问当前状态时，同一主题的新陈述应压过旧陈述。
    let currentStateRerank = null
    if (isCurrentStateCue(cue) && finalRanked.length > 1) {
      const refMs = options && options.now !== undefined && Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
      const halfLifeDays = Math.max(1, Number(this.config.currentStateHalfLifeDays) || 180)
      const rawFloor = Number(this.config.currentStateRecencyFloor)
      const floor = Number.isFinite(rawFloor) ? Math.min(0.95, Math.max(0, rawFloor)) : 0.3
      // 向量融合时 RRF 才是排序依据（BM25 score 可能为 0）；此时只用 RRF 乘时间因子排序，
      // 保留原 BM25 score / 门控语义不变，避免把向量通道的排序改坏。
      const vectorOrder = vectorUsed && finalRanked.some((row) => typeof row.rrf === 'number')
      const adjusted = finalRanked.map((row) => {
        const entryMs = Date.parse(row.entry.at ?? '')
        if (!Number.isFinite(entryMs)) return row
        const ageDays = Math.max(0, (refMs - entryMs) / DAY_MS)
        const recency = 0.5 ** (ageDays / halfLifeDays)
        const factor = floor + (1 - floor) * recency
        if (vectorOrder) {
          const base = typeof row.rrf === 'number' ? row.rrf : row.score
          return { ...row, rawScore: base, recencyFactor: factor, rerankScore: base * factor }
        }
        const adjustedScore = Math.min(1, row.score * factor)
        return { ...row, rawScore: row.score, recencyFactor: factor, score: adjustedScore }
      })
      const rankScore = (row) => (vectorOrder ? row.rerankScore ?? 0 : row.score)
      adjusted.sort((a, b) => rankScore(b) - rankScore(a) || (a.entry.id < b.entry.id ? -1 : 1))
      finalRanked = adjusted
      currentStateRerank = {
        applied: true,
        mode: vectorOrder ? 'vector_rrf' : 'bm25',
        refAt: new Date(refMs).toISOString(),
        halfLifeDays,
        floor,
      }
      if (!vectorOrder && finalRanked.length > 0) {
        result.bestScore = Number(finalRanked[0].score.toFixed(4))
        result.bestCoverage = Number(finalRanked[0].coverage.toFixed(4))
      }
    }
    if (currentStateRerank) result.currentStateRerank = currentStateRerank

    // 门控：原来的 BM25 判别式放行，或向量最高余弦过线。
    const bm25Accepted =
      rareHit && result.hasLatinCue && result.bestScore >= this.config.minScore && result.bestCoverage >= this.config.minCoverage
    const minCosine = Number.isFinite(Number(vecCfg.minCosine)) ? Number(vecCfg.minCosine) : 0.56
    const vectorAccepted = vectorUsed && vectorMax >= minCosine
    result.accepted = bm25Accepted || vectorAccepted
    result.acceptedBy = bm25Accepted ? 'bm25' : vectorAccepted ? 'vector' : null
    if (vectorUsed) result.vectorMax = Number(vectorMax.toFixed(4))

    result.candidates = finalRanked.slice(0, this.config.maxCandidates).map((row) => build(row, Math.floor(this.config.excerptChars / 2)))
    let selected = []
    if (result.accepted) {
      // 逐条过线：不能用「全库有一条向量过线」就放行 RRF 前 N 条。
      // 向量放行时，只有自身 cosine ≥ minCosine 的条目才进入 items；
      // 否则会出现 vectorMax=0.56 但返回的多条记录 cosine 只有 0.47 的误召回。
      selected = vectorAccepted
        ? finalRanked
            .filter((row) => typeof row.cosine === 'number' && row.cosine >= minCosine)
            .slice(0, Math.max(0, limit))
        : finalRanked.filter((row) => row.score >= this.config.minScore).slice(0, Math.max(0, limit))
    }
    result.items = selected.map((row) => build(row, this.config.excerptChars))
    result.ms = Date.now() - started
    return result
  }

  /**
   * RRF 融合：BM25 名次 + 向量名次。只对两条列表各自的前 N 名计分。
   */
  _fuse(bm25Ranked, queryVector) {
    const q = queryVector instanceof Float32Array ? queryVector : Float32Array.from(queryVector)
    let qn = 0
    for (let i = 0; i < q.length; i += 1) qn += q[i] * q[i]
    qn = Math.sqrt(qn) || 1

    const cos = []
    for (const entry of this.entries) {
      const v = this.vectors.get(entry.id)
      if (!v || v.length !== q.length) continue
      let dot = 0
      for (let i = 0; i < q.length; i += 1) dot += q[i] * v[i]
      cos.push({ entry, chunk: this.chunks[entry.chunkIndexes[0]], cosine: dot / qn })
    }
    if (cos.length === 0) return null
    cos.sort((a, b) => b.cosine - a.cosine || (a.entry.id < b.entry.id ? -1 : 1))
    // 按轮聚合：同一交互轮只保留余弦最高的代表条目参与 RRF。
    const keyOf = (entry) => entry.roundId || entry.id
    const vecByRound = new Map()
    for (const row of cos) {
      const key = keyOf(row.entry)
      const existing = vecByRound.get(key)
      if (!existing || row.cosine > existing.cosine) vecByRound.set(key, row)
    }
    const vecRanked = [...vecByRound.values()].sort((a, b) => b.cosine - a.cosine || (a.entry.id < b.entry.id ? -1 : 1))

    const rrfK = Number((this.config.vector && this.config.vector.rrfK) || 60)
    const poolSize = Number((this.config.vector && this.config.vector.rrfPoolSize) || 50)
    const bmById = new Map()
    for (let i = 0; i < bm25Ranked.length; i += 1) bmById.set(keyOf(bm25Ranked[i].entry), { row: bm25Ranked[i], rank: i + 1 })
    const vecById = new Map()
    for (let i = 0; i < vecRanked.length; i += 1) vecById.set(keyOf(vecRanked[i].entry), { row: vecRanked[i], rank: i + 1 })

    const ids = new Set()
    for (let i = 0; i < Math.min(poolSize, bm25Ranked.length); i += 1) ids.add(keyOf(bm25Ranked[i].entry))
    for (let i = 0; i < Math.min(poolSize, vecRanked.length); i += 1) ids.add(keyOf(vecRanked[i].entry))

    const rows = []
    for (const id of ids) {
      const b = bmById.get(id)
      const v = vecById.get(id)
      const entry = (b && b.row.entry) || (v && v.row.entry)
      if (!entry) continue
      const rrf = (b ? 1 / (rrfK + b.rank) : 0) + (v ? 1 / (rrfK + v.rank) : 0)
      rows.push({
        entry,
        chunk: (b && b.row.chunk) || (v && v.row.chunk),
        score: b ? b.row.score : 0,
        coverage: b ? b.row.coverage : 0,
        cosine: v ? v.row.cosine : 0,
        rrf,
        bm25Rank: b ? b.rank : null,
        vectorRank: v ? v.rank : null,
      })
    }
    rows.sort((a, b) => b.rrf - a.rrf || b.score - a.score || (a.entry.id < b.entry.id ? -1 : 1))
    const top = vecRanked[0]
    return { rows, vectorMax: top ? top.cosine : 0, vectorTop: top ? top.entry.id : null, scored: cos.length }
  }

  stats() {
    let postings = 0
    for (const list of this.postings.values()) postings += list.length
    return {
      enabled: this.config.enabled,
      entries: this.entries.length,
      chunks: this.chunks.length,
      rounds: new Set(this.entries.map((entry) => entry.roundId || entry.id)).size,
      distinctTokens: this.postings.size,
      postings,
      avgTokensPerEntry: this.entries.length > 0 ? Number((this.totalTokens / this.entries.length).toFixed(1)) : 0,
      avgTokensPerChunk: this.chunks.length > 0 ? Number((this.totalTokens / this.chunks.length).toFixed(1)) : 0,
      builtAt: this.builtAt > 0 ? new Date(this.builtAt).toISOString() : null,
      degraded: this.degraded,
      minScore: this.config.minScore,
      minCoverage: this.config.minCoverage,
      maxEntries: this.config.maxEntries,
      maxChunksPerEntry: Number(this.config.maxChunksPerEntry) || 40,
    }
  }
}

/**
 * 归档内容被维护性改写（purge / reclassify）后，立刻重建词法索引并同步向量缓存。
 * 这样不需要等到下一次 memory_recall 才清掉已删条目的向量；调用方可自行 catch，
 * 让清理本身不因向量服务暂时不可用而失败。
 */
export async function refreshArchiveCaches({ store, archiveIndex, vectorIndex } = {}) {
  if (!archiveIndex || typeof archiveIndex.clear !== 'function' || typeof archiveIndex.ensureFresh !== 'function') return
  archiveIndex.clear()
  await archiveIndex.ensureFresh(store)
  if (vectorIndex && typeof vectorIndex.sync === 'function') {
    await vectorIndex.sync(archiveIndex.entries)
  }
}
