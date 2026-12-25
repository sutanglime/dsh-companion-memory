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
  UNIT_SCORE_FIELDS,
  deriveMemoryType,
  migrateRecordsDocument,
  normalizeRecord,
  normalizeUnitScore,
} from '../lib/model.js'
import { MemoryStore } from '../lib/store.js'
import { buildExtractionRecord } from '../lib/extract.js'
import { resolveConfig } from '../lib/engine.js'
import { SoulError, exportSoul, importSoul, serializeSoul, validateSoul } from '../lib/transfer.js'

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

console.log('可选字段 confidence / importance（v2 内可选扩展）')
await test('normalizeUnitScore：0/1/小数/越界夹取/NaN/Infinity/非数字/undefined/null', () => {
  assert.deepEqual([...UNIT_SCORE_FIELDS], ['confidence', 'importance'])
  assert.equal(MEMORY_SCHEMA_VERSION, 2)
  // 合法范围：原样返回。
  assert.equal(normalizeUnitScore(0), 0)
  assert.equal(normalizeUnitScore(1), 1)
  assert.equal(normalizeUnitScore(0.42), 0.42)
  // 越界：夹到 [0, 1]，不丢弃。
  assert.equal(normalizeUnitScore(1.5), 1)
  assert.equal(normalizeUnitScore(Number.MAX_SAFE_INTEGER), 1)
  assert.equal(normalizeUnitScore(-0.2), 0)
  assert.equal(normalizeUnitScore(-Number.MAX_SAFE_INTEGER), 0)
  // 非有限数与 NaN：视为无效。
  assert.equal(normalizeUnitScore(Number.NaN), undefined)
  assert.equal(normalizeUnitScore(Infinity), undefined)
  assert.equal(normalizeUnitScore(-Infinity), undefined)
  // 非数字：视为无效，不抛错，也不做字符串转数字。
  for (const value of ['0.5', '1', 'x', '', true, false, {}, [], [0.5], () => 0.5, 0n, Symbol('s')]) {
    assert.equal(normalizeUnitScore(value), undefined, `应把 ${String(value)} 视为无效`)
  }
  // 缺失：undefined / null。
  assert.equal(normalizeUnitScore(undefined), undefined)
  assert.equal(normalizeUnitScore(null), undefined)
  // 不抛错：任意输入都不应该让加载流程崩溃。
  assert.doesNotThrow(() => normalizeUnitScore({ valueOf() { throw new Error('boom') } }))
})

await test('normalizeRecord：confidence/importance 有效值夹取、无效删除、缺失不添加、未来记录不动、保留 extensions', () => {
  // 越界有效数：夹取并写回；其他字段与 extensions 保留；原地返回同一对象。
  const raw = record({ confidence: 1.5, importance: -0.2, extensions: { future: { keep: true } } })
  const out = normalizeRecord(raw)
  assert.equal(out, raw)
  assert.equal(out.confidence, 1)
  assert.equal(out.importance, 0)
  assert.deepEqual(out.extensions, { future: { keep: true } })
  assert.equal(out.schema_version, MEMORY_SCHEMA_VERSION)
  assert.equal(out.memory_type, 'semantic')

  // 无效值：删除字段，不污染记录；幂等。
  const bad = record({ confidence: 'high', importance: Number.NaN, extensions: { keep: 1 } })
  normalizeRecord(bad)
  assert.equal('confidence' in bad, false)
  assert.equal('importance' in bad, false)
  assert.deepEqual(bad.extensions, { keep: 1 })
  const snapshot = JSON.stringify(bad)
  normalizeRecord(bad)
  assert.equal(JSON.stringify(bad), snapshot)

  // 非数字 / null / ±Infinity 在内存对象里也要清掉。
  for (const value of [null, Infinity, -Infinity, Number.NaN, true, {}, '0.3']) {
    const dirty = record({ confidence: value, importance: value })
    normalizeRecord(dirty)
    assert.equal('confidence' in dirty, false, `confidence=${String(value)} 应被移除`)
    assert.equal('importance' in dirty, false, `importance=${String(value)} 应被移除`)
  }
  const nullish = record({ confidence: null, importance: undefined })
  normalizeRecord(nullish)
  assert.equal('confidence' in nullish, false)
  assert.equal('importance' in nullish, false)

  // 缺失不添加（可选字段，旧记录不膨胀）；合法边界 0 / 1 / 小数保留原值。
  const plain = record()
  normalizeRecord(plain)
  assert.equal('confidence' in plain, false)
  assert.equal('importance' in plain, false)
  const kept = record({ confidence: 0, importance: 0.25 })
  normalizeRecord(kept)
  assert.equal(kept.confidence, 0)
  assert.equal(kept.importance, 0.25)
  const one = record({ confidence: 1, importance: 1 })
  normalizeRecord(one)
  assert.equal(one.confidence, 1)
  assert.equal(one.importance, 1)

  // 未来版本记录完全不改：即使分值越界/非法也不夹取、不删除、不改其他字段。
  const future = record({
    schema_version: MEMORY_SCHEMA_VERSION + 1,
    confidence: 7,
    importance: 'x',
    extensions: { v: 'future' },
  })
  const beforeFuture = JSON.stringify(future)
  normalizeRecord(future)
  assert.equal(JSON.stringify(future), beforeFuture)
  assert.equal(future.confidence, 7)
  assert.equal(future.importance, 'x')
  assert.deepEqual(future.extensions, { v: 'future' })
})

await test('migrateRecordsDocument：confidence/importance 夹取、删除无效值、缺失不添加且 changed 准确', () => {
  const doc = {
    version: LEGACY_MEMORY_SCHEMA_VERSION,
    records: [
      record({ id: 'm-clamp', confidence: 1.25, importance: -0.4 }),
      record({ id: 'm-bad', confidence: 'high', importance: Number.NaN }),
      record({ id: 'm-none' }),
    ],
  }
  const result = migrateRecordsDocument(doc)
  assert.equal(result.version, MEMORY_SCHEMA_VERSION)
  assert.equal(result.migrated, true)
  assert.equal(result.changed, true)
  const [clamp, bad, none] = result.records
  assert.equal(clamp.confidence, 1)
  assert.equal(clamp.importance, 0)
  assert.equal('confidence' in bad, false)
  assert.equal('importance' in bad, false)
  assert.equal('confidence' in none, false)
  assert.equal('importance' in none, false)

  // 幂等：已经迁移/规范化过的记录第二次不再报告 changed。
  const again = migrateRecordsDocument({ version: MEMORY_SCHEMA_VERSION, records: result.records })
  assert.equal(again.version, MEMORY_SCHEMA_VERSION)
  assert.equal(again.migrated, false)
  assert.equal(again.changed, false)
  assert.equal(again.records[0].confidence, 1)
  assert.equal(again.records[0].importance, 0)

  // 只有可选字段被夹取/删除时，changed 也要如实为 true。
  const onlyScoreFix = migrateRecordsDocument({
    version: MEMORY_SCHEMA_VERSION,
    records: [record({ schema_version: MEMORY_SCHEMA_VERSION, memory_type: 'semantic', confidence: 2 })],
  })
  assert.equal(onlyScoreFix.changed, true)
  assert.equal(onlyScoreFix.records[0].confidence, 1)

  // 无分值的普通记录：不因可选字段而虚报改写。
  const plain = migrateRecordsDocument({
    version: MEMORY_SCHEMA_VERSION,
    records: [record({ schema_version: MEMORY_SCHEMA_VERSION, memory_type: 'semantic' })],
  })
  assert.equal(plain.changed, false)
  assert.equal('confidence' in plain.records[0], false)
})

await test('旧 records.json 的 confidence/importance：加载时夹取有效值、删除无效值、缺失不添加，落盘重读一致', async () => {
  await withTemp(async (dir) => {
    const legacy = {
      version: 1,
      updated_at: '2026-12-20T00:00:00.000Z',
      records: [
        { id: 'm-old-plain', summary: '旧卡：无分值', status: 'valid', tier: 'hot', facets: { types: ['fact'] }, keywords: [], links: [] },
        { id: 'm-old-valid', summary: '旧卡：带有效分值', status: 'valid', tier: 'hot', facets: { types: ['fact'] }, keywords: [], links: [], confidence: 0.6, importance: 1 },
        { id: 'm-old-out', summary: '旧卡：越界与坏值', status: 'valid', tier: 'hot', facets: { types: ['fact'] }, keywords: [], links: [], confidence: 1.8, importance: 'high' },
        { id: 'm-old-null', summary: '旧卡：null 与负数', status: 'valid', tier: 'hot', facets: { types: ['fact'] }, keywords: [], links: [], confidence: null, importance: -0.5 },
      ],
    }
    await writeFile(path.join(dir, 'records.json'), JSON.stringify(legacy), 'utf8')
    const store = new MemoryStore(dir)
    await store.load()

    const plain = store.get('m-old-plain')
    assert.equal(plain.schema_version, 2)
    assert.equal('confidence' in plain, false)
    assert.equal('importance' in plain, false)
    const valid = store.get('m-old-valid')
    assert.equal(valid.confidence, 0.6)
    assert.equal(valid.importance, 1)
    const out = store.get('m-old-out')
    assert.equal(out.confidence, 1)
    assert.equal('importance' in out, false)
    const nul = store.get('m-old-null')
    assert.equal('confidence' in nul, false)
    assert.equal(nul.importance, 0)

    // 落盘后重新读取，规则保持一致（迁移幂等）。
    await store.saveRecords()
    const saved = JSON.parse(await readFile(path.join(dir, 'records.json'), 'utf8'))
    assert.equal(saved.version, 2)
    const savedPlain = saved.records.find((r) => r.id === 'm-old-plain')
    assert.equal('confidence' in savedPlain, false)
    assert.equal('importance' in savedPlain, false)
    const savedOut = saved.records.find((r) => r.id === 'm-old-out')
    assert.equal(savedOut.confidence, 1)
    assert.equal('importance' in savedOut, false)
    const reopened = new MemoryStore(dir)
    await reopened.load()
    assert.equal(reopened.get('m-old-valid').confidence, 0.6)
    assert.equal(reopened.get('m-old-valid').importance, 1)
    assert.equal('importance' in reopened.get('m-old-out'), false)
    assert.equal('confidence' in reopened.get('m-old-plain'), false)
    assert.equal(reopened.get('m-old-null').importance, 0)
  })
})

await test('灵魂导出/导入：保留有效 confidence/importance；旧灵魂缺字段不补；往返一致', async () => {
  await withTemp(async (dir) => {
    const a = new MemoryStore(path.join(dir, 'a'))
    await a.load()
    await a.put(record({ id: 'm-score', confidence: 0.75, importance: 0 }))
    await a.put(record({ id: 'm-plain' }))
    await a.saveState()
    const doc = exportSoul(a, { now: NOW })
    const withScore = doc.records.find((r) => r.id === 'm-score')
    assert.equal(withScore.confidence, 0.75)
    assert.equal(withScore.importance, 0)
    const plain = doc.records.find((r) => r.id === 'm-plain')
    assert.equal('confidence' in plain, false)
    assert.equal('importance' in plain, false)

    // 序列化文本 → 导入新目录（replace），有效值原样保留。
    const b = new MemoryStore(path.join(dir, 'b'))
    await b.load()
    await importSoul(b, serializeSoul(doc), { mode: 'replace', confirm: true, reason: '可选字段往返测试', now: NOW })
    assert.equal(b.get('m-score').confidence, 0.75)
    assert.equal(b.get('m-score').importance, 0)
    assert.equal('confidence' in b.get('m-plain'), false)
    assert.equal('importance' in b.get('m-plain'), false)

    // 再导出：除 exported_at 外与首次导出一致（roundtrip）。
    const docB = exportSoul(b, { now: '2030-01-01T00:00:00.000Z' })
    assert.equal(docB.records.find((r) => r.id === 'm-score').confidence, 0.75)
    assert.equal(docB.records.find((r) => r.id === 'm-score').importance, 0)
    const { exported_at: _exportedA, ...coreA } = doc
    const { exported_at: _exportedB, ...coreB } = docB
    assert.deepEqual(coreB, coreA)

    // 旧灵魂（记录里没有这两个字段）：导入仍兼容，且不补默认值、导出也不凭空出现。
    const legacyDoc = JSON.parse(serializeSoul(doc))
    for (const item of legacyDoc.records) {
      delete item.confidence
      delete item.importance
    }
    const c = new MemoryStore(path.join(dir, 'c'))
    await c.load()
    await importSoul(c, legacyDoc, { mode: 'merge', now: NOW })
    assert.equal(c.get('m-score').schema_version, 2)
    assert.equal('confidence' in c.get('m-score'), false)
    assert.equal('importance' in c.get('m-score'), false)
    const legacyExport = exportSoul(c, { now: NOW })
    assert.equal(legacyExport.records.some((r) => 'confidence' in r || 'importance' in r), false)
  })
})

await test('validateSoul/importSoul：存在但非法的 confidence/importance 抛 SoulError BAD_RECORD 且不改 store', async () => {
  await withTemp(async (dir) => {
    const a = new MemoryStore(path.join(dir, 'src'))
    await a.load()
    await a.put(record({ id: 'm-score', confidence: 0.5, importance: 0.5 }))
    await a.saveState()
    const base = exportSoul(a, { now: NOW })

    // 合法边界值通过校验并原样保留（validateSoul 不夹取、不改写）。
    for (const [confidence, importance] of [[0, 0], [1, 1], [0.5, 0.25]]) {
      const d = structuredClone(base)
      d.records[0].confidence = confidence
      d.records[0].importance = importance
      const out = validateSoul(d)
      assert.equal(out.records[0].confidence, confidence)
      assert.equal(out.records[0].importance, importance)
    }
    // 省略这两个字段的旧文档仍合法。
    const omitted = structuredClone(base)
    delete omitted.records[0].confidence
    delete omitted.records[0].importance
    const omittedOut = validateSoul(omitted)
    assert.equal('confidence' in omittedOut.records[0], false)
    assert.equal('importance' in omittedOut.records[0], false)

    const badValues = [
      ['confidence', 2],
      ['confidence', -0.01],
      ['confidence', 'x'],
      ['confidence', '0.5'],
      ['confidence', null],
      ['confidence', true],
      ['confidence', Number.NaN],
      ['confidence', Infinity],
      ['confidence', -Infinity],
      ['importance', 1.0001],
      ['importance', -1],
      ['importance', '0.5'],
      ['importance', {}],
      ['importance', null],
      ['importance', Number.NaN],
      ['importance', Infinity],
    ]
    for (const [field, value] of badValues) {
      const d = structuredClone(base)
      d.records[0][field] = value
      assert.throws(() => validateSoul(d), (error) => {
        assert.ok(error instanceof SoulError, `${field}=${String(value)} 应抛 SoulError`)
        assert.equal(error.code, 'BAD_RECORD', `${field}=${String(value)} 应抛 BAD_RECORD，实际 ${error.code}`)
        return true
      })
    }
    // 坏值不能被夹取/忽略后混入：校验失败时不返回任何结果。
    const clampedAttempt = structuredClone(base)
    clampedAttempt.records[0].confidence = 1.01
    assert.throws(() => validateSoul(clampedAttempt), (error) => error instanceof SoulError && error.code === 'BAD_RECORD')

    // 导入侧：非法分值整份拒绝，不半导入、不触碰目标 store。
    const target = new MemoryStore(path.join(dir, 'dst'))
    await target.load()
    await target.put(record({ id: 'm-keep', summary: '本机保留' }))
    await target.saveState()
    const beforeRecords = JSON.stringify(target.list())
    const beforeEntity = JSON.stringify(target.state.entity)
    const nastyValues = [
      { id: 'm-new-1', confidence: 2 },
      { id: 'm-new-2', confidence: 'x' },
      { id: 'm-new-3', confidence: Number.NaN },
      { id: 'm-new-4', importance: Infinity },
      { id: 'm-new-5', importance: null },
    ]
    for (const nasty of nastyValues) {
      const d = structuredClone(base)
      d.records = [structuredClone(base.records[0]), record({ id: nasty.id, status: 'valid' })]
      Object.assign(d.records[1], nasty)
      d.counts = { records: d.records.length }
      await assert.rejects(importSoul(target, d, { mode: 'replace', confirm: true, reason: '非法分值测试' }), (error) => {
        assert.ok(error instanceof SoulError, `${JSON.stringify(nasty)} 应抛 SoulError`)
        assert.equal(error.code, 'BAD_RECORD', `${JSON.stringify(nasty)} 应抛 BAD_RECORD，实际 ${error.code}`)
        return true
      })
      // JSON 文本路径同样拒绝（NaN/Infinity 经 JSON.stringify 变成 null，仍是非法分值）。
      const text = JSON.stringify(d)
      await assert.rejects(importSoul(target, text, { mode: 'merge' }), (error) => error instanceof SoulError && error.code === 'BAD_RECORD')
    }
    assert.equal(JSON.stringify(target.list()), beforeRecords)
    assert.deepEqual(target.state.entity, JSON.parse(beforeEntity))
    assert.equal(target.has('m-new-1'), false)
    assert.equal(target.get('m-keep').summary, '本机保留')
  })
})

console.log('')
console.log(`model 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
