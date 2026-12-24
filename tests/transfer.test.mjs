/**
 * lib/transfer.js 测试：灵魂导出/导入（BMAM 灵魂可移植性）。
 * 运行：node tests/transfer.test.mjs
 * 全部使用临时目录 + 合成数据，不读取真实用户数据。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../lib/store.js'
import {
  SOUL_FORMAT,
  SOUL_FORMAT_VERSION,
  SoulError,
  exportSoul,
  importSoul,
  parseSoul,
  serializeSoul,
  validateSoul,
} from '../lib/transfer.js'

const FIXED = '2026-12-24T00:00:00.000Z'
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const FIXED2 = '2026-12-25T01:02:03.000Z'
const EXPORT_NOW = '2026-12-25T01:02:03.000Z'
const BASE_PERSONA = '测试人格：温和、可靠、简洁'
const CURRENT_STATE = '正在一起做记忆插件'

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✔ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✘ ${name}`)
    const text = error && error.stack ? error.stack : String(error)
    console.log(`    ${text.split('\n').slice(0, 6).join('\n    ')}`)
  }
}

async function withTemp(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cm-transfer-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function makeRecord(id, overrides = {}) {
  return {
    id,
    owner_id: 'local-user',
    scope_id: 'companion',
    fact_key: 'user.food',
    topic_id: 'food',
    summary: '用户喜欢番茄意面',
    source_refs: [{ event_id: 's#1', excerpt: '番茄意面' }],
    created_at: FIXED,
    last_user_mention_at: FIXED,
    mention_events: [],
    ongoing_until: null,
    pinned: false,
    recall_only: false,
    tier: 'hot',
    stage: 'detail',
    status: 'valid',
    supersedes: null,
    heat: 0.5,
    heat_at: FIXED,
    facets: {
      types: ['preference'],
      occurred_time: { precision: 'unknown' },
      places: [{ name: '苏州' }],
      people: [],
      objects: [{ name: '番茄意面' }],
      topics: ['饮食'],
    },
    keywords: ['番茄意面', '苏州'],
    links: [],
    ...overrides,
  }
}

/** 构造合成源 store：连续性 + 2 张 valid 卡 + 1 张 superseded 历史卡 + links/keywords。 */
async function buildSource(dir) {
  const store = new MemoryStore(dir)
  await store.load()
  store.state.entity = {
    base_persona: BASE_PERSONA,
    current_state: CURRENT_STATE,
    state_version: 7,
    updated_at: FIXED,
  }
  await store.put(
    makeRecord('m-1', {
      summary: '用户喜欢番茄意面',
      keywords: ['番茄意面', '苏州'],
      links: ['m-2'],
      supersedes: 'm-2',
    }),
  )
  await store.put(
    makeRecord('m-2', {
      summary: '用户以前在苏州',
      status: 'superseded',
      tier: 'cold',
      stage: 'cold',
      superseded_by: 'm-1',
      superseded_at: FIXED,
      keywords: ['苏州'],
      links: ['m-1'],
    }),
  )
  await store.put(
    makeRecord('m-3', {
      summary: '用户在做记录整理',
      keywords: ['插件', '记忆'],
      links: ['m-1'],
    }),
  )
  await store.saveState()
  return store
}

function clone(value) {
  return structuredClone(value)
}

function soulCore(doc) {
  const { exported_at: _ignored, ...rest } = doc
  return rest
}

function assertSoulError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SoulError, `应抛出 SoulError，实际：${error && error.name}`)
    assert.equal(error.code, code, `错误码应为 ${code}，实际 ${error.code}：${error.message}`)
    return true
  })
}

async function assertRejectsSoulError(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof SoulError, `应抛出 SoulError，实际：${error && error.name}`)
    assert.equal(error.code, code, `错误码应为 ${code}，实际 ${error.code}：${error.message}`)
    return true
  })
}

console.log('transfer.test.mjs 开始')

// ── 1. 导出格式与内容 ────────────────────────────────────────────────
await test('导出：format/format_version/continuity/历史卡/counts 完整；不含 archive', async () => {
  await withTemp(async (dir) => {
    const a = await buildSource(dir)
    await a.archive({ at: FIXED, kind: 'turn', speaker: 'user', text: 'SENTINEL-ARCHIVE-不该导出' })
    await a.saveState()

    const doc = exportSoul(a, { now: EXPORT_NOW })
    assert.equal(doc.format, SOUL_FORMAT)
    assert.equal(doc.format, 'dsh-companion-memory-soul')
    assert.equal(doc.format_version, SOUL_FORMAT_VERSION)
    assert.equal(doc.format_version, 1)
    assert.equal(doc.exported_at, EXPORT_NOW)
    assert.equal(doc.plugin_version, PACKAGE_VERSION)
    assert.deepEqual(doc.continuity, {
      base_persona: BASE_PERSONA,
      current_state: CURRENT_STATE,
      state_version: 7,
      updated_at: FIXED,
    })
    assert.deepEqual(doc.records.map((record) => record.id), ['m-1', 'm-2', 'm-3'])
    assert.deepEqual(doc.counts, { records: 3, valid: 2, superseded: 1 })
    assert.equal(doc.records[0].summary, '用户喜欢番茄意面')
    assert.deepEqual(doc.records[0].keywords, ['番茄意面', '苏州'])
    assert.deepEqual(doc.records[0].links, ['m-2'])
    assert.equal(doc.records[0].supersedes, 'm-2')
    assert.equal(doc.records[1].status, 'superseded')
    assert.equal(doc.records[1].superseded_by, 'm-1')
    assert.equal(doc.records[1].superseded_at, FIXED)
    assert.deepEqual(doc.records[1].facets, {
      types: ['preference'],
      occurred_time: { precision: 'unknown' },
      places: [{ name: '苏州' }],
      people: [],
      objects: [{ name: '番茄意面' }],
      topics: ['饮食'],
    })
    assert.equal(doc.records[2].owner_id, 'local-user')
    assert.equal('archive' in doc, false)
    assert.equal(JSON.stringify(doc).includes('SENTINEL-ARCHIVE'), false)
    assert.equal(JSON.stringify(doc).includes('archive.jsonl'), false)

    // includeArchive 明确拒绝；plugin_version 可覆盖；非法 now 报错。
    assertSoulError(() => exportSoul(a, { includeArchive: true }), 'ARCHIVE_NOT_SUPPORTED')
    assert.equal(exportSoul(a, { plugin_version: '9.9.9' }).plugin_version, '9.9.9')
    assertSoulError(() => exportSoul(a, { now: 'not-a-date' }), 'BAD_OPTIONS')
  })
})

// ── 2. 导出深拷贝隔离 ────────────────────────────────────────────────
await test('导出深拷贝：改导出对象不影响 store，改 store 不影响已导出文档', async () => {
  await withTemp(async (dir) => {
    const a = await buildSource(dir)
    const beforeStore = JSON.stringify(a.list())
    const beforeEntity = JSON.stringify(a.state.entity)
    const doc = exportSoul(a, { now: EXPORT_NOW })
    // 导出本身不改 store。
    assert.equal(JSON.stringify(a.list()), beforeStore)
    assert.equal(JSON.stringify(a.state.entity), beforeEntity)

    // 改导出对象 → 再导出仍是原值。
    doc.records[0].summary = '被调用方篡改'
    doc.records[0].keywords.push('篡改词')
    doc.records[0].facets.places.push({ name: '篡改地' })
    doc.records[1].links.push('ghost')
    doc.continuity.base_persona = '被篡改人格'
    const again = exportSoul(a, { now: EXPORT_NOW })
    assert.equal(again.records[0].summary, '用户喜欢番茄意面')
    assert.deepEqual(again.records[0].keywords, ['番茄意面', '苏州'])
    assert.equal(again.records[0].facets.places.length, 1)
    assert.deepEqual(again.records[1].links, ['m-1'])
    assert.equal(again.continuity.base_persona, BASE_PERSONA)

    // 改 store 记录 → 已导出文档不受影响。
    a.records.get('m-1').keywords.push('源端后加词')
    a.state.entity.base_persona = '源端后改人格'
    assert.deepEqual(doc.records[0].keywords, ['番茄意面', '苏州', '篡改词'])
    assert.equal(doc.continuity.base_persona, '被篡改人格')
    // 且 store 里确实是调用方改后的值（导出没有冻结或回写）。
    assert.equal(a.records.get('m-1').keywords.includes('源端后加词'), true)

    // 导出的记录与 store 记录不是同一对象引用。
    const fresh = exportSoul(a, { now: EXPORT_NOW })
    assert.notEqual(fresh.records[0], a.records.get('m-1'))
    assert.notEqual(fresh.continuity, a.state.entity)
  })
})

// ── 3. serializeSoul / parseSoul ─────────────────────────────────────
await test('serializeSoul/parseSoul 往返一致；parse 结果与输入不共享引用；坏 JSON 拒绝', async () => {
  await withTemp(async (dir) => {
    const a = await buildSource(dir)
    const doc = exportSoul(a, { now: EXPORT_NOW })
    const text = serializeSoul(doc)
    assert.equal(typeof text, 'string')
    assert.equal(text.endsWith('\n'), true)
    assert.equal(text.includes(`"format": "${SOUL_FORMAT}"`), true)

    const parsed = parseSoul(text)
    assert.deepEqual(parsed, doc)
    assert.deepEqual(parseSoul(`\uFEFF${text}`), doc)
    assert.deepEqual(parseSoul(doc), doc)
    assert.deepEqual(validateSoul(doc), doc)

    // 独立引用：改 parsed 不影响 doc。
    parsed.records[0].summary = '篡改'
    assert.equal(doc.records[0].summary, '用户喜欢番茄意面')

    // 顶层多余字段被丢弃（向前兼容），但危险字段会在清洗阶段被拒绝。
    assert.deepEqual(validateSoul({ ...clone(doc), extra_meta: { any: 1 } }), doc)
    assert.equal('extra_meta' in validateSoul({ ...clone(doc), extra_meta: { any: 1 } }), false)

    assertSoulError(() => parseSoul(''), 'INVALID_JSON')
    assertSoulError(() => parseSoul('   '), 'INVALID_JSON')
    assertSoulError(() => parseSoul('{bad json'), 'INVALID_JSON')
    assertSoulError(() => parseSoul('[]'), 'BAD_DOCUMENT')
    assertSoulError(() => parseSoul('null'), 'BAD_DOCUMENT')
    assertSoulError(() => parseSoul(42), 'BAD_INPUT')
  })
})

// ── 4. validateSoul 坏结构 ───────────────────────────────────────────
await test('validateSoul 拒绝坏结构：格式/版本/时间/连续性/记录/重复 id/计数', async () => {
  await withTemp(async (dir) => {
    const a = await buildSource(dir)
    const base = exportSoul(a, { now: EXPORT_NOW })
    const bad = (mutate) => {
      const copy = clone(base)
      mutate(copy)
      return copy
    }

    assertSoulError(() => validateSoul(null), 'BAD_DOCUMENT')
    assertSoulError(() => validateSoul([]), 'BAD_DOCUMENT')
    assertSoulError(() => validateSoul('text'), 'BAD_DOCUMENT')
    assertSoulError(() => validateSoul(bad((d) => { d.format = 'other' })), 'BAD_FORMAT')
    assertSoulError(() => validateSoul(bad((d) => { delete d.format })), 'BAD_FORMAT')
    assertSoulError(() => validateSoul(bad((d) => { d.format_version = 2 })), 'UNSUPPORTED_VERSION')
    assertSoulError(() => validateSoul(bad((d) => { d.format_version = '1' })), 'UNSUPPORTED_VERSION')
    assertSoulError(() => validateSoul(bad((d) => { delete d.exported_at })), 'BAD_EXPORTED_AT')
    assertSoulError(() => validateSoul(bad((d) => { d.exported_at = 'not-a-date' })), 'BAD_EXPORTED_AT')
    assertSoulError(() => validateSoul(bad((d) => { d.plugin_version = 3 })), 'BAD_PLUGIN_VERSION')
    assertSoulError(() => validateSoul(bad((d) => { d.plugin_version = '  ' })), 'BAD_PLUGIN_VERSION')

    assertSoulError(() => validateSoul(bad((d) => { d.continuity = null })), 'BAD_CONTINUITY')
    assertSoulError(() => validateSoul(bad((d) => { d.continuity = [] })), 'BAD_CONTINUITY')
    assertSoulError(() => validateSoul(bad((d) => { d.continuity.base_persona = 5 })), 'BAD_CONTINUITY')
    assertSoulError(() => validateSoul(bad((d) => { d.continuity.current_state = null })), 'BAD_CONTINUITY')
    assertSoulError(() => validateSoul(bad((d) => { d.continuity.state_version = 0 })), 'BAD_CONTINUITY')
    assertSoulError(() => validateSoul(bad((d) => { d.continuity.state_version = 1.5 })), 'BAD_CONTINUITY')
    assertSoulError(() => validateSoul(bad((d) => { d.continuity.state_version = '7' })), 'BAD_CONTINUITY')
    assertSoulError(() => validateSoul(bad((d) => { d.continuity.updated_at = 'oops' })), 'BAD_CONTINUITY')

    assertSoulError(() => validateSoul(bad((d) => { d.records = {} })), 'BAD_RECORDS')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0] = null })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].id = '' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].id = '   ' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { delete d.records[0].summary })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].summary = '' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { delete d.records[0].status })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].status = 'deleted' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].status = 'recall_only' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].links = 'm-2' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].links = ['m-2', 1] })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].links = [''] })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].keywords = '番茄意面' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].keywords = ['ok', 2] })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].facets = [] })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].pinned = 'yes' })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[0].supersedes = 9 })), 'BAD_RECORD')
    assertSoulError(() => validateSoul(bad((d) => { d.records[1].id = 'm-1' })), 'DUPLICATE_ID')

    assertSoulError(() => validateSoul(bad((d) => { d.counts.records = 99 })), 'BAD_COUNTS')
    assertSoulError(() => validateSoul(bad((d) => { delete d.counts.records })), 'BAD_COUNTS')
    assertSoulError(() => validateSoul(bad((d) => { delete d.counts })), 'BAD_COUNTS')

    // 空记录集是合法的合法导出（空灵魂）。
    const emptyDoc = validateSoul(bad((d) => { d.records = []; d.counts = { records: 0 } }))
    assert.deepEqual(emptyDoc.records, [])
    assert.deepEqual(emptyDoc.counts, { records: 0, valid: 0, superseded: 0 })
  })
})

// ── 5. 原型污染与非 JSON 值 ──────────────────────────────────────────
await test('拒绝 __proto__/constructor/prototype 污染字段、非 JSON 值与循环引用', async () => {
  await withTemp(async (dir) => {
    const a = await buildSource(dir)
    const base = exportSoul(a, { now: EXPORT_NOW })

    // 顶层 __proto__（JSON.parse 会生成自有属性）。
    const topProto = '{"__proto__":{"polluted":true},"format":"dsh-companion-memory-soul"}'
    assertSoulError(() => parseSoul(topProto), 'FORBIDDEN_KEY')
    assert.equal({}.polluted, undefined)

    // 嵌套在 record 里的 constructor / prototype / __proto__。
    const json = JSON.stringify(base)
    const withConstructor = json.replace('"summary":"用户喜欢番茄意面"', '"summary":"用户喜欢番茄意面","constructor":{"x":1}')
    assert.notEqual(withConstructor, json)
    assertSoulError(() => parseSoul(withConstructor), 'FORBIDDEN_KEY')
    const withPrototype = json.replace('"summary":"用户喜欢番茄意面"', '"summary":"用户喜欢番茄意面","prototype":"x"')
    assertSoulError(() => parseSoul(withPrototype), 'FORBIDDEN_KEY')
    const withNestedProto = json.replace('"facets":{', '"facets":{"__proto__":{"x":1},')
    assertSoulError(() => parseSoul(withNestedProto), 'FORBIDDEN_KEY')
    assert.equal({}.x, undefined)

    // 通过对象传入带自有 __proto__ 键（JSON.parse 得到）也应被拒绝。
    const evil = JSON.parse(json)
    Object.defineProperty(evil.records[0], '__proto__', { value: { x: 1 }, enumerable: true, configurable: true, writable: true })
    assertSoulError(() => validateSoul(evil), 'FORBIDDEN_KEY')

    // 对象字面量 `__proto__` 会改原型 → 不是纯对象。
    const alteredProto = { ...base, records: base.records }
    Object.setPrototypeOf(alteredProto.records[0], { inherited: true })
    assertSoulError(() => validateSoul(alteredProto), 'BAD_STRUCTURE')

    // 不可 JSON 化的值。
    assertSoulError(() => validateSoul({ ...clone(base), records: [{ ...clone(base.records[0]), heat: Number.NaN }] }), 'BAD_STRUCTURE')
    assertSoulError(() => validateSoul({ ...clone(base), records: [{ ...clone(base.records[0]), heat: Infinity }] }), 'BAD_STRUCTURE')
    assertSoulError(() => validateSoul({ ...clone(base), extra: () => 1 }), 'BAD_STRUCTURE')
    assertSoulError(() => validateSoul({ ...clone(base), extra: 10n }), 'BAD_STRUCTURE')
    assertSoulError(() => validateSoul({ ...clone(base), extra: Symbol('x') }), 'BAD_STRUCTURE')
    assertSoulError(() => validateSoul({ ...clone(base), extra: new Date() }), 'BAD_STRUCTURE')
    assertSoulError(() => validateSoul({ ...clone(base), extra: new Map() }), 'BAD_STRUCTURE')
    assertSoulError(() => validateSoul({ ...clone(base), records: [{ ...clone(base.records[0]), links: [undefined] }] }), 'BAD_STRUCTURE')
    const circular = clone(base)
    circular.self = circular
    assertSoulError(() => validateSoul(circular), 'BAD_STRUCTURE')
    const circularRecord = clone(base)
    circularRecord.records[0].loop = circularRecord.records[0]
    assertSoulError(() => validateSoul(circularRecord), 'BAD_STRUCTURE')
  })
})

// ── 6. replace 跨目录往返 + 幂等 ─────────────────────────────────────
await test('replace 跨目录往返：连续性/关键词/links/superseded 历史全部保留，再导出关键字段一致', async () => {
  await withTemp(async (dirA) => {
    await withTemp(async (dirB) => {
      await withTemp(async (dirC) => {
        const a = await buildSource(dirA)
        const docA = exportSoul(a, { now: EXPORT_NOW })

        const b = new MemoryStore(dirB)
        await b.load()
        const result = await importSoul(b, docA, { mode: 'replace', confirm: true, reason: '迁移到新目录 B' })
        assert.equal(result.ok, true)
        assert.equal(result.mode, 'replace')
        assert.equal(result.saved, true)
        assert.deepEqual(result.counts, {
          records: 3,
          valid: 2,
          imported: 3,
          skipped: 0,
          superseded: 1,
          linksRemoved: 0,
          total: 3,
        })
        assert.deepEqual(result.conflicts, [])
        assert.deepEqual(result.skippedIds, [])
        assert.deepEqual(result.removedLinks, [])
        assert.equal(result.continuity.replaced, true)
        assert.equal(result.entity.state_version, 7)
        assert.equal(result.entity.updated_at, FIXED)

        // 内存状态。
        assert.deepEqual(b.list(), docA.records)
        assert.deepEqual(b.state.entity, docA.continuity)
        assert.equal(b.state.entity.state_version, 7)
        assert.equal(b.state.entity.base_persona, BASE_PERSONA)
        assert.equal(b.state.entity.current_state, CURRENT_STATE)
        assert.equal(b.get('m-2').status, 'superseded')
        assert.equal(b.get('m-2').superseded_by, 'm-1')
        assert.deepEqual(b.get('m-1').keywords, ['番茄意面', '苏州'])
        assert.deepEqual(b.get('m-1').links, ['m-2'])
        assert.deepEqual(b.get('m-3').links, ['m-1'])

        // 落盘并重新加载（新实例读同一目录）。
        const disk = JSON.parse(await readFile(path.join(dirB, 'records.json'), 'utf8'))
        assert.equal(disk.records.length, 3)
        const stateDisk = JSON.parse(await readFile(path.join(dirB, 'state.json'), 'utf8'))
        assert.equal(stateDisk.entity.state_version, 7)
        assert.equal(stateDisk.entity.base_persona, BASE_PERSONA)
        const reloaded = new MemoryStore(dirB)
        await reloaded.load()
        assert.deepEqual(reloaded.list(), docA.records)
        assert.deepEqual(reloaded.state.entity, docA.continuity)

        // 再导出（不同时间）→ 除 exported_at 外与原导出完全一致。
        const docB = exportSoul(reloaded, { now: '2030-01-01T00:00:00.000Z' })
        assert.deepEqual(soulCore(docB), soulCore(docA))
        assert.equal(docB.exported_at, '2030-01-01T00:00:00.000Z')

        // 第二跳：B → C，再次 replace，结果仍一致（幂等）。
        const c = new MemoryStore(dirC)
        await c.load()
        const resultC = await importSoul(c, serializeSoul(docB), {
          mode: 'replace',
          confirm: true,
          reason: '第二次迁移到 C',
        })
        assert.equal(resultC.counts.imported, 3)
        const docC = exportSoul(c, { now: '2031-01-01T00:00:00.000Z' })
        assert.deepEqual(soulCore(docC), soulCore(docA))
      })
    })
  })
})

// ── 7. replace 清空旧数据 ────────────────────────────────────────────
await test('replace 清空旧记录与旧实体（含导入空灵魂清空全部）', async () => {
  await withTemp(async (dirSource) => {
    await withTemp(async (dirTarget) => {
      const source = await buildSource(dirSource)
      const doc = exportSoul(source, { now: EXPORT_NOW })

      const target = new MemoryStore(dirTarget)
      await target.load()
      target.state.entity = {
        base_persona: '旧人格',
        current_state: '旧状态',
        state_version: 2,
        updated_at: FIXED,
      }
      await target.put(makeRecord('old-1', { summary: '只在本机的旧记忆', links: ['old-1'] }))
      await target.saveState()

      const result = await importSoul(target, doc, { mode: 'replace', confirm: true, reason: '用备份覆盖本机' })
      assert.equal(result.counts.total, 3)
      assert.equal(target.has('old-1'), false)
      assert.equal(target.size(), 3)
      assert.deepEqual(target.list().map((record) => record.id), ['m-1', 'm-2', 'm-3'])
      // 旧实体非空也照样被替换（replace 语义）。
      assert.equal(target.state.entity.base_persona, BASE_PERSONA)
      assert.equal(target.state.entity.current_state, CURRENT_STATE)
      assert.equal(target.state.entity.state_version, 7)
      assert.equal(target.state.entity.updated_at, FIXED)
      const reloaded = new MemoryStore(dirTarget)
      await reloaded.load()
      assert.equal(reloaded.has('old-1'), false)
      assert.deepEqual(reloaded.state.entity, doc.continuity)

      // 导入空灵魂（records=[]）→ 清空全部记录。
      const emptyDoc = validateSoul({ ...clone(doc), records: [], counts: { records: 0 } })
      const cleared = await importSoul(target, emptyDoc, { mode: 'replace', confirm: true, reason: '清空演练' })
      assert.equal(cleared.counts.total, 0)
      assert.equal(cleared.counts.imported, 0)
      assert.equal(target.size(), 0)
      assert.equal(target.has('m-1'), false)
      assert.deepEqual(target.state.entity, emptyDoc.continuity)
      const reloadedEmpty = new MemoryStore(dirTarget)
      await reloadedEmpty.load()
      assert.equal(reloadedEmpty.size(), 0)
      assert.deepEqual(reloadedEmpty.state.entity, emptyDoc.continuity)
    })
  })
})

// ── 8. replace 确认门槛 / 校验失败原子性 ─────────────────────────────
await test('replace 需要 confirm+reason；坏文档/坏模式/未加载 store 均不改动 store 与磁盘', async () => {
  await withTemp(async (dirSource) => {
    await withTemp(async (dirTarget) => {
      const source = await buildSource(dirSource)
      const doc = exportSoul(source, { now: EXPORT_NOW })

      const target = new MemoryStore(dirTarget)
      await target.load()
      target.state.entity = { base_persona: '本机人格', current_state: '', state_version: 2, updated_at: FIXED }
      await target.put(makeRecord('keep-1', { summary: '本机保留卡' }))
      await target.saveState()

      const beforeSummary = target.get('keep-1').summary
      const beforeEntity = clone(target.state.entity)
      const beforeRecordsFile = await readFile(path.join(dirTarget, 'records.json'), 'utf8')
      const beforeStateFile = await readFile(path.join(dirTarget, 'state.json'), 'utf8')
      const assertUntouched = async () => {
        assert.equal(target.get('keep-1').summary, beforeSummary)
        assert.equal(target.size(), 1)
        assert.deepEqual(target.state.entity, beforeEntity)
        assert.equal(await readFile(path.join(dirTarget, 'records.json'), 'utf8'), beforeRecordsFile)
        assert.equal(await readFile(path.join(dirTarget, 'state.json'), 'utf8'), beforeStateFile)
      }

      await assertRejectsSoulError(importSoul(target, doc, { mode: 'replace' }), 'CONFIRM_REQUIRED')
      await assertRejectsSoulError(importSoul(target, doc, { mode: 'replace', confirm: true }), 'CONFIRM_REQUIRED')
      await assertRejectsSoulError(importSoul(target, doc, { mode: 'replace', confirm: true, reason: '   ' }), 'CONFIRM_REQUIRED')
      await assertRejectsSoulError(importSoul(target, doc, { mode: 'replace', reason: '缺 confirm' }), 'CONFIRM_REQUIRED')
      await assertRejectsSoulError(importSoul(target, doc, { confirm: true, reason: '缺 mode' }), 'BAD_MODE')
      await assertRejectsSoulError(importSoul(target, doc, { mode: 'overwrite' }), 'BAD_MODE')
      await assertRejectsSoulError(importSoul(target, doc, null), 'BAD_OPTIONS')
      await assertUntouched()

      // 校验失败：重复 id（counts 仍为 3，但 DUPLICATE_ID 先触发）→ store 与文件都不变。
      const badDoc = clone(doc)
      badDoc.records[1].id = 'm-1'
      await assertRejectsSoulError(
        importSoul(target, badDoc, { mode: 'replace', confirm: true, reason: '坏备份' }),
        'DUPLICATE_ID',
      )
      await assertUntouched()

      // merge 模式同样在整份校验通过前不半导入：第二条记录坏了，第一条新记录也不能进 store。
      const badMerge = clone(doc)
      badMerge.records[1].status = 'deleted'
      await assertRejectsSoulError(importSoul(target, badMerge, { mode: 'merge' }), 'BAD_RECORD')
      assert.equal(target.has('m-1'), false)
      assert.equal(target.has('m-3'), false)
      await assertUntouched()

      // 未加载的 store 拒绝（避免把空 store 写盘覆盖真实数据）。
      const unloaded = new MemoryStore(path.join(dirTarget, 'unused-subdir'))
      await assertRejectsSoulError(importSoul(unloaded, doc, { mode: 'merge' }), 'STORE_NOT_LOADED')
      await assertRejectsSoulError(importSoul(unloaded, doc, { mode: 'replace', confirm: true, reason: 'x' }), 'STORE_NOT_LOADED')
      assert.equal(unloaded.loaded, false)
      assertSoulError(() => exportSoul(unloaded), 'STORE_NOT_LOADED')
      assertSoulError(() => exportSoul({}), 'BAD_STORE')
      assertSoulError(() => exportSoul(null), 'BAD_STORE')
      await assertRejectsSoulError(importSoul({ records: new Map(), state: {}, loaded: true }, doc, { mode: 'merge' }), 'BAD_STORE')
      await assertRejectsSoulError(importSoul(null, doc, { mode: 'merge' }), 'BAD_STORE')

      // 导出时遇到损坏的 store 记录也明确报错。
      target.records.set('broken', { id: 'broken', status: 'valid', summary: '' })
      assertSoulError(() => exportSoul(target), 'BAD_RECORD')
      target.records.delete('broken')
    })
  })
})

// ── 9. merge 冲突与实体补齐 ──────────────────────────────────────────
await test('merge：相同 id 保留本机并报告冲突；空实体字段补齐、非空不覆盖', async () => {
  await withTemp(async (dirSource) => {
    const source = await buildSource(dirSource)
    const doc = exportSoul(source, { now: EXPORT_NOW })

    // 9a. 本机已有 m-1（不同内容）与 m-old；实体 base 非空、state 为空。
    await withTemp(async (dirTarget) => {
      const target = new MemoryStore(dirTarget)
      await target.load()
      target.state.entity = { base_persona: '本机人格', current_state: '', state_version: 3, updated_at: FIXED }
      await target.put(makeRecord('m-1', { summary: '本机已有版本（不应被覆盖）', links: ['m-old'] }))
      await target.put(makeRecord('m-old', { summary: '只在本机的旧记忆', links: ['m-1'] }))
      await target.saveState()

      const result = await importSoul(target, doc, { mode: 'merge', now: FIXED2 })
      assert.equal(result.ok, true)
      assert.equal(result.mode, 'merge')
      assert.equal(result.counts.records, 3)
      assert.equal(result.counts.imported, 2)
      assert.equal(result.counts.skipped, 1)
      assert.equal(result.counts.total, 4)
      assert.equal(result.counts.valid, 3)
      assert.equal(result.counts.superseded, 1)
      assert.equal(result.counts.linksRemoved, 0)
      assert.deepEqual(result.conflicts, [{ id: 'm-1', reason: 'id_exists' }])
      assert.deepEqual(result.skippedIds, ['m-1'])
      assert.equal(result.continuity.replaced, false)
      assert.equal(result.continuity.adopted, false)
      assert.deepEqual(result.continuity.filled, ['current_state'])

      // 冲突 id 不覆盖。
      assert.equal(target.get('m-1').summary, '本机已有版本（不应被覆盖）')
      assert.deepEqual(target.get('m-1').links, ['m-old'])
      // 本机独有的记录仍在。
      assert.equal(target.get('m-old').summary, '只在本机的旧记忆')
      // 新 id 加入，superseded 历史卡与 links 完整。
      assert.equal(target.has('m-2'), true)
      assert.equal(target.get('m-2').status, 'superseded')
      assert.equal(target.get('m-2').superseded_by, 'm-1')
      assert.deepEqual(target.get('m-2').links, ['m-1'])
      assert.equal(target.has('m-3'), true)
      assert.deepEqual(target.get('m-3').links, ['m-1'])
      assert.deepEqual(target.get('m-1').keywords, ['番茄意面', '苏州'])

      // 实体：base 非空保留；current_state 空 → 用导入值补；补了字段 → state_version 提升、updated_at=now。
      assert.equal(target.state.entity.base_persona, '本机人格')
      assert.equal(target.state.entity.current_state, CURRENT_STATE)
      assert.equal(target.state.entity.state_version, Math.max(3, 7) + 1)
      assert.equal(target.state.entity.updated_at, FIXED2)
      assert.equal(result.entity.state_version, 8)

      // 落盘可重载。
      const reloaded = new MemoryStore(dirTarget)
      await reloaded.load()
      assert.equal(reloaded.size(), 4)
      assert.equal(reloaded.get('m-1').summary, '本机已有版本（不应被覆盖）')
      assert.equal(reloaded.state.entity.base_persona, '本机人格')
      assert.equal(reloaded.state.entity.current_state, CURRENT_STATE)
      assert.equal(reloaded.state.entity.state_version, 8)
    })

    // 9b. 空实体 store：整份采用导入连续性（含 state_version 与 updated_at）。
    await withTemp(async (dirTarget) => {
      const target = new MemoryStore(dirTarget)
      await target.load()
      assert.equal(target.state.entity.base_persona, '')
      assert.equal(target.state.entity.current_state, '')
      const result = await importSoul(target, doc, { mode: 'merge', now: FIXED2 })
      assert.equal(result.counts.imported, 3)
      assert.equal(result.counts.skipped, 0)
      assert.equal(result.continuity.adopted, true)
      assert.deepEqual(result.continuity.filled, ['base_persona', 'current_state'])
      assert.deepEqual(target.state.entity, doc.continuity)
      assert.equal(target.state.entity.state_version, 7)
      assert.equal(target.state.entity.updated_at, FIXED)
      assert.deepEqual(target.list().map((record) => record.id), ['m-1', 'm-2', 'm-3'])
    })

    // 9c. 实体字段都非空：不补齐、不覆盖、不升版本。
    await withTemp(async (dirTarget) => {
      const target = new MemoryStore(dirTarget)
      await target.load()
      target.state.entity = { base_persona: '本机人格', current_state: '本机状态', state_version: 5, updated_at: FIXED }
      await target.saveState()
      const result = await importSoul(target, doc, { mode: 'merge', now: FIXED2 })
      assert.equal(result.counts.imported, 3)
      assert.equal(result.continuity.adopted, false)
      assert.deepEqual(result.continuity.filled, [])
      assert.equal(target.state.entity.base_persona, '本机人格')
      assert.equal(target.state.entity.current_state, '本机状态')
      assert.equal(target.state.entity.state_version, 5)
      assert.equal(target.state.entity.updated_at, FIXED)
    })
  })
})

// ── 10. merge 幂等 ───────────────────────────────────────────────────
await test('merge 幂等：同一份文档第二次导入全部 skipped，store 内容与实体不变', async () => {
  await withTemp(async (dirSource) => {
    const source = await buildSource(dirSource)
    const doc = exportSoul(source, { now: EXPORT_NOW })

    await withTemp(async (dirTarget) => {
      const target = new MemoryStore(dirTarget)
      await target.load()
      const first = await importSoul(target, doc, { mode: 'merge', now: FIXED2 })
      assert.equal(first.counts.imported, 3)
      assert.equal(first.counts.skipped, 0)

      const listAfterFirst = JSON.stringify(target.list().sort((x, y) => (x.id < y.id ? -1 : 1)))
      const entityAfterFirst = clone(target.state.entity)
      const second = await importSoul(target, doc, { mode: 'merge', now: '2027-01-01T00:00:00.000Z' })
      assert.equal(second.counts.imported, 0)
      assert.equal(second.counts.skipped, 3)
      assert.equal(second.counts.total, 3)
      assert.deepEqual(second.conflicts.map((item) => item.id), ['m-1', 'm-2', 'm-3'])
      assert.deepEqual(second.skippedIds, ['m-1', 'm-2', 'm-3'])
      assert.deepEqual(second.removedLinks, [])
      assert.deepEqual(second.continuity.filled, [])
      assert.equal(JSON.stringify(target.list().sort((x, y) => (x.id < y.id ? -1 : 1))), listAfterFirst)
      assert.deepEqual(target.state.entity, entityAfterFirst)
      assert.equal(target.size(), 3)

      // 与 replace 导入同一文档的最终 store 内容一致。
      await withTemp(async (dirOther) => {
        const other = new MemoryStore(dirOther)
        await other.load()
        await importSoul(other, doc, { mode: 'replace', confirm: true, reason: '对照' })
        assert.deepEqual(other.list(), target.list())
        assert.deepEqual(other.state.entity, target.state.entity)
      })
    })
  })
})

// ── 11. 悬空 links 清理 ──────────────────────────────────────────────
await test('悬空 links 清理：replace/merge 都只保留指向最终存在 id 的链接，并报告 removedLinks', async () => {
  // 11a. replace：导入文档内部含悬空链接与重复链接。
  await withTemp(async (dirDoc) => {
    await withTemp(async (dirTarget) => {
      const maker = new MemoryStore(dirDoc)
      await maker.load()
      maker.state.entity = { base_persona: 'P', current_state: 'S', state_version: 2, updated_at: FIXED }
      await maker.put(makeRecord('l-a', { summary: 'A', keywords: ['a'], links: ['l-b', 'ghost-1', 'l-b'] }))
      await maker.put(makeRecord('l-b', { summary: 'B', keywords: ['b'], links: ['l-a'] }))
      await maker.put(makeRecord('l-c', { summary: 'C', keywords: ['c'], links: ['ghost-2'] }))
      await maker.put(makeRecord('l-d', { summary: 'D', keywords: ['d'], links: ['l-c', 'l-c'] }))
      await maker.saveState()
      const doc = exportSoul(maker, { now: EXPORT_NOW })

      const target = new MemoryStore(dirTarget)
      await target.load()
      const result = await importSoul(target, doc, { mode: 'replace', confirm: true, reason: '链接清理测试' })
      assert.equal(result.counts.linksRemoved, 2)
      assert.deepEqual(result.removedLinks, [
        { record_id: 'l-a', link_id: 'ghost-1' },
        { record_id: 'l-c', link_id: 'ghost-2' },
      ])
      assert.deepEqual(target.get('l-a').links, ['l-b', 'l-b'])
      assert.deepEqual(target.get('l-b').links, ['l-a'])
      assert.deepEqual(target.get('l-c').links, [])
      assert.deepEqual(target.get('l-d').links, ['l-c', 'l-c'])
      // 清理已落盘。
      const reloaded = new MemoryStore(dirTarget)
      await reloaded.load()
      assert.deepEqual(reloaded.get('l-a').links, ['l-b', 'l-b'])
      assert.deepEqual(reloaded.get('l-c').links, [])
      // 再导出不含悬空 id。
      const docAfter = exportSoul(reloaded, { now: EXPORT_NOW })
      const allLinks = docAfter.records.flatMap((record) => record.links)
      assert.equal(allLinks.includes('ghost-1'), false)
      assert.equal(allLinks.includes('ghost-2'), false)
    })
  })

  // 11b. merge：本机已有记录上的悬空 link 也被清理；导入新卡指向本机卡保留。
  await withTemp(async (dirDoc) => {
    await withTemp(async (dirTarget) => {
      const maker = new MemoryStore(dirDoc)
      await maker.load()
      maker.state.entity = { base_persona: 'P2', current_state: 'S2', state_version: 2, updated_at: FIXED }
      await maker.put(makeRecord('n-1', { summary: '新卡', links: ['e-1', 'ghost-n'], keywords: ['n'] }))
      await maker.saveState()
      const doc = exportSoul(maker, { now: EXPORT_NOW })

      const target = new MemoryStore(dirTarget)
      await target.load()
      target.state.entity = { base_persona: '本机', current_state: '本机状态', state_version: 9, updated_at: FIXED }
      await target.put(makeRecord('e-1', { summary: '本机卡', keywords: ['e'], links: ['ghost-e', 'e-1'] }))
      await target.saveState()

      const result = await importSoul(target, doc, { mode: 'merge' })
      assert.equal(result.counts.imported, 1)
      assert.equal(result.counts.linksRemoved, 2)
      assert.deepEqual(result.removedLinks, [
        { record_id: 'e-1', link_id: 'ghost-e' },
        { record_id: 'n-1', link_id: 'ghost-n' },
      ])
      // 自链接 e-1 仍存在，所以保留；ghost-e 被移除。
      assert.deepEqual(target.get('e-1').links, ['e-1'])
      assert.deepEqual(target.get('e-1').keywords, ['e'])
      // 新卡指向本机卡保留，悬空被移除。
      assert.deepEqual(target.get('n-1').links, ['e-1'])
      // 实体非空且导入值不同 → 不覆盖、不升版本。
      assert.equal(target.state.entity.base_persona, '本机')
      assert.equal(target.state.entity.current_state, '本机状态')
      assert.equal(target.state.entity.state_version, 9)
      // 二次 merge 幂等：没有新导入，links 已干净。
      const second = await importSoul(target, doc, { mode: 'merge' })
      assert.equal(second.counts.imported, 0)
      assert.equal(second.counts.skipped, 1)
      assert.equal(second.counts.linksRemoved, 0)
      assert.equal(target.get('e-1').links.length, 1)
    })
  })
})

// ── 12. 保存失败回滚 ─────────────────────────────────────────────────
await test('写盘失败：importSoul 抛 SAVE_FAILED，内存与磁盘保持导入前状态', async () => {
  await withTemp(async (dirSource) => {
    const source = await buildSource(dirSource)
    const doc = exportSoul(source, { now: EXPORT_NOW })
    await withTemp(async (dirTarget) => {
      const target = new MemoryStore(dirTarget)
      await target.load()
      target.state.entity = { base_persona: '回滚人格', current_state: '', state_version: 4, updated_at: FIXED }
      await target.put(makeRecord('old-1', { summary: '回滚前的本机记录', links: ['old-1'] }))
      await target.saveState()
      const beforeRecords = JSON.stringify(target.list())
      const beforeEntity = clone(target.state.entity)

      const realSaveState = target.saveState.bind(target)
      let failOnce = true
      target.saveState = async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('模拟磁盘写入失败')
        }
        return realSaveState()
      }
      await assertRejectsSoulError(
        importSoul(target, doc, { mode: 'replace', confirm: true, reason: '故障演练' }),
        'SAVE_FAILED',
      )
      target.saveState = realSaveState

      // 内存回滚。
      assert.equal(target.size(), 1)
      assert.equal(target.has('old-1'), true)
      assert.equal(target.has('m-1'), false)
      assert.equal(JSON.stringify(target.list()), beforeRecords)
      assert.deepEqual(target.state.entity, beforeEntity)

      // 磁盘回滚：旧记录与旧实体可重载，没有半导入。
      const reloaded = new MemoryStore(dirTarget)
      await reloaded.load()
      assert.equal(reloaded.size(), 1)
      assert.equal(reloaded.get('old-1').summary, '回滚前的本机记录')
      assert.deepEqual(reloaded.state.entity, beforeEntity)
      assert.equal(reloaded.has('m-1'), false)
    })
  })
})

console.log('')
console.log(`transfer 测试结果：${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) {
  console.log('失败用例：')
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.error && failure.error.message}`)
  process.exitCode = 1
} else {
  console.log('全部通过 ✅')
}
