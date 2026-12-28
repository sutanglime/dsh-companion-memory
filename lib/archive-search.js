/**
 * 归档检索共享算法（给 SQLite 后端用；与内存版 ArchiveIndex 的 search 保持同一口径）：
 *  - BM25（块级 tf/len、条目级 df/覆盖率；每个线索 token 取条目最优块 partial 再求和）
 *  - 当前状态线索的时间重排（仅「现在/目前…」类线索）
 *  - 向量余弦 + RRF 融合（按轮聚合）
 *  - 按轮聚合（同一 session+turn 合并为一条）与门控
 *
 * 数据源接口（source）：
 *  - entries: [{ idx, id, session_id, seq, at, speaker, roundId, turn }]
 *  - vectors: Map<entryId, Float32Array>
 *  - totalTokens: number
 *  - chunkCount(): number
 *  - docFreq(token): number
 *  - chunksForToken(token): [{ entryIdx, chunkIdx, tf, len, text }]
 *  - entryAt(idx): entry
 *  - firstChunkForEntry(entryIdx): { chunkIdx, text }
 */
import { tokenList } from './engine.js'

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

function collapseByRound(rows) {
  const seen = new Map()
  for (const row of rows) {
    const key = (row.entry.roundId || row.entry.id)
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

function fuseVectors(source, bm25Ranked, queryVector, config) {
  const q = queryVector instanceof Float32Array ? queryVector : Float32Array.from(queryVector)
  let qn = 0
  for (let i = 0; i < q.length; i += 1) qn += q[i] * q[i]
  qn = Math.sqrt(qn) || 1

  const cos = []
  for (const entry of source.entries) {
    const v = source.vectors.get(entry.id)
    if (!v || v.length !== q.length) continue
    let dot = 0
    for (let i = 0; i < q.length; i += 1) dot += q[i] * v[i]
    cos.push({ entry, cosine: dot / qn })
  }
  if (cos.length === 0) return null
  cos.sort((a, b) => b.cosine - a.cosine || (a.entry.id < b.entry.id ? -1 : 1))

  const keyOf = (entry) => entry.roundId || entry.id
  const vecByRound = new Map()
  for (const row of cos) {
    const key = keyOf(row.entry)
    const existing = vecByRound.get(key)
    if (!existing || row.cosine > existing.cosine) vecByRound.set(key, row)
  }
  const vecRanked = [...vecByRound.values()].sort((a, b) => b.cosine - a.cosine || (a.entry.id < b.entry.id ? -1 : 1))
  if (vecRanked.length === 0) return null

  const rrfK = Number((config.vector && config.vector.rrfK) || 60)
  const poolSize = Number((config.vector && config.vector.rrfPoolSize) || 50)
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
    let chunkIdx
    let chunkText
    if (b && b.row.chunkText !== undefined) {
      chunkIdx = b.row.chunkIdx
      chunkText = b.row.chunkText
    } else {
      const chunk = source.firstChunkForEntry(entry.idx)
      chunkIdx = chunk.chunkIdx
      chunkText = chunk.text
    }
    const rrf = (b ? 1 / (rrfK + b.rank) : 0) + (v ? 1 / (rrfK + v.rank) : 0)
    rows.push({
      entry,
      chunkIdx,
      chunkText,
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

export function searchArchive(source, config, cue, limit = 3, options = {}) {
  const started = Date.now()
  const result = {
    enabled: config.enabled,
    items: [],
    candidates: [],
    bestScore: 0,
    bestCoverage: 0,
    hasLatinCue: false,
    accepted: false,
    rareHit: false,
    scored: source.entries.length,
    degraded: source.degraded ?? null,
    ms: 0,
  }
  if (!config.enabled) {
    result.degraded = 'disabled'
    return result
  }
  const cueTokens = [...new Set(tokenList(cue))]
  const total = source.entries.length
  result.hasLatinCue = cueTokens.some((token) => /[a-z0-9]/.test(token))
  if (total === 0 || cueTokens.length === 0) {
    result.ms = Date.now() - started
    return result
  }

  const avgdl = source.chunkCount() > 0 ? source.totalTokens / source.chunkCount() : 1
  const entryRaw = new Map()
  const chunkAccum = new Map()
  const entryCovers = new Map()
  let maxIdfSum = 0
  let rareHit = false

  for (const token of cueTokens) {
    const df = source.docFreq(token)
    if (df === 0) continue
    const dfRatio = df / total
    if (dfRatio > config.maxDfRatio) continue
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5))
    maxIdfSum += idf
    if (dfRatio <= config.rareDfRatio) rareHit = true
    const bestForToken = new Map()
    const seenEntries = new Set()
    const chunks = source.chunksForToken(token)
    for (const chunk of chunks) {
      const tf = chunk.tf ?? 0
      if (tf <= 0) continue
      const norm = 1 - config.b + (config.b * chunk.len) / avgdl
      const partial = idf * ((tf * (config.k1 + 1)) / (tf + config.k1 * norm))
      const acc = chunkAccum.get(chunk.chunkIdx)
      if (acc) acc.accum += partial
      else {
        chunkAccum.set(chunk.chunkIdx, {
          entryIdx: chunk.entryIdx,
          chunkIdx: chunk.chunkIdx,
          text: chunk.text ?? '',
          accum: partial,
        })
      }
      const prev = bestForToken.get(chunk.entryIdx)
      if (!prev || partial > prev.partial) bestForToken.set(chunk.entryIdx, { partial, chunkIdx: chunk.chunkIdx })
      if (!seenEntries.has(chunk.entryIdx)) {
        seenEntries.add(chunk.entryIdx)
        entryCovers.set(chunk.entryIdx, (entryCovers.get(chunk.entryIdx) ?? 0) + idf)
      }
    }
    for (const [entryIdx, best] of bestForToken) {
      entryRaw.set(entryIdx, (entryRaw.get(entryIdx) ?? 0) + best.partial)
    }
  }

  const bestChunkByEntry = new Map()
  for (const acc of chunkAccum.values()) {
    const prev = bestChunkByEntry.get(acc.entryIdx)
    if (!prev || acc.accum > prev.accum) bestChunkByEntry.set(acc.entryIdx, acc)
  }
  const ranked = []
  for (const [idx, raw] of entryRaw) {
    const entry = source.entryAt(idx)
    const bestChunk = bestChunkByEntry.get(idx)
    let score = maxIdfSum > 0 ? raw / maxIdfSum : 0
    const coverage = maxIdfSum > 0 ? (entryCovers.get(idx) ?? 0) / maxIdfSum : 0
    if (entry.speaker === 'user') score *= config.userWeight
    ranked.push({
      entry,
      chunkIdx: bestChunk ? bestChunk.chunkIdx : 0,
      chunkText: bestChunk ? bestChunk.text : '',
      score: Math.min(1, score),
      coverage: Math.min(1, coverage),
    })
  }
  ranked.sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : 1))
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
      excerpt: excerptOf(row.chunkText ?? '', cueTokens, width),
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

  const vecCfg = config.vector || {}
  let finalRanked = roundRanked
  let vectorMax = 0
  let vectorTop = null
  let vectorUsed = false
  if (options && options.queryVector && source.vectors && source.vectors.size > 0) {
    const fused = fuseVectors(source, roundRanked, options.queryVector, config)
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

  let currentStateRerank = null
  if (isCurrentStateCue(cue) && finalRanked.length > 1) {
    const refMs = options && options.now !== undefined && Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
    const halfLifeDays = Math.max(1, Number(config.currentStateHalfLifeDays) || 180)
    const rawFloor = Number(config.currentStateRecencyFloor)
    const floor = Number.isFinite(rawFloor) ? Math.min(0.95, Math.max(0, rawFloor)) : 0.3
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
    const rankScore = (row) => (vectorOrder ? (row.rerankScore ?? 0) : row.score)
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

  const bm25Accepted = rareHit && result.hasLatinCue && result.bestScore >= config.minScore && result.bestCoverage >= config.minCoverage
  const minCosine = Number.isFinite(Number(vecCfg.minCosine)) ? Number(vecCfg.minCosine) : 0.56
  const vectorAccepted = vectorUsed && vectorMax >= minCosine
  result.accepted = bm25Accepted || vectorAccepted
  result.acceptedBy = bm25Accepted ? 'bm25' : vectorAccepted ? 'vector' : null
  if (vectorUsed) result.vectorMax = Number(vectorMax.toFixed(4))

  result.candidates = finalRanked.slice(0, config.maxCandidates).map((row) => build(row, Math.floor(config.excerptChars / 2)))
  let selected = []
  if (result.accepted) {
    selected = vectorAccepted
      ? finalRanked.filter((row) => typeof row.cosine === 'number' && row.cosine >= minCosine).slice(0, Math.max(0, limit))
      : finalRanked.filter((row) => row.score >= config.minScore).slice(0, Math.max(0, limit))
  }
  result.items = selected.map((row) => build(row, config.excerptChars))
  result.ms = Date.now() - started
  return result
}
