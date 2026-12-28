/**
 * P2-1 可插拔 embedding 与缓存失效测试（合成数据，不访问外部网络）：
 *  - 缓存指纹：model / provider / HTTP endpoint / maxChars 变化会让旧缓存失效；queryPrefix 不影响入库缓存；
 *  - 旧缓存（无指纹）兼容：默认 python 可沿用，http 必须重建；
 *  - 维度不一致在写入前整体校验，不污染内存/缓存；空向量拒绝；
 *  - 增量同步、删除回收与缓存落盘；sync 不重复 embedding 已有条目；
 *  - HttpEmbedder：分批、鉴权头、超时、HTTP 错误与返回数量校验（仅 mock fetch）。
 * 运行：node tests/vector-index.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createEmbedder, HttpEmbedder } from '../lib/embedder.js'
import { VectorIndex, embeddingCacheFingerprint } from '../lib/vector-index.js'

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

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cm-vector-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function entry(id, text) {
  return { id, text, session_id: 's', seq: 1, speaker: 'user' }
}

function vectorOf(text, dim = 2) {
  assert.ok(dim >= 1)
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

async function readHeader(file) {
  const buf = await readFile(file)
  const nl = buf.indexOf(10)
  return JSON.parse(buf.subarray(0, nl).toString('utf8'))
}

await test('embeddingCacheFingerprint：model/provider/endpoint/maxChars 变化才变，queryPrefix/apiKey 不影响', async () => {
  const base = embeddingCacheFingerprint(baseConfig(), 'test-model')
  assert.equal(base, embeddingCacheFingerprint({ ...baseConfig(), queryPrefix: 'query: ', apiKey: 'k' }, 'test-model'))
  assert.notEqual(base, embeddingCacheFingerprint(baseConfig(), 'other-model'))
  assert.notEqual(base, embeddingCacheFingerprint(baseConfig({ maxChars: 1000 }), 'test-model'))
  const http = embeddingCacheFingerprint(baseConfig({ provider: 'http', endpoint: 'http://a' }), 'test-model')
  assert.notEqual(base, http)
  assert.notEqual(http, embeddingCacheFingerprint(baseConfig({ provider: 'http', endpoint: 'http://b' }), 'test-model'))
  assert.equal(http, embeddingCacheFingerprint(baseConfig({ provider: 'http', endpoint: 'http://a', apiKey: 'k' }), 'test-model'))
})

await test('sync/load：增量 embedding、落盘重载、不重复已有效条目、删除回收后缓存也更新', async () => {
  await withTempDir(async (dir) => {
    const counter = { calls: 0, texts: [] }
    const entries = [entry('s1#1', '第一条 alpha'), entry('s1#2', '第二条 beta')]
    const index = new VectorIndex(baseConfig(), { dataDir: dir })
    index.embedRaw = fakeEmbedder(counter)
    const first = await index.sync(entries)
    assert.deepEqual(first, { added: 2, total: 2 })
    assert.equal(counter.calls, 1)
    assert.equal(index.dim, 2)
    assert.equal(index.cachePath, path.join(dir, 'vectors-test-model.bin'))
    const header = await readHeader(index.cachePath)
    assert.equal(header.model, 'test-model')
    assert.equal(header.provider, 'python')
    assert.equal(header.fingerprint, index.fingerprint)
    assert.deepEqual(header.ids, ['s1#1', 's1#2'])

    // 新实例从缓存载入，sync 不需要再次 embedding
    const reloaded = new VectorIndex(baseConfig(), { dataDir: dir })
    const counter2 = { calls: 0, texts: [] }
    reloaded.embedRaw = fakeEmbedder(counter2)
    await reloaded.load()
    assert.equal(reloaded.vectors.size, 2)
    assert.equal(reloaded.dim, 2)
    const again = await reloaded.sync(entries)
    assert.deepEqual(again, { added: 0, total: 2 })
    assert.equal(counter2.calls, 0)

    // 新增一条：只给缺失条目算向量
    const added = await reloaded.sync([...entries, entry('s1#3', '第三条 gamma')])
    assert.deepEqual(added, { added: 1, total: 3 })
    assert.equal(counter2.calls, 1)
    assert.deepEqual(counter2.texts, ['第三条 gamma'])

    // 删除一条且没有新增：仍要把缓存写回，丢弃孤儿向量
    const removed = await reloaded.sync([entries[0], entry('s1#3', '第三条 gamma')])
    assert.deepEqual(removed, { added: 0, total: 2 })
    assert.equal(reloaded.vectors.has('s1#2'), false)
    const after = new VectorIndex(baseConfig(), { dataDir: dir })
    await after.load()
    assert.equal(after.vectors.size, 2)
    assert.equal(after.vectors.has('s1#2'), false)
  })
})

await test('模型切换：缓存分文件且旧模型缓存不被误用', async () => {
  await withTempDir(async (dir) => {
    const entries = [entry('s1#1', 'alpha'), entry('s1#2', 'beta')]
    const a = new VectorIndex(baseConfig({ model: 'model-a' }), { dataDir: dir })
    a.embedRaw = fakeEmbedder({ calls: 0, texts: [] })
    await a.sync(entries)

    const b = new VectorIndex(baseConfig({ model: 'model-b' }), { dataDir: dir })
    assert.notEqual(a.cachePath, b.cachePath)
    const counter = { calls: 0, texts: [] }
    b.embedRaw = fakeEmbedder(counter)
    await b.load()
    assert.equal(b.vectors.size, 0, '新模型不应载入旧模型缓存')
    const result = await b.sync(entries)
    assert.deepEqual(result, { added: 2, total: 2 })
    assert.equal(counter.calls, 1)
    assert.equal((await readHeader(b.cachePath)).model, 'model-b')
    assert.equal((await readHeader(a.cachePath)).model, 'model-a', '旧模型缓存文件保留但不影响新模型')
    // 切回旧模型仍可命中它自己的缓存（未被覆盖）
    const a2 = new VectorIndex(baseConfig({ model: 'model-a' }), { dataDir: dir })
    await a2.load()
    assert.equal(a2.vectors.size, 2)
  })
})

await test('同一模型下 provider/endpoint/maxChars 变化让缓存失效；queryPrefix 不失效', async () => {
  await withTempDir(async (dir) => {
    const entries = [entry('s1#1', 'alpha'), entry('s1#2', 'beta')]
    const python = new VectorIndex(baseConfig(), { dataDir: dir })
    python.embedRaw = fakeEmbedder({ calls: 0, texts: [] })
    await python.sync(entries)
    assert.equal((await readHeader(python.cachePath)).provider, 'python')

    // 仅换 queryPrefix/apiKey：不影响入库向量，缓存仍命中
    const prefixed = new VectorIndex(baseConfig({ queryPrefix: 'query: ', apiKey: 'k' }), { dataDir: dir })
    await prefixed.load()
    assert.equal(prefixed.vectors.size, 2, 'queryPrefix/apiKey 不应让入库缓存失效')

    // 同 model 换成 http：缓存必须失效并重建
    const httpA = new VectorIndex(baseConfig({ provider: 'http', endpoint: 'http://embed-a' }), { dataDir: dir })
    const counterA = { calls: 0, texts: [] }
    httpA.embedRaw = fakeEmbedder(counterA)
    await httpA.load()
    assert.equal(httpA.vectors.size, 0)
    await httpA.sync(entries)
    assert.equal(counterA.calls, 1)
    const headerA = await readHeader(python.cachePath)
    assert.equal(headerA.provider, 'http')
    assert.equal(headerA.fingerprint, httpA.fingerprint)

    // 相同 http 配置：命中缓存
    const httpA2 = new VectorIndex(baseConfig({ provider: 'http', endpoint: 'http://embed-a' }), { dataDir: dir })
    await httpA2.load()
    assert.equal(httpA2.vectors.size, 2)

    // 换 endpoint：失效
    const httpB = new VectorIndex(baseConfig({ provider: 'http', endpoint: 'http://embed-b' }), { dataDir: dir })
    await httpB.load()
    assert.equal(httpB.vectors.size, 0)

    // 换 maxChars（同 provider/model/endpoint）：失效
    const short = new VectorIndex(baseConfig({ maxChars: 500 }), { dataDir: dir })
    await short.load()
    assert.equal(short.vectors.size, 0, 'maxChars 影响入库向量，应重建')
  })
})

await test('旧缓存（无 fingerprint）：默认 python 沿用，http 不能确认来源则重建', async () => {
  await withTempDir(async (dir) => {
    const cachePath = path.join(dir, 'vectors-legacy-model.bin')
    const body = Buffer.concat([new Float32Array([1, 0]).buffer, new Float32Array([0, 1]).buffer].map((b) => Buffer.from(b)))
    const header = Buffer.from(JSON.stringify({ version: 1, model: 'legacy-model', dim: 2, ids: ['s1#1', 's1#2'] }) + '\n', 'utf8')
    await writeFile(cachePath, Buffer.concat([header, body]))

    const legacyPython = new VectorIndex(baseConfig({ model: 'legacy-model' }), { dataDir: dir })
    await legacyPython.load()
    assert.equal(legacyPython.vectors.size, 2, '默认 python 可沿用无指纹旧缓存')

    const legacyHttp = new VectorIndex(baseConfig({ model: 'legacy-model', provider: 'http', endpoint: 'http://x' }), { dataDir: dir })
    await legacyHttp.load()
    assert.equal(legacyHttp.vectors.size, 0, 'http 不能沿用来源不明的旧缓存')
  })
})

await test('维度不一致/空向量在写入前整体校验；已有向量不被污染；queryVector 同样校验', async () => {
  await withTempDir(async (dir) => {
    const entries = [entry('s1#1', 'alpha'), entry('s1#2', 'beta')]
    const index = new VectorIndex(baseConfig(), { dataDir: dir })
    index.embedRaw = fakeEmbedder({ calls: 0, texts: [] }, 2)
    await index.sync(entries)
    const before = new Map(index.vectors)
    const cacheBefore = await readFile(index.cachePath)

    index.embedRaw = async (texts) => texts.map(() => new Float32Array([1, 2, 3]))
    await assert.rejects(() => index.sync([...entries, entry('s1#3', 'gamma')]), /维度不一致/)
    assert.equal(index.vectors.size, 2, '失败后不应留下半截新向量')
    assert.equal(index.vectors.has('s1#3'), false)
    assert.deepEqual([...index.vectors.keys()], [...before.keys()])
    assert.deepEqual(await readFile(index.cachePath), cacheBefore, '失败时缓存文件不应被改写')

    index.embedRaw = async (texts) => texts.map(() => [])
    await assert.rejects(() => index.sync([...entries, entry('s1#3', 'gamma')]), /空向量/)

    index.embedRaw = async () => [new Float32Array([1, 2, 3])]
    await assert.rejects(() => index.queryVector('cue'), /维度不一致/)
    index.embedRaw = async () => [new Float32Array([1, 0])]
    const q = await index.queryVector('cue')
    assert.equal(q.length, 2)
    assert.equal(q[0], 1)
  })
})

await test('HttpEmbedder：按 batchSize 分批、带鉴权头、校验返回数量与 HTTP 错误', async () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.CM_TEST_EMBED_KEY
  try {
    process.env.CM_TEST_EMBED_KEY = 'secret-token'
    const calls = []
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, headers: init.headers, body })
      return {
        ok: true,
        status: 200,
        async json() {
          return { data: body.input.map((text) => ({ embedding: [1, String(text).length] })) }
        },
      }
    }
    const embedder = new HttpEmbedder(baseConfig({ provider: 'http', endpoint: 'http://localhost:9/embeddings', model: 'embed-m', batchSize: 2, apiKeyEnv: 'CM_TEST_EMBED_KEY' }))
    assert.ok(embedder instanceof HttpEmbedder)
    const out = await embedder.embed(['a', 'bb', 'ccc', 'dddd', 'eeeee'])
    assert.equal(out.length, 5)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls.map((c) => c.body.input.length), [2, 2, 1])
    assert.deepEqual(calls.map((c) => c.body.model), ['embed-m', 'embed-m', 'embed-m'])
    assert.equal(calls[0].headers.authorization, 'Bearer secret-token')
    assert.equal(calls[0].url, 'http://localhost:9/embeddings')
    for (const v of out) assert.ok(v instanceof Float32Array && v.length === 2)
    assert.deepEqual(await embedder.embed([]), [])

    // 返回数量不匹配
    globalThis.fetch = async (_url, init) => ({
      ok: true,
      status: 200,
      async json() {
        return { data: [{ embedding: [1, 0] }] }
      },
    })
    await assert.rejects(() => embedder.embed(['a', 'b']), /数量不匹配/)

    // 空向量
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { data: [{ embedding: [] }] }
      },
    })
    await assert.rejects(() => embedder.embed(['a']), /空向量/)

    // HTTP 错误带状态与响应片段
    globalThis.fetch = async () => ({
      ok: false,
      status: 503,
      async text() {
        return 'service unavailable'
      },
    })
    await assert.rejects(() => embedder.embed(['a']), /HTTP 503.*service unavailable/)

    // 未配置 endpoint
    await assert.rejects(() => new HttpEmbedder(baseConfig({ provider: 'http', endpoint: '' })).embed(['a']), /endpoint/)
  } finally {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.CM_TEST_EMBED_KEY
    else process.env.CM_TEST_EMBED_KEY = originalKey
  }
})

await test('HttpEmbedder：请求超时转成明确错误', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    const embedder = new HttpEmbedder(baseConfig({ provider: 'http', endpoint: 'http://localhost:9/embeddings', timeoutMs: 1000 }))
    await assert.rejects(() => embedder.embed(['a']), /超时/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test('createEmbedder：http/python 选择与未知 provider 报错', async () => {
  assert.ok(createEmbedder({ provider: 'http', endpoint: 'http://x' }) instanceof HttpEmbedder)
  const python = createEmbedder({ provider: 'python' })
  assert.equal(typeof python.embed, 'function')
  assert.throws(() => createEmbedder({ provider: 'unknown' }), /未知的 vector provider/)
})

console.log('')
console.log(`vector-index 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
  process.exitCode = 1
}
