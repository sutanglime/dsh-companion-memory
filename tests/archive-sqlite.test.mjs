/**
 * P1-3 SQLite FTS5 归档索引后端测试（合成数据，不读真实归档、不访问网络）。
 * 运行：node tests/archive-sqlite.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ArchiveIndex } from '../lib/archive-index.js'
import { resolveConfig } from '../lib/engine.js'

let sqliteAvailable = true
let SqliteArchiveIndex = null
try {
  const mod = await import('../lib/archive-index-sqlite.js')
  SqliteArchiveIndex = mod.SqliteArchiveIndex
} catch (error) {
  sqliteAvailable = false
  console.log(`  skip 当前 Node 不支持 node:sqlite（${error && error.message ? error.message : String(error)}）`)
}

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  if (!sqliteAvailable) return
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

function syntheticEntries() {
  const out = []
  // 多轮对话 + 同轮多条消息
  out.push(msg({ session_id: 's1', seq: 1, speaker: 'user', text: '帮我看看记忆插件 dsh-companion-memory 的归档索引', turn: 1 }))
  out.push(msg({ session_id: 's1', seq: 2, speaker: 'assistant', text: '好的，我先检查 archive-index 的 BM25 检索实现。', turn: 1 }))
  out.push(msg({ session_id: 's1', seq: 3, speaker: 'assistant', text: '发现 rareDfRatio 控制稀有词门控。', turn: 1 }))
  out.push(msg({ session_id: 's1', seq: 4, speaker: 'user', text: '那向量通道呢？bge-small-zh-v1.5 的 RRF 融合如何？', turn: 2 }))
  out.push(msg({ session_id: 's1', seq: 5, speaker: 'assistant', text: '向量通道可选，默认关闭；开启后与 BM25 做 RRF 融合。', turn: 2 }))
  // 其他会话：常见词与种子条目
  for (let i = 0; i < 8; i += 1) {
    out.push(msg({ session_id: `f${i}`, seq: 1, speaker: i % 2 ? 'assistant' : 'user', text: `日常闲聊第 ${i} 条，聊天气和饭菜。` }))
  }
  // 长消息：尾部有稀有词
  const longText = `开头先聊天气和饭菜。\n${'这些是无关的日常内容，没有目标词。\n'.repeat(12)}结尾提到稀有项目 zxqspecial 的实验方案。`
  out.push(msg({ session_id: 'long', seq: 1, speaker: 'assistant', text: longText }))
  // 当前状态线索（带时间）
  out.push(msg({ session_id: 'old', seq: 1, at: '2025-01-01T00:00:00.000Z', speaker: 'user', text: '我现在住在青石镇。' }))
  out.push(msg({ session_id: 'new', seq: 1, at: '2026-10-01T00:00:00.000Z', speaker: 'user', text: '我现在住在白桦市。' }))
  for (let i = 0; i < 6; i += 1) {
    out.push(msg({ session_id: `bg${i}`, seq: 1, speaker: 'assistant', text: `无关的读书笔记第 ${i} 篇，提到一些普通词。` }))
  }
  return out
}

function fakeStore(archivePath, entries) {
  return {
    archivePath,
    async readArchiveLines() {
      return entries
    },
  }
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'companion-memory-sqlite-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function compareSearch(memory, sqlite, cue, options = {}) {
  const a = memory.search(cue, 3, options)
  const b = sqlite.search(cue, 3, options)
  const pick = (r) => ({
    enabled: r.enabled,
    items: r.items,
    candidates: r.candidates,
    bestScore: r.bestScore,
    bestCoverage: r.bestCoverage,
    hasLatinCue: r.hasLatinCue,
    accepted: r.accepted,
    acceptedBy: r.acceptedBy,
    rareHit: r.rareHit,
    scored: r.scored,
    degraded: r.degraded,
    vector: r.vector,
    vectorMax: r.vectorMax,
    currentStateRerank: r.currentStateRerank,
  })
  return { a: pick(a), b: pick(b) }
}

await test('合成夹具：SQLite 与内存版检索结果一致（items/candidates/分数/摘录/round_id/门控）', async () => {
  const config = { maxEntryTokens: 40, maxChunksPerEntry: 20, rareDfRatio: 0.2 }
  const entries = syntheticEntries()
  const memory = new ArchiveIndex(config)
  for (const entry of entries) memory.addEntry(entry)
  await withTempDir(async (dir) => {
    const sqlite = new SqliteArchiveIndex(config, { dataDir: dir })
    try {
      for (const entry of entries) sqlite.addEntry(entry)
      const fixedNow = Date.parse('2026-10-02T00:00:00.000Z')
      for (const cue of ['zxqspecial', 'dsh-companion-memory', 'RRF 融合', '青石镇', '白桦市', '天气 饭菜', '我现在住在哪？', '不存在词 zzz']) {
        const { a, b } = compareSearch(memory, sqlite, cue, { now: fixedNow })
        assert.deepEqual(b, a, `cue=${cue} 结果应与内存版一致`)
      }
      // stats 除 builtAt 外一致（内存版在合成构建后 builtAt=0）
      const ma = memory.stats()
      const sb = sqlite.stats()
      assert.equal(sb.entries, ma.entries)
      assert.equal(sb.chunks, ma.chunks)
      assert.equal(sb.rounds, ma.rounds)
      assert.equal(sb.distinctTokens, ma.distinctTokens)
      assert.equal(sb.postings, ma.postings)
      assert.equal(sb.avgTokensPerEntry, ma.avgTokensPerEntry)
      assert.equal(sb.avgTokensPerChunk, ma.avgTokensPerChunk)
      assert.equal(sb.degraded, ma.degraded)
      assert.equal(sb.maxChunksPerEntry, ma.maxChunksPerEntry)
    } finally {
      sqlite.close()
    }
  })
})

await test('resolveConfig：sqlite 后端默认关闭，开启时与默认值合并', async () => {
  const base = resolveConfig({})
  assert.equal(base.archiveIndex.sqlite.enabled, false)
  assert.equal(base.archiveIndex.sqlite.path, '')
  const on = resolveConfig({ archiveIndex: { sqlite: { enabled: true } } })
  assert.equal(on.archiveIndex.sqlite.enabled, true)
  assert.equal(on.archiveIndex.sqlite.path, '')
  const custom = resolveConfig({ archiveIndex: { sqlite: { enabled: true, path: 'custom.sqlite' } } })
  assert.equal(custom.archiveIndex.sqlite.path, 'custom.sqlite')
  assert.equal(custom.archiveIndex.vector.enabled, false, '嵌套默认值仍保留')
})

await test('按轮聚合、长消息切块、当前状态重排与向量 RRF 在 SQLite 后端同样生效', async () => {
  const config = { maxEntryTokens: 40, maxChunksPerEntry: 20, rareDfRatio: 0.2, vector: { minCosine: 0.5 } }
  const entries = syntheticEntries()
  const memory = new ArchiveIndex(config)
  for (const entry of entries) memory.addEntry(entry)
  await withTempDir(async (dir) => {
    const sqlite = new SqliteArchiveIndex(config, { dataDir: dir })
    try {
      for (const entry of entries) sqlite.addEntry(entry)
      // 按轮合并：s1#t1 代表条目 id 前缀 s1#
      const longResult = sqlite.search('zxqspecial', 3)
      assert.equal(longResult.candidates.length > 0, true)
      assert.ok(longResult.candidates.some((item) => item.id === 'long#1'), '长消息尾部稀有词应可检索')
      assert.ok(longResult.candidates.find((item) => item.id === 'long#1').excerpt.includes('zxqspecial'))
      const roundResult = sqlite.search('dsh-companion-memory 归档索引', 3)
      assert.ok(roundResult.candidates.length > 0)
      for (const item of roundResult.candidates) {
        if (item.session_id === 's1') assert.equal(item.round_id, 's1#t1')
      }
      // 当前状态重排：新陈述压过旧陈述（与内存版一致）
      const now = Date.parse('2026-10-02T00:00:00.000Z')
      const { a, b } = compareSearch(memory, sqlite, '我现在住在哪？', { now })
      assert.deepEqual(b, a)
      assert.equal(b.currentStateRerank?.applied, true)
      // 向量 RRF：构造归一化向量表（entry id → Float32Array）
      const vectors = new Map()
      for (const id of ['s1#1', 's1#4', 'long#1', 'new#1']) vectors.set(id, new Float32Array([1, 0]))
      vectors.set('old#1', new Float32Array([0, 1]))
      vectors.set('f0#1', new Float32Array([0.5, 0.5]))
      memory.setVectors(new Map(vectors))
      sqlite.setVectors(new Map(vectors))
      const q = new Float32Array([1, 0])
      const v1 = compareSearch(memory, sqlite, '聊天 记忆 插件', { queryVector: q, now })
      assert.deepEqual(v1.b, v1.a, '向量 RRF 结果应与内存版一致')
      assert.equal(v1.b.vector?.scored > 0, true)
    } finally {
      sqlite.close()
    }
  })
})

await test('持久化：写入 SQLite 文件后重建实例可载入；ensureFresh 在文件未变时不重建，变化后重建', async () => {
  const entries = syntheticEntries()
  const config = { maxEntryTokens: 40, maxChunksPerEntry: 20, rareDfRatio: 0.2, recheckMs: 0 }
  await withTempDir(async (dir) => {
    const archivePath = path.join(dir, 'archive.jsonl')
    await writeFile(archivePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
    const store = fakeStore(archivePath, entries)
    const first = new SqliteArchiveIndex(config, { dataDir: dir })
    let snapshot
    try {
      const count = await first.rebuild(store)
      assert.equal(count, entries.length)
      const before = first.search('zxqspecial', 3)
      snapshot = before
      assert.equal(first.stats().entries, entries.length)
      assert.equal(first.stats().chunks > 2, true)
    } finally {
      first.close()
    }
    const second = new SqliteArchiveIndex(config, { dataDir: dir })
    try {
      assert.equal(second.entries.length, entries.length, '新实例应从 DB 载入 entries')
      assert.equal(second.byId.size, entries.length)
      assert.equal(second.stats().builtAt !== null, true)
      const fresh = await second.ensureFresh(store)
      assert.equal(fresh.skipped, undefined)
      assert.equal(fresh.rebuilt, false, '归档文件大小未变时不应重建')
      const after = second.search('zxqspecial', 3)
      assert.deepEqual(after.items, snapshot.items)
      assert.deepEqual(after.candidates, snapshot.candidates)
      // 归档文件变化后重建
      const more = [...entries, msg({ session_id: 'extra', seq: 1, speaker: 'user', text: '新增内容 pjqrareword 的记录。' })]
      await writeFile(archivePath, more.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
      const changed = fakeStore(archivePath, more)
      second.lastCheckAt = 0
      const refreshed = await second.ensureFresh(changed)
      assert.equal(refreshed.rebuilt, true)
      assert.equal(refreshed.entries, more.length)
      assert.ok(second.search('pjqrareword', 3).candidates.some((item) => item.id === 'extra#1'))
      // 重启后无需重建即可搜到新增内容
    } finally {
      second.close()
    }
    const third = new SqliteArchiveIndex(config, { dataDir: dir })
    try {
      assert.equal(third.entries.length, entries.length + 1)
      assert.ok(third.search('pjqrareword', 3).candidates.some((item) => item.id === 'extra#1'))
    } finally {
      third.close()
    }
  })
})

await test('clear 清空内存与 DB；增量 addEntry、maxEntries 降级与 maxChunksPerEntry 上限', async () => {
  const config = { maxEntryTokens: 20, maxChunksPerEntry: 3, maxEntries: 2, rareDfRatio: 0.2 }
  await withTempDir(async (dir) => {
    const archivePath = path.join(dir, 'archive.jsonl')
    await writeFile(archivePath, '', 'utf8')
    const store = fakeStore(archivePath, [])
    const index = new SqliteArchiveIndex(config, { dataDir: dir })
    try {
      const longText = '第一段无关内容。第二段也无关。'.repeat(30)
      index.addEntry(msg({ session_id: 'a', seq: 1, text: longText, turn: 1 }))
      const stats = index.stats()
      assert.equal(stats.chunks, 3, '超长文本最多 maxChunksPerEntry 块')
      assert.equal(stats.entries, 1)
      assert.equal(stats.rounds, 1)
      assert.ok(stats.avgTokensPerChunk > 0 && stats.avgTokensPerChunk <= 20)
      // 重载后仍保持块数上限与 stats
      index.close()
      const reloaded = new SqliteArchiveIndex(config, { dataDir: dir })
      try {
        assert.equal(reloaded.stats().chunks, 3)
        assert.equal(reloaded.stats().entries, 1)
        // 增量加入直到超过 maxEntries
        assert.equal(reloaded.addEntry(msg({ session_id: 'b', seq: 1, text: '第二条' })), true)
        assert.equal(reloaded.addEntry(msg({ session_id: 'c', seq: 1, text: '第三条' })), false)
        assert.equal(reloaded.stats().degraded, 'max_entries')
        // clear 后内存与 DB 都清空，再 ensureFresh 重建
        reloaded.clear()
        assert.equal(reloaded.entries.length, 0)
        assert.equal(reloaded.byId.size, 0)
        assert.equal(reloaded.stats().entries, 0)
        assert.equal(reloaded.stats().chunks, 0)
        assert.equal(reloaded.search('第一条', 3).candidates.length, 0)
        const fresh = await reloaded.ensureFresh(fakeStore(archivePath, [msg({ session_id: 'x', seq: 1, text: '重建后的条目' })]))
        assert.equal(fresh.rebuilt, true)
        assert.equal(reloaded.stats().entries, 1)
      } finally {
        reloaded.close()
      }
    } finally {
      try {
        index.close()
      } catch {
        // 已关闭
      }
    }
  })
})

if (sqliteAvailable) {
  console.log('')
  console.log(`archive-sqlite 测试结果：${passed} 通过 / ${failed} 失败`)
  if (failed > 0) {
    for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
    process.exitCode = 1
  }
} else {
  console.log('archive-sqlite：当前 Node 无 node:sqlite，已跳过')
}
