#!/usr/bin/env node
/**
 * 召回评测基线（P0）。
 *
 * 用法：
 *   node eval/recall-eval.mjs <archive.jsonl 路径>
 *
 * ⚠ 必须用冻结快照（例如 eval-snapshot-2026-12-24.jsonl），不要直接拿运行中的 archive.jsonl：
 *   会话本身会持续写入归档，评测输出会反向污染语料。
 *
 * 只读：不修改任何数据。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ArchiveIndex } from '../lib/archive-index.js'
import { ARCHIVE_INDEX_DEFAULTS, estimateTokens } from '../lib/engine.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
process.chdir(ROOT)

const archivePath =
  process.argv[2] ||
  process.env.COMPANION_EVAL_ARCHIVE ||
  path.join(ROOT, '..', 'companion-memory', 'eval-snapshot-2026-12-24.jsonl')

const cases = JSON.parse(readFileSync(path.join(HERE, 'cases.json'), 'utf8'))
const cfg = { ...ARCHIVE_INDEX_DEFAULTS }

function buildIndex(overrides = {}) {
  const index = new ArchiveIndex({ ...ARCHIVE_INDEX_DEFAULTS, ...overrides })
  const lines = readFileSync(archivePath, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      index.addEntry(JSON.parse(line))
    } catch {
      // 跳过坏行
    }
  }
  return index
}

// 各种「放行门控」候选：输入与当前 accepted 判定相同的信号
const gates = [
  ['G0 现行(rare+latin+score+cov)', (r) => r.rareHit && r.hasLatinCue && r.bestScore >= cfg.minScore && r.bestCoverage >= cfg.minCoverage],
  ['G1 rare+score+cov (去 latin)', (r) => r.rareHit && r.bestScore >= cfg.minScore && r.bestCoverage >= cfg.minCoverage],
  ['G2 score+cov (去 rare+latin)', (r) => r.bestScore >= cfg.minScore && r.bestCoverage >= cfg.minCoverage],
  ['G3 rare+score>=0.5+cov>=0.45', (r) => r.rareHit && r.bestScore >= 0.5 && r.bestCoverage >= 0.45],
  ['G4 score>=0.5+cov>=0.45', (r) => r.bestScore >= 0.5 && r.bestCoverage >= 0.45],
  ['G5 score>=0.45+cov>=0.4', (r) => r.bestScore >= 0.45 && r.bestCoverage >= 0.4],
  ['G6 rare+score>=0.45+cov>=0.4', (r) => r.rareHit && r.bestScore >= 0.45 && r.bestCoverage >= 0.4],
]

function hitInTop(index, res, expect, limit, minScore) {
  const ids = res.candidates
    .slice(0, limit)
    .filter((c) => c.score >= minScore)
    .map((c) => c.id)
  return ids.some((id) => expect.includes(id))
}

function main() {
  const t0 = Date.now()
  const index = buildIndex()
  const buildMs = Date.now() - t0

  console.log(`\n归档快照: ${archivePath}`)
  console.log(`索引条目: ${index.size}  build=${buildMs}ms  (minScore=${cfg.minScore}, minCoverage=${cfg.minCoverage})`)

  const positives = cases.positives.map((c) => {
    const res = index.search(c.cue, 3)
    const candIds = res.candidates.map((x) => x.id)
    const rank = candIds.findIndex((id) => c.expect.includes(id))
    return { c, res, rank }
  })
  const negatives = cases.negatives.map((c) => ({ c, res: index.search(c.cue, 3) }))

  console.log('\n=== 当前默认配置逐条 ===')
  for (const { c, res, rank } of positives) {
    const tokens = res.items.reduce((t, x) => t + estimateTokens(x.excerpt), 0)
    console.log(
      `  ${c.id} ${res.accepted ? 'ACC' : '---'} score=${res.bestScore} cov=${res.bestCoverage} ` +
      `rare=${res.rareHit ? 1 : 0} latin=${res.hasLatinCue ? 1 : 0} rank=${rank >= 0 ? rank + 1 : '-'} ` +
      `tokens=${tokens} | ${c.cue}`,
    )
  }
  for (const { c, res } of negatives) {
    console.log(`  ${c.id} ${res.accepted ? 'FALSE-ACCEPT' : 'ok'} score=${res.bestScore} cov=${res.bestCoverage} | ${c.cue}`)
  }

  const baseAcc = positives.filter((p) => p.res.accepted).length
  const baseHitItems = positives.filter((p) => p.res.accepted && hitInTop(index, p.res, p.c.expect, 3, cfg.minScore)).length
  const baseCand = positives.filter((p) => p.rank >= 0).length
  const baseTop3 = positives.filter((p) => p.rank >= 0 && p.rank < 3).length
  const baseNeg = negatives.filter((n) => n.res.accepted).length
  console.log(
    `\n[基线] 正例 ${positives.length} | accepted ${baseAcc} | items命中 ${baseHitItems} | candidates命中 ${baseCand} ` +
    `| top3 ${baseTop3} | 反例误收 ${baseNeg}/${negatives.length}`,
  )

  console.log('\n=== 门控方案对比（用同一份检索结果重算放行）===')
  for (const [name, fn] of gates) {
    let acc = 0, hit = 0, falseAcc = 0
    for (const p of positives) {
      const ok = fn(p.res)
      if (ok) acc++
      if (ok && hitInTop(index, p.res, p.c.expect, 3, cfg.minScore)) hit++
    }
    for (const n of negatives) if (fn(n.res)) falseAcc++
    console.log(`  ${name.padEnd(34)} 正例放行 ${String(acc).padStart(2)}/${positives.length}  items命中 ${String(hit).padStart(2)}/${positives.length}  反例误收 ${falseAcc}/${negatives.length}`)
  }
}

main()
