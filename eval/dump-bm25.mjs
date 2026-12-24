#!/usr/bin/env node
// 把 BM25 检索对全部评测 cue 的候选排序导出成 JSON，供向量评测做融合对比。
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ArchiveIndex } from '../lib/archive-index.js'
import { ARCHIVE_INDEX_DEFAULTS } from '../lib/engine.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const snapshot =
  process.argv[2] ||
  path.join(ROOT, '..', 'companion-memory', 'eval-snapshot-2026-12-24.jsonl')

const cases = JSON.parse(readFileSync(path.join(HERE, 'cases.json'), 'utf8'))
const index = new ArchiveIndex({ ...ARCHIVE_INDEX_DEFAULTS, maxCandidates: 50 })
for (const line of readFileSync(snapshot, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue
  try {
    index.addEntry(JSON.parse(line))
  } catch {}
}

const all = [...cases.positives, ...cases.negatives]
const out = { entries: index.size, bm25: {} }
for (const c of all) {
  const r = index.search(c.cue, 10)
  out.bm25[c.id] = {
    cue: c.cue,
    accepted: r.accepted,
    ranked: r.candidates.slice(0, 10).map((x) => ({ id: x.id, score: x.score })),
  }
}
const dest = path.join(HERE, 'bm25-rankings.json')
writeFileSync(dest, JSON.stringify(out, null, 2))
console.log('wrote', dest, 'entries', index.size)
