/**
 * P1-4 记忆体模型测试：schema 版本、memory_type 推导、旧文档迁移、未来版本不降级、导出/导入保留字段。
 * 运行：node tests/model.test.mjs
 * 只使用临时目录与合成数据。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  LEGACY_MEMORY_SCHEMA_VERSION,
  MEMORY_SCHEMA_VERSION,
  MEMORY_TYPES,
  deriveMemoryType,
  migrateRecordsDocument,
  normalizeRecord,
} from '../lib/model.js'
import { MemoryStore } from '../lib/store.js'
import { buildExtractionRecord } from '../lib/extract.js'
import { resolveConfig } from '../lib/engine.js'
import { exportSoul, importSoul, serializeSoul } from '../lib/transfer.js'

const NOW = Date.parse('2026-12-25T12:00:00.000Z')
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

async function withTemp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-model-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function record(overrides = {}) {
  return {
    id: 'm-1',
    owner_id: 'local-user',
    scope_id: 'companion',
    topic_id: 'topic',
    summary: '示例记忆',
    source_refs: [{ event_id: 'e1', excerpt: '示例记忆' }],
    created_at: new Date(NOW - 3600000).toISOString(),
    last_user_mention_at: new Date(NOW - 3600000).toISOString(),
    mention_events: [],
    status: 'valid',
    tier: 'hot',
    stage: 'detail',
    pinned: false,
    recall_only: false,
    facets: {
      types: ['fact'],
      occurred_time: { start: null, end: null, precision: 'unknown' },
      places: [],
      people: [],
      objects: [],
      topics: [],
    },
    keywords: [],
    links: [],
    ...overrides,
  }
}

console.log('记忆类型与单条规范化')
await test('deriveMemoryType：旧 facets.types 映射到 semantic / episodic / procedural', () => {
  assert.deepEqual([...MEMORY_TYPES], ['semantic', 'episodic', 'procedural'])
  assert.equal(deriveMemoryType(record({ facets: { types: ['fact'] } })), 'semantic')
  assert.equal(deriveMemoryType(record({ facets: { types: ['preference'] } })), 'semantic')
  assert.equal(deriveMemoryType(record({ facets: { types: ['event'] } })), 'episodic')
  assert.equal(deriveMemoryType(record({ facets: { types: ['experience'] } })), 'episodic')
  assert.equal(deriveMemoryType(record({ facets: { types: ['howto'] } })), 'procedural')
  assert.equal(deriveMemoryType(record({ facets: { types: ['event', 'howto'] } })), 'procedural')
  assert.equal(deriveMemoryType(record({ facets: { types: [] } })), 'semantic')
  assert.equal(deriveMemoryType(record({ facets: null })), 'semantic')
  assert.equal(deriveMemoryType(null), 'semantic')
  // 已有合法 memory_type 优先
  assert.equal(deriveMemoryType(record({ memory_type: 'episodic', facets: { types: ['howto'] } })), 'episodic')
  // 非法 memory_type 按 facets 重新推导
  assert.equal(deriveMemoryType(record({ memory_type: 'weird', facets: { types: ['event'] } })), 'episodic')
})

await test('normalizeRecord：补 schema_version 与 memory_type；原地返回；幂等；保留 extensions', () => {
  const raw = record({ extensions: { future: { foo: 1 } }, facets: { types: ['event'] } })
  const out = normalizeRecord(raw)
  assert.equal(out, raw)
  assert.equal(out.schema_version, MEMORY_SCHEMA_VERSION)
  assert.equal(out.memory_type, 'episodic')
  assert.deepEqual(out.extensions, { future: { foo: 1 } })
  const snapshot = JSON.stringify(out)
  normalizeRecord(out)
  assert.equal(JSON.stringify(out), snapshot)
  assert.equal(out.schema_version, MEMORY_SCHEMA_VERSION)
})

await test('normalizeRecord：更高 schema_version 的记录原样保留、不降级、不猜类型', () => {
  const future = record({ schema_version: MEMORY_SCHEMA_VERSION + 5, memory_type: 'future_type', extensions: { v: 9 } })
  const before = JSON.stringify(future)
  normalizeRecord(future)
  assert.equal(future.schema_version, MEMORY_SCHEMA_VERSION + 5)
  assert.equal(future.memory_type, 'future_type')
  assert.equal(JSON.stringify(future), before)
})

console.log('文档迁移')
await test('migrateRecordsDocument：v1 → v2，缺 version 视为 v1，幂等，非数组安全处理', () => {
  const legacy = {
    version: LEGACY_MEMORY_SCHEMA_VERSION,
    records: [
      record({ id: 'm-fact', facets: { types: ['fact'] } }),
      record({ id: 'm-event', facets: { types: ['event'] } }),
      record({ id: 'm-howto', facets: { types: ['howto'] } }),
    ],
  }
  const result = migrateRecordsDocument(legacy)
  assert.equal(result.version, MEMORY_SCHEMA_VERSION)
  assert.equal(result.fromVersion, 1)
  assert.equal(result.migrated, true)
  assert.equal(result.changed, true)
  assert.deepEqual(result.records.map((r) => [r.id, r.schema_version, r.memory_type]), [
    ['m-fact', 2, 'semantic'],
    ['m-event', 2, 'episodic'],
    ['m-howto', 2, 'procedural'],
  ])
  const again = migrateRecordsDocument(legacy)
  assert.equal(again.changed, false)
  assert.equal(again.version, MEMORY_SCHEMA_VERSION)
  assert.equal(again.records[0].schema_version, 2)
  // 文档里的 version 仍是 1，所以版本迁移标记仍为 true；但记录不会被重复改写（changed=false）。
  assert.equal(again.migrated, true)

  const noVersion = { records: [record({ id: 'm-x' })] }
  const r2 = migrateRecordsDocument(noVersion)
  assert.equal(r2.fromVersion, 1)
  assert.equal(r2.migrated, true)
  assert.equal(r2.records[0].schema_version, 2)

  const empty = migrateRecordsDocument(null)
  assert.equal(empty.version, MEMORY_SCHEMA_VERSION)
  assert.deepEqual(empty.records, [])
  assert.equal(empty.migrated, false)
})

await test('migrateRecordsDocument：未来版本文档保留 version 与未来记录，不被降级', () => {
  const futureRecord = record({ id: 'm-future', schema_version: 3, memory_type: 'quantum' })
  const futureDoc = { version: 3, records: [futureRecord, record({ id: 'm-old' })] }
  const before = JSON.stringify(futureRecord)
  const result = migrateRecordsDocument(futureDoc)
  assert.equal(result.version, 3)
  assert.equal(result.migrated, false)
  assert.equal(result.fromVersion, 3)
  assert.equal(JSON.stringify(futureRecord), before)
  assert.equal(result.records[0].schema_version, 3)
  assert.equal(result.records[0].memory_type, 'quantum')
  // 同文档里的旧记录仍会被补齐到当前版本
  assert.equal(result.records[1].schema_version, 2)
  assert.equal(result.records[1].memory_type, 'semantic')
})

console.log('MemoryStore 集成')
await test('旧 records.json（version 1）加载时迁移到内存；save 后以 version 2 落盘；重新打开一致', async () => {
  await withTemp(async (dir) => {
    const legacy = {
      version: 1,
      updated_at: '2026-12-20T00:00:00.000Z',
      records: [
        { id: 'm-old-1', summary: '旧卡一', status: 'valid', tier: 'hot', facets: { types: ['fact'] }, keywords: ['一'], links: [] },
        { id: 'm-old-2', summary: '旧卡二', status: 'valid', tier: 'hot', facets: { types: ['howto'] }, keywords: ['二'], links: [] },
        { id: 'm-old-3', summary: '旧卡三', status: 'superseded', tier: 'cold', facets: { types: ['event'] }, keywords: [], links: [] },
      ],
    }
    await writeFile(path.join(dir, 'records.json'), JSON.stringify(legacy), 'utf8')
    const store = new MemoryStore(dir)
    await store.load()
    assert.equal(store.recordsDocVersion, 2)
    assert.equal(store.recordsMigratedFrom, 1)
    assert.equal(store.size(), 3)
    assert.equal(store.get('m-old-1').schema_version, 2)
    assert.equal(store.get('m-old-1').memory_type, 'semantic')
    assert.equal(store.get('m-old-2').memory_type, 'procedural')
    assert.equal(store.get('m-old-3').memory_type, 'episodic')
    await store.saveRecords()
    const saved = JSON.parse(await readFile(path.join(dir, 'records.json'), 'utf8'))
    assert.equal(saved.version, 2)
    assert.ok(saved.records.every((r) => r.schema_version === 2 && typeof r.memory_type === 'string'))
    const reopened = new MemoryStore(dir)
    await reopened.load()
    assert.equal(reopened.recordsDocVersion, 2)
    assert.equal(reopened.get('m-old-2').memory_type, 'procedural')
    assert.equal(reopened.get('m-old-1').schema_version, 2)
  })
})

await test('MemoryStore.put：新记录自动带 schema_version/memory_type；未来记录不被改写', async () => {
  await withTemp(async (dir) => {
    const store = new MemoryStore(dir)
    await store.load()
    const fact = record({ id: 'm-new-fact' })
    await store.put(fact)
    assert.equal(fact.schema_version, 2)
    assert.equal(fact.memory_type, 'semantic')
    const howto = record({ id: 'm-new-howto', facets: { types: ['howto'] } })
    await store.put(howto)
    assert.equal(howto.memory_type, 'procedural')
    const future = { id: 'm-future', summary: '未来卡', status: 'valid', tier: 'hot', schema_version: 9, memory_type: 'future_kind' }
    await store.put(future)
    assert.equal(store.get('m-future').schema_version, 9)
    assert.equal(store.get('m-future').memory_type, 'future_kind')
    const saved = JSON.parse(await readFile(path.join(dir, 'records.json'), 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.records.find((r) => r.id === 'm-future').schema_version, 9)
  })
})

await test('buildExtractionRecord：新卡带 schema_version/memory_type（fact→semantic、event→episodic、howto→procedural）', () => {
  const config = resolveConfig({})
  const fakeStore = { has: () => false }
  const source = { id: 's#1', text: '示例', speaker: 'user', at: '2026-12-25T00:00:00.000Z' }
  const baseCard = {
    summary: '示例', source_excerpt: '示例', source_id: 's#1', fact_key: 'x.y', topic_id: 't', keywords: ['示例'],
    people: [], places: [], objects: [], topics: [], occurred_precision: 'unknown',
  }
  const fact = buildExtractionRecord(fakeStore, { ...baseCard, types: ['fact'] }, source, config, NOW)
  const event = buildExtractionRecord(fakeStore, { ...baseCard, types: ['event'], fact_key: 'event.2026-12-25.x' }, source, config, NOW)
  const howto = buildExtractionRecord(fakeStore, { ...baseCard, types: ['howto'], fact_key: 'howto.x' }, source, config, NOW)
  assert.equal(fact.schema_version, 2)
  assert.equal(fact.memory_type, 'semantic')
  assert.equal(event.memory_type, 'episodic')
  assert.equal(howto.memory_type, 'procedural')
})

console.log('导出 / 导入兼容')
await test('灵魂导出保留 schema_version/memory_type/extensions；旧灵魂导入时补齐模型字段', async () => {
  await withTemp(async (dir) => {
    const a = new MemoryStore(path.join(dir, 'a'))
    await a.load()
    const source = { id: 's#1', text: '示例', speaker: 'user', at: '2026-12-25T00:00:00.000Z' }
    const card = buildExtractionRecord({ has: () => false }, {
      summary: '旧式方法卡', source_excerpt: '示例', source_id: 's#1', types: ['howto'], fact_key: 'howto.foo',
      topic_id: 't', keywords: ['示例'], people: [], places: [], objects: [], topics: [], occurred_precision: 'unknown',
    }, source, resolveConfig({}), NOW)
    await a.put({ ...card, extensions: { future: { keep: true } } })
    await a.saveState()
    const doc = exportSoul(a, { now: NOW })
    assert.equal(doc.records[0].schema_version, 2)
    assert.equal(doc.records[0].memory_type, 'procedural')
    assert.deepEqual(doc.records[0].extensions, { future: { keep: true } })

    const b = new MemoryStore(path.join(dir, 'b'))
    await b.load()
    await importSoul(b, doc, { mode: 'replace', confirm: true, reason: '模型往返测试', now: NOW })
    assert.equal(b.get(card.id).schema_version, 2)
    assert.equal(b.get(card.id).memory_type, 'procedural')
    assert.deepEqual(b.get(card.id).extensions, { future: { keep: true } })

    // 模拟旧版灵魂：去掉记录里的 schema_version/memory_type，导入时应补全
    const legacyDoc = JSON.parse(serializeSoul(doc))
    for (const record of legacyDoc.records) {
      delete record.schema_version
      delete record.memory_type
    }
    const c = new MemoryStore(path.join(dir, 'c'))
    await c.load()
    await importSoul(c, legacyDoc, { mode: 'merge', now: NOW })
    assert.equal(c.get(card.id).schema_version, 2)
    assert.equal(c.get(card.id).memory_type, 'procedural')
  })
})

console.log('')
console.log(`model 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
