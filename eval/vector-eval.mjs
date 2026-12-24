#!/usr/bin/env node
/**
 * 用真实实现（ArchiveIndex + VectorIndex + Python sidecar）评测向量通道。
 *
 * 用法（在 dsh-companion-memory 目录下）：
 *   node eval/vector-eval.mjs
 * 环境变量：
 *   EMBED_PYTHON   python 可执行文件（默认取 vector.python）
 *   EMBED_SCRIPT   embed_worker.py 路径（默认取 vector.script）
 *   EMBED_CACHE    fastembed cache 目录
 *   EVAL_SNAPSHOT  冻结快照路径（默认 companion-memory/eval-snapshot-2026-12-24.jsonl）
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ArchiveIndex } from '../lib/archive-index.js'
import { resolveConfig } from '../lib/engine.js'
import { VectorIndex } from '../lib/vector-index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SNAPSHOT =
  process.env.EVAL_SNAPSHOT || path.join(ROOT, '..', 'companion-memory', 'eval-snapshot-2026-12-24.jsonl')

const baseVector = resolveConfig({}).archiveIndex.vector
const vector = {
  ...baseVector,
  enabled: true,
  model: 'BAAI/bge-small-zh-v1.5',
  python: process.env.EMBED_PYTHON || 'python',
  script: process.env.EMBED_SCRIPT || path.join(ROOT, 'scripts', 'embed_worker.py'),
  cacheDir: process.env.EMBED_CACHE || '',
  env: { HF_ENDPOINT: 'https://hf-mirror.com', HF_HUB_DISABLE_XET: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  ...(process.env.EMBED_QUERY_PREFIX !== undefined ? { queryPrefix: process.env.EMBED_QUERY_PREFIX } : {}),
  ...(process.env.VECTOR_MIN_COSINE ? { minCosine: Number(process.env.VECTOR_MIN_COSINE) } : {}),
}
const config = resolveConfig({ archiveIndex: { vector } })

function loadEntries() {
  const entries = []
  for (const line of readFileSync(SNAPSHOT, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {}
  }
  return entries
}

function evaluate(label, cases, index) {
  let acc = 0, hitItems = 0, hitCand = 0, top3 = 0
  const rows = []
  for (const c of cases) {
    // 这里需要异步 queryVector —— 由外部先把 query vectors 放进来
    const qv = qvec[c.id]
    const r = index.search(c.cue, 3, { queryVector: qv })
    const items = r.items.map((x) => x.id)
    const cands = r.candidates.map((x) => x.id)
    const rank = cands.findIndex((id) => c.expect.includes(id))
    const hit = items.some((id) => c.expect.includes(id))
    if (r.accepted) acc++
    if (hit) hitItems++
    if (rank >= 0) hitCand++
    if (rank >= 0 && rank < 3) top3++
    rows.push({ c, r, rank, hit })
  }
  console.log(`\n=== ${label} ===`)
  for (const { c, r, rank, hit } of rows) {
    console.log(
      `  ${c.id} ${hit ? 'HIT' : '---'} acc=${r.accepted ? (r.acceptedBy || 'y') : 'n'} ` +
      `vmax=${r.vectorMax ?? '-'} rank=${rank >= 0 ? rank + 1 : '-'} | ${c.cue}`,
    )
  }
  console.log(`  汇总: 正例 ${cases.length} | accepted ${acc}/${cases.length} | items命中 ${hitItems}/${cases.length} | candidates命中 ${hitCand}/${cases.length} | top3 ${top3}/${cases.length}`)
}

const qvec = {}
async function main() {
  const raw = loadEntries()
  const index = new ArchiveIndex(config.archiveIndex)
  for (const e of raw) index.addEntry(e)

  const vectorIndex = new VectorIndex(config.archiveIndex.vector, { dataDir: path.join(ROOT, 'eval', '.vector-cache') })
  const t0 = Date.now()
  const sync = await vectorIndex.sync(index.entries)
  console.log(`vector sync: ${JSON.stringify(sync)} in ${Date.now() - t0}ms`)

  index.setVectors(vectorIndex.vectors)
  const cases = JSON.parse(readFileSync(path.join(HERE, 'cases.json'), 'utf8'))
  const para = JSON.parse(readFileSync(path.join(HERE, 'paraphrase.json'), 'utf8'))
  const allPos = [...cases.positives, ...para.positives]
  for (const c of allPos) qvec[c.id] = await vectorIndex.queryVector(c.cue)

  evaluate('关键词题 · 实现链路（BM25 + 向量 RRF）', cases.positives, index)
  evaluate('改写题 · 实现链路（BM25 + 向量 RRF）', para.positives, index)

  // 反例
  let falseAcc = 0
  for (const c of cases.negatives) {
    const qv = await vectorIndex.queryVector(c.cue)
    const r = index.search(c.cue, 3, { queryVector: qv })
    if (r.accepted) falseAcc++
    console.log(`  ${c.id} ${r.accepted ? 'FALSE-ACCEPT' : 'ok'} vmax=${r.vectorMax ?? '-'} accBy=${r.acceptedBy ?? '-'} | ${c.cue}`)
  }
  console.log(`反例误收: ${falseAcc}/${cases.negatives.length}`)

  await vectorIndex.close()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
