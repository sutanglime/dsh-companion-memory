/**
 * 归档修复回归（合成数据）：
 * 1) 向量门控逐条过线，不再用全库最高 cosine 放行低于阈值的 RRF 前 N 条；
 * 2) VectorIndex.sync 删除孤儿向量后立即落盘（含全删为空）；
 * 3) refreshArchiveCaches：purge/维护后重建索引并立刻清掉已删条目的向量；
 * 4) archive-maintenance.reclassifySystemContextInArchive：默认 dry-run、apply 先备份、
 *    只改 system_context、不覆盖已有备份、幂等、坏行原样保留。
 *
 * 运行：node tests/archive-fixes.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { ArchiveIndex, refreshArchiveCaches } from '../lib/archive-index.js'
import { reclassifySystemContextInArchive } from '../lib/archive-maintenance.js'
import { isWrappedSystemContext, looksLikeInjectedContext } from '../lib/archive.js'
import { MemoryStore } from '../lib/store.js'
import { VectorIndex } from '../lib/vector-index.js'

const NOW = Date.parse('2026-12-27T12:00:00.000Z')
let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, message: error && error.message ? error.message : String(error) })
    console.log(`  FAIL ${name}`)
    console.log(`       ${error && error.message ? error.message : String(error)}`)
  }
}

function turnEntry(seq, sessionId, text, overrides = {}) {
  return {
    kind: 'turn',
    session_id: sessionId,
    seq,
    at: new Date(NOW + seq * 1000).toISOString(),
    speaker: 'user',
    text,
    system_context: false,
    ...overrides,
  }
}

async function withTemp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-archive-fixes-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

// ---------------------------------------------------------------------------
console.log('归档向量门控逐条过线')

function makeVectorIndexFixture() {
  const index = new ArchiveIndex({
    enabled: true,
    maxEntries: 50000,
    maxEntryTokens: 600,
    maxDfRatio: 0.35,
    rareDfRatio: 0.05,
    minScore: 0.32,
    minCoverage: 0.35,
    maxCandidates: 12,
    vector: { enabled: true, minCosine: 0.56, rrfK: 60, rrfPoolSize: 50 },
  })
  // 30 条填充让 alpha/beta 的 df 比例为 2/33 ≈ 0.061（> rareDfRatio 0.05），
  // 因此 BM25 门控（需要 rareHit+hasLatinCue）不会放行，只剩向量门控。
  for (let i = 1; i <= 30; i += 1) index.addEntry(turnEntry(i, 's', `filler${i} zulu${i}`))
  const e1 = turnEntry(101, 's', 'alpha beta gamma')
  const e2 = turnEntry(102, 's', 'alpha beta delta')
  const e3 = turnEntry(103, 's', 'omega epsilon')
  index.addEntry(e1)
  index.addEntry(e2)
  index.addEntry(e3)
  return index
}

await test('向量放行时只返回自身 cosine ≥ minCosine 的条目，不返回低分 RRF 前排', () => {
  const index = makeVectorIndexFixture()
  index.setVectors(new Map([['s#103', new Float32Array([1, 0])]]))
  const result = index.search('alpha beta', 2, { queryVector: new Float32Array([1, 0]) })
  assert.equal(result.accepted, true)
  assert.equal(result.acceptedBy, 'vector')
  assert.equal(result.vectorMax, 1)
  assert.deepEqual(result.items.map((item) => item.id), ['s#103'])
  assert.equal(result.items.every((item) => item.cosine >= 0.56), true)
  assert.equal(result.candidates.some((item) => item.id === 's#101'), true, '低 cosine 的 BM25 前排仍可留在 candidates')
})

await test('多条 cosine 过线的条目按 RRF 保留，低于阈值的条目被逐条剔除', () => {
  const index = makeVectorIndexFixture()
  index.setVectors(
    new Map([
      ['s#101', new Float32Array([0.8, 0.6])],
      ['s#102', new Float32Array([0.1, 0.995])],
      ['s#103', new Float32Array([1, 0])],
    ]),
  )
  const result = index.search('alpha beta', 3, { queryVector: new Float32Array([1, 0]) })
  assert.equal(result.accepted, true)
  assert.equal(result.acceptedBy, 'vector')
  assert.deepEqual(new Set(result.items.map((item) => item.id)), new Set(['s#101', 's#103']))
  assert.equal(result.items.some((item) => item.id === 's#102'), false)
  assert.equal(result.items.every((item) => item.cosine >= 0.56), true)
})

await test('只有低于阈值的向量命中且 BM25 不放行时，不接受', () => {
  const index = makeVectorIndexFixture()
  index.setVectors(new Map([['s#103', new Float32Array([0.4, 0.9165])]]))
  const result = index.search('alpha beta', 3, { queryVector: new Float32Array([1, 0]) })
  assert.equal(result.accepted, false)
  assert.equal(result.acceptedBy, null)
  assert.equal(result.items.length, 0)
})

// ---------------------------------------------------------------------------
console.log('向量缓存删除即时落盘')

await test('VectorIndex.sync 只删除无新增时也会写回缓存；全删为空也会清空缓存', async () => {
  await withTemp(async (dir) => {
    const make = () => new VectorIndex({ model: 'test-model' }, { dataDir: dir })
    const vi = make()
    vi.vectors.set('a', new Float32Array([1, 0]))
    vi.vectors.set('b', new Float32Array([0, 1]))
    vi.dim = 2
    await vi.save()

    const pruned = await vi.sync([{ id: 'a', text: 'x' }])
    assert.equal(pruned.total, 1)
    const reload1 = make()
    await reload1.load()
    assert.deepEqual([...reload1.vectors.keys()], ['a'])

    const emptied = await vi.sync([])
    assert.equal(emptied.total, 0)
    const reload2 = make()
    await reload2.load()
    assert.equal(reload2.vectors.size, 0)
    const cache = await readFile(path.join(dir, 'vectors-test-model.bin'))
    assert.equal(cache.includes(Buffer.from('"a"')), false, '已删 id 不应再出现在缓存文件')
  })
})

await test('refreshArchiveCaches：归档清理后索引与向量缓存立即对齐（无孤儿、无已删条目）', async () => {
  await withTemp(async (dir) => {
    const store = new MemoryStore(dir)
    await store.load()
    await store.archiveTurn(turnEntry(1, 's1', '甲市旧事'))
    await store.archiveTurn(turnEntry(2, 's1', '甲市另一段'))
    await store.archiveTurn(turnEntry(1, 's2', '乙市新事'))
    const index = new ArchiveIndex({ enabled: true })
    await index.rebuild(store)
    const vectorIndex = new VectorIndex({ model: 'test-model' }, { dataDir: dir })
    vectorIndex.vectors.set('s1#1', new Float32Array([1, 0]))
    vectorIndex.vectors.set('s1#2', new Float32Array([1, 0]))
    vectorIndex.vectors.set('s2#1', new Float32Array([0, 1]))
    vectorIndex.vectors.set('orphan#9', new Float32Array([1, 0]))
    vectorIndex.dim = 2
    await vectorIndex.save()

    const removed = await store.purgeArchiveWhere((entry) => entry.session_id === 's1')
    assert.equal(removed, 2)
    await refreshArchiveCaches({ store, archiveIndex: index, vectorIndex })
    assert.deepEqual(index.entries.map((entry) => entry.id), ['s2#1'])
    const reload = new VectorIndex({ model: 'test-model' }, { dataDir: dir })
    await reload.load()
    assert.deepEqual([...reload.vectors.keys()], ['s2#1'])
  })
})

// ---------------------------------------------------------------------------
console.log('旧归档 system_context 重标')

function reclassifyFixtureLines() {
  return [
    JSON.stringify(turnEntry(1, 's1', '今天有点累')),
    JSON.stringify(turnEntry(2, 's1', '<system-reminder>\nTime sampled while preparing', { system_context: false })),
    JSON.stringify(turnEntry(3, 's1', '<goal_round> Objective: 合成目标')),
    JSON.stringify(turnEntry(4, 's1', '<system-reminder>\nAlready fixed', { system_context: true })),
    JSON.stringify(turnEntry(5, 's1', '<system-reminder>\nAssistant copy', { speaker: 'assistant' })),
    JSON.stringify({ kind: 'memory_card', memory_id: 'm1', text: '<system-reminder> card copy' }),
  ]
}

await test('isWrappedSystemContext / looksLikeInjectedContext 只认开头包装和旧文案', () => {
  assert.equal(isWrappedSystemContext('<system-reminder>\nX'), true)
  assert.equal(isWrappedSystemContext('  <goal_round> 目标'), true)
  assert.equal(isWrappedSystemContext('今天好累\n<system-reminder> 引用'), false)
  assert.equal(looksLikeInjectedContext('今天好累\n<system-reminder> 引用'), false)
  assert.equal(looksLikeInjectedContext('<system-reminder>\nThe following context'), true)
  assert.equal(looksLikeInjectedContext('Time sampled while preparing turn'), true)
})

await test('reclassify：默认 dry-run 不改文件；apply 先备份、只改目标布尔、坏行原样保留、不覆盖旧备份', async () => {
  await withTemp(async (dir) => {
    const archivePath = path.join(dir, 'archive.jsonl')
    const originalLines = reclassifyFixtureLines()
    const malformed = '{not json'
    const originalText = [...originalLines, malformed, ''].join('\n')
    const originalBuffer = Buffer.from(originalText, 'utf8')
    await writeFile(archivePath, originalBuffer)

    // 预置一份旧备份，验证不会被覆盖。
    const existingBackup = path.join(dir, 'archive.pre-system-context-fix.bak.jsonl')
    await writeFile(existingBackup, 'OLD-BACKUP')

    const dry = await reclassifySystemContextInArchive(archivePath, { apply: false })
    assert.equal(dry.ok, true)
    assert.equal(dry.applied, false)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.candidateCount, 2)
    assert.equal(dry.changed, 0)
    assert.equal(dry.backup, null)
    assert.deepEqual(await readFile(archivePath), originalBuffer)

    const applied = await reclassifySystemContextInArchive(archivePath, { apply: true })
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, true)
    assert.equal(applied.dryRun, false)
    assert.equal(applied.candidateCount, 2)
    assert.equal(applied.changed, 2)
    assert.ok(applied.backup && applied.backup !== existingBackup, '已有旧备份时必须另起不冲突的新备份')
    assert.deepEqual(await readFile(applied.backup), originalBuffer)
    assert.equal(await readFile(existingBackup, 'utf8'), 'OLD-BACKUP')

    const afterText = await readFile(archivePath, 'utf8')
    const afterLines = afterText.split('\n')
    assert.equal(afterLines.length, originalLines.length + 2)
    assert.equal(afterLines[0], originalLines[0])
    assert.equal(JSON.parse(afterLines[1]).system_context, true)
    assert.equal(JSON.parse(afterLines[2]).system_context, true)
    assert.equal(JSON.parse(afterLines[3]).system_context, true)
    assert.equal(JSON.parse(afterLines[4]).speaker, 'assistant')
    assert.equal(afterLines[5], originalLines[5])
    assert.equal(afterLines[6], malformed, '坏行原样保留')
    assert.equal(JSON.parse(afterLines[1]).text, '<system-reminder>\nTime sampled while preparing')

    const again = await reclassifySystemContextInArchive(archivePath, { apply: true })
    assert.equal(again.candidateCount, 0)
    assert.equal(again.changed, 0)
    assert.equal(again.backup, null)
  })
})

console.log('')
console.log(`archive-fixes 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
  process.exitCode = 1
}
