/**
 * P1-3 续：SQLite 向量表测试（合成数据，不访问网络）。
 *  - SqliteVectorStore：Float32 BLOB 往返、整体替换/删除、重开载入、空库/损坏 meta；
 *  - VectorIndex + SqliteVectorStore：增量同步不重复 embedding、删除回收、缓存指纹失效、维度校验与失败不污染 DB；
 *  - resolveConfig：vector.sqlite 默认关闭且与默认值合并。
 * 运行：node tests/vector-sqlite.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig } from '../lib/engine.js'
import { VectorIndex } from '../lib/vector-index.js'

let sqliteAvailable = true
let SqliteVectorStore = null
try {
  const mod = await import('../lib/vector-store-sqlite.js')
  SqliteVectorStore = mod.SqliteVectorStore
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

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cm-vector-sqlite-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    provider: 'python',
    model: 'test-model',
    dim: 0,
    endpoint: '',
    maxChars: 2000,
    batchSize: 64,
    timeoutMs: 60000,
    queryPrefix: '',
    ...overrides,
  }
}

function entry(id, text) {
  return { id, text, session_id: 's', seq: 1, speaker: 'user' }
}

function vectorOf(text, dim = 2) {
  const out = new Float32Array(dim)
  out[0] = 1
  if (dim > 1) out[dim - 1] = (String(text).length % 7) / 10
  return out
}

function fakeEmbedder(counter, dim = 2) {
  return async (texts) => {
    counter.calls += 1
    counter.texts.push(...texts)
    return texts.map((text) => vectorOf(text, dim))
  }
}

await test('SqliteVectorStore：Float32 BLOB 往返、整体替换、重开载入与空库', async () => {
  await withTempDir(async (dir) => {
    const store = new SqliteVectorStore({ dataDir: dir })
    assert.equal(store.path, path.join(dir, 'vectors.sqlite'))
    assert.equal(await store.load(), null, '空库返回 null')
    assert.equal(store.count(), 0)

    const vectors = new Map([
      ['s1#1', new Float32Array([1, 0.5])],
      ['s1#2', new Float32Array([0.25, -1])],
    ])
    const payload = {
      version: 1,
      model: 'test-model',
      provider: 'python',
      fingerprint: 'fp-1',
      dim: 2,
      ids: ['s1#1', 's1#2'],
      vectors,
    }
    await store.save(payload)
    assert.equal(store.count(), 2)
    const loaded = await store.load()
    assert.equal(loaded.model, 'test-model')
    assert.equal(loaded.provider, 'python')
    assert.equal(loaded.fingerprint, 'fp-1')
    assert.equal(loaded.dim, 2)
    assert.deepEqual(loaded.ids, ['s1#1', 's1#2'])
    assert.deepEqual([...loaded.vectors.get('s1#1')], [...vectors.get('s1#1')])
    assert.deepEqual([...loaded.vectors.get('s1#2')], [...vectors.get('s1#2')])
    store.close()

    // 重开同一文件：数据还在
    const reopened = new SqliteVectorStore({ dataDir: dir })
    const again = await reopened.load()
    assert.equal(again.vectors.size, 2)
    // 整表替换（删除一条）：旧行不残留
    await reopened.save({ ...payload, ids: ['s1#1'], vectors: new Map([['s1#1', new Float32Array([1, 0.5])]]) })
    assert.equal(reopened.count(), 1)
    const replaced = await reopened.load()
    assert.deepEqual(replaced.ids, ['s1#1'])
    assert.equal(replaced.vectors.has('s1#2'), false)
    // 清空为空表：ids 为空时 load 得到空集合（dim 仍保留）
    await reopened.save({ ...payload, ids: [], vectors: new Map() })
    assert.equal(reopened.count(), 0)
    const empty = await reopened.load()
    assert.equal(empty.vectors.size, 0)
    assert.deepEqual(empty.ids, [])
    reopened.close()
  })
})

await test('VectorIndex + SqliteVectorStore：增量同步不重复 embedding、删除回收、重开载入', async () => {
  await withTempDir(async (dir) => {
    const entries = [entry('s1#1', 'alpha'), entry('s1#2', 'beta')]
    const storeA = new SqliteVectorStore({ dataDir: dir })
    const index = new VectorIndex(baseConfig(), { dataDir: dir, store: storeA })
    const counter = { calls: 0, texts: [] }
    index.embedRaw = fakeEmbedder(counter)
    const first = await index.sync(entries)
    assert.deepEqual(first, { added: 2, total: 2 })
    assert.equal(counter.calls, 1)
    assert.equal(index.stats().cacheBackend, 'sqlite')
    assert.equal(index.cachePath, path.join(dir, 'vectors.sqlite'))
    assert.equal(storeA.count(), 2)
    await index.close()

    // 重开：从 SQLite 载入，sync 不重复 embedding
    const storeB = new SqliteVectorStore({ dataDir: dir })
    const reloaded = new VectorIndex(baseConfig(), { dataDir: dir, store: storeB })
    const counter2 = { calls: 0, texts: [] }
    reloaded.embedRaw = fakeEmbedder(counter2)
    await reloaded.load()
    assert.equal(reloaded.vectors.size, 2)
    assert.equal(reloaded.dim, 2)
    const again = await reloaded.sync(entries)
    assert.deepEqual(again, { added: 0, total: 2 })
    assert.equal(counter2.calls, 0)

    // 新增一条：只给缺失条目算向量
    const added = await reloaded.sync([...entries, entry('s1#3', 'gamma')])
    assert.deepEqual(added, { added: 1, total: 3 })
    assert.equal(counter2.calls, 1)
    assert.deepEqual(counter2.texts, ['gamma'])
    assert.equal(storeB.count(), 3)

    // 删除一条且无新增：仍然写回，旧向量不残留
    const removed = await reloaded.sync([entries[0], entry('s1#3', 'gamma')])
    assert.deepEqual(removed, { added: 0, total: 2 })
    assert.equal(reloaded.vectors.has('s1#2'), false)
    assert.equal(storeB.count(), 2)
    await reloaded.close()

    const storeC = new SqliteVectorStore({ dataDir: dir })
    const cached = await storeC.load()
    assert.deepEqual([...cached.vectors.keys()].sort(), ['s1#1', 's1#3'])
    storeC.close()
  })
})

await test('SQLite 向量表：缓存指纹变化失效重建；维度不一致时报错且不污染 DB', async () => {
  await withTempDir(async (dir) => {
    const entries = [entry('s1#1', 'alpha'), entry('s1#2', 'beta')]
    const storeA = new SqliteVectorStore({ dataDir: dir })
    const python = new VectorIndex(baseConfig(), { dataDir: dir, store: storeA })
    python.embedRaw = fakeEmbedder({ calls: 0, texts: [] })
    await python.sync(entries)
    await python.close()

    // 同 model 换 provider/endpoint：load 不命中，需要重建
    const storeB = new SqliteVectorStore({ dataDir: dir })
    const http = new VectorIndex(baseConfig({ provider: 'http', endpoint: 'http://embed-a' }), { dataDir: dir, store: storeB })
    const counter = { calls: 0, texts: [] }
    http.embedRaw = fakeEmbedder(counter)
    await http.load()
    assert.equal(http.vectors.size, 0, '指纹不一致不应载入旧向量')
    await http.sync(entries)
    assert.equal(counter.calls, 1)
    assert.equal(storeB.count(), 2)
    const saved = await storeB.load()
    assert.equal(saved.provider, 'http')
    assert.equal(saved.fingerprint, http.fingerprint)

    // 维度不一致：新条目返回 3 维 → 抛错，DB 保持原样
    http.embedRaw = async (texts) => texts.map(() => new Float32Array([1, 2, 3]))
    await assert.rejects(() => http.sync([...entries, entry('s1#3', 'gamma')]), /维度不一致/)
    assert.equal(http.vectors.size, 2)
    assert.equal(storeB.count(), 2, '失败时不应写入半截向量')
    // 查询向量维度不一致也报错
    http.embedRaw = async () => [new Float32Array([1, 2, 3])]
    await assert.rejects(() => http.queryVector('cue'), /维度不一致/)
    http.embedRaw = async () => [new Float32Array([1, 0])]
    const q = await http.queryVector('cue')
    assert.equal(q.length, 2)
    await http.close()

    // 重开仍是重建后的 2 条 http 缓存
    const storeC = new SqliteVectorStore({ dataDir: dir })
    const after = await storeC.load()
    assert.equal(after.vectors.size, 2)
    assert.equal(after.provider, 'http')
    storeC.close()
  })
})

await test('首次切到 SQLite 向量表：自动迁移仍有效的旧二进制缓存，不重新 embedding', async () => {
  await withTempDir(async (dir) => {
    const entries = [entry('s1#1', 'alpha'), entry('s1#2', 'beta')]
    // 旧的文件缓存（无 store）
    const fileBacked = new VectorIndex(baseConfig(), { dataDir: dir })
    const oldCalls = { calls: 0, texts: [] }
    fileBacked.embedRaw = fakeEmbedder(oldCalls)
    await fileBacked.sync(entries)
    assert.equal(fileBacked.stats().cacheBackend, 'file')
    await fileBacked.close()

    // 切到 SQLite：load 自动从文件缓存迁移，不调用 embedder
    const store = new SqliteVectorStore({ dataDir: dir })
    const migrated = new VectorIndex(baseConfig(), { dataDir: dir, store })
    const calls = { calls: 0, texts: [] }
    migrated.embedRaw = fakeEmbedder(calls)
    await migrated.load()
    assert.equal(migrated.vectors.size, 2)
    assert.equal(migrated.dim, 2)
    assert.equal(store.count(), 2)
    const saved = await store.load()
    assert.equal(saved.fingerprint, migrated.fingerprint)
    assert.equal(saved.model, 'test-model')
    const sync = await migrated.sync(entries)
    assert.deepEqual(sync, { added: 0, total: 2 })
    assert.equal(calls.calls, 0, '迁移后不应重新 embedding')
    await migrated.close()
  })
})

await test('resolveConfig：vector.sqlite 默认关闭，开启时与默认值合并（不影响其他向量默认值）', async () => {
  const base = resolveConfig({})
  assert.equal(base.archiveIndex.vector.sqlite.enabled, false)
  assert.equal(base.archiveIndex.vector.sqlite.path, '')
  const on = resolveConfig({ archiveIndex: { vector: { enabled: true, sqlite: { enabled: true } } } })
  assert.equal(on.archiveIndex.vector.enabled, true)
  assert.equal(on.archiveIndex.vector.sqlite.enabled, true)
  assert.equal(on.archiveIndex.vector.sqlite.path, '')
  assert.equal(on.archiveIndex.vector.model, 'BAAI/bge-small-zh-v1.5')
  const custom = resolveConfig({ archiveIndex: { vector: { sqlite: { enabled: true, path: 'custom-vectors.sqlite' } } } })
  assert.equal(custom.archiveIndex.vector.sqlite.path, 'custom-vectors.sqlite')
})

if (sqliteAvailable) {
  console.log('')
  console.log(`vector-sqlite 测试结果：${passed} 通过 / ${failed} 失败`)
  if (failed > 0) {
    for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
    process.exitCode = 1
  }
} else {
  console.log('vector-sqlite：当前 Node 无 node:sqlite，已跳过')
}
