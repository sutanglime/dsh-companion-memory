/**
 * P1-2 归档按轮聚合 + 长消息分段测试（合成数据，不读真实归档、不访问网络）。
 * 运行：node tests/archive-rounds.test.mjs
 */
import assert from 'node:assert/strict'

import { ArchiveIndex } from '../lib/archive-index.js'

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

function msg(overrides) {
  return {
    kind: 'turn',
    session_id: 's1',
    seq: 1,
    at: '2026-10-01T00:00:00.000Z',
    speaker: 'user',
    text: '',
    system_context: false,
    ...overrides,
  }
}

await test('长消息超过 maxEntryTokens 时尾部仍可检索，摘录落在命中块附近', async () => {
  const index = new ArchiveIndex({ maxEntryTokens: 40, maxChunksPerEntry: 20, rareDfRatio: 0.2 })
  for (let i = 0; i < 12; i += 1) {
    index.addEntry(msg({ session_id: `f${i}`, seq: 1, text: `无关的天气记录第 ${i} 条` }))
  }
  const longText = `开头先聊天气和饭菜。\n${'这些是无关的日常内容，没有目标词。\n'.repeat(10)}结尾提到稀有项目 zxqspecial 的实验方案。`
  index.addEntry(msg({ session_id: 'long', seq: 1, speaker: 'assistant', text: longText }))
  assert.ok(index.stats().chunks > 2, '长消息应被切块')
  const result = index.search('zxqspecial', 3)
  assert.equal(result.accepted, true)
  assert.equal(result.items.length, 1)
  assert.ok(result.items[0].excerpt.includes('zxqspecial'), '摘录应围绕命中块而不是消息开头')
  assert.equal(index.entries.length, 13, 'entries 仍是消息级条目数')
})

await test('同一 session+turn 的多条消息命中合并为一轮；无 turn 的消息保持单条 id', async () => {
  const index = new ArchiveIndex({ rareDfRatio: 0.3, minScore: 0.05, minCoverage: 0.1 })
  const roundEntries = [
    msg({ session_id: 'sA', seq: 1, turn: 1, speaker: 'user', text: '想去南京 nanjing 看樱花' }),
    msg({ session_id: 'sA', seq: 2, turn: 1, speaker: 'assistant', text: '南京 nanjing 的樱花季在三月' }),
    msg({ session_id: 'sA', seq: 3, turn: 2, speaker: 'user', text: '南京 nanjing 的鸭子好吃吗' }),
    msg({ session_id: 'sA', seq: 4, turn: 2, speaker: 'assistant', text: '南京 nanjing 盐水鸭很有名' }),
  ]
  for (const e of roundEntries) index.addEntry(e)
  for (let i = 0; i < 10; i += 1) {
    index.addEntry(msg({ session_id: `x${i}`, seq: 1, text: `无关的天气记录第 ${i} 条` }))
  }
  index.addEntry(msg({ session_id: 'solo', seq: 1, text: '独立的天气记录 zzweather 条目' }))
  const result = index.search('南京 nanjing', 5)
  assert.equal(result.accepted, true)
  assert.equal(result.items.length, 2, '两个 turn 应合并为 2 条结果，而不是 4 条消息')
  assert.deepEqual(new Set(result.items.map((item) => item.round_id)), new Set(['sA#t1', 'sA#t2']))
  assert.ok(result.items.every((item) => typeof item.id === 'string' && item.id.startsWith('sA#')))
  assert.equal(index.entries.length, 15, '底层 entries 仍是逐消息条目')
  assert.ok(index.byId.has('sA#1') && index.byId.has('sA#2'))
  assert.ok(index.byId.has('solo#1'), '无 turn 的消息 byId 仍是 session#seq')

  const noTurn = index.search('zzweather', 3)
  assert.equal(noTurn.accepted, true)
  assert.equal(noTurn.items.length, 1)
  assert.equal(noTurn.items[0].id, 'solo#1')
  assert.equal(Object.hasOwn(noTurn.items[0], 'round_id'), false, '无 turn 的消息不应伪装成按轮聚合')
})

await test('按轮聚合也发生在向量 RRF 通道；摘录取命中块', async () => {
  const index = new ArchiveIndex({ rareDfRatio: 0.3, maxEntryTokens: 30, minScore: 1.01 })
  index.addEntry(msg({ session_id: 'v1', seq: 1, turn: 1, speaker: 'user', text: '南京 nanjing 的行程安排' }))
  index.addEntry(msg({ session_id: 'v1', seq: 2, turn: 1, speaker: 'assistant', text: '南京 nanjing 建议玩三天' }))
  for (let i = 0; i < 10; i += 1) index.addEntry(msg({ session_id: `f${i}`, seq: 1, text: `无关内容 ${i}` }))
  index.setVectors(
    new Map([
      ['v1#1', new Float32Array([1, 0])],
      ['v1#2', new Float32Array([0.9, 0.1])],
    ]),
  )
  const result = index.search('nanjing', 3, { queryVector: new Float32Array([1, 0]) })
  assert.equal(result.acceptedBy, 'vector', 'BM25 门控被调高后由向量放行')
  assert.equal(result.items.length, 1, '向量通道同样按轮合并')
  assert.equal(result.items[0].round_id, 'v1#t1')
  assert.ok(result.vector && result.vector.scored === 2)
  assert.equal(result.vector.maxCosine, 1)
})

await test('maxChunksPerEntry 限制超长文本的块数；stats 暴露 chunks/rounds', async () => {
  const index = new ArchiveIndex({ maxEntryTokens: 20, maxChunksPerEntry: 3 })
  index.addEntry(msg({ session_id: 'cap', seq: 1, text: '这是一段很长很长的内容。'.repeat(80) }))
  const stats = index.stats()
  assert.equal(stats.chunks, 3, '超长文本最多 maxChunksPerEntry 块')
  assert.equal(stats.entries, 1)
  assert.equal(stats.rounds, 1)
  assert.ok(stats.avgTokensPerChunk > 0 && stats.avgTokensPerChunk <= 20)
  assert.equal(stats.maxChunksPerEntry, 3)
})

console.log('')
console.log(`archive-rounds 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
  process.exitCode = 1
}
