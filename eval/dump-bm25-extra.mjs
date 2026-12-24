#!/usr/bin/env node
// 导出任意 cue 集（如 paraphrase.json）的 BM25 排序： node eval/dump-bm25-extra.mjs <cases.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ArchiveIndex } from '../lib/archive-index.js'
import { ARCHIVE_INDEX_DEFAULTS } from '../lib/engine.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const casesPath = process.argv[2]
const outPath = process.argv[3]
const snapshot = process.env.COMPANION_EVAL_ARCHIVE || path.join(ROOT, '..', 'companion-memory', 'eval-snapshot-2026-12-24.jsonl')

const cases = JSON.parse(readFileSync(casesPath, 'utf8'))
const index = new ArchiveIndex({ ...ARCHIVE_INDEX_DEFAULTS, maxCandidates: 50 })
for (const line of readFileSync(snapshot, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue
  try { index.addEntry(JSON.parse(line)) } catch {}
}

const out = { entries: index.size, bm25: {} }
for (const c of cases.positives) {
  const r = index.search(c.cue, 10)
  out.bm25[c.id] = { cue: c.cue, accepted: r.accepted, ranked: r.candidates.slice(0, 10).map((x) => ({ id: x.id, score: x.score })) }
}
writeFileSync(outPath, JSON.stringify(out, null, 2))
console.log('wrote', outPath, 'entries', index.size)
