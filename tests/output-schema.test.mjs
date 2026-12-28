/**
 * 输出 Schema 契约测试：真实执行全部 memory_* 工具，用各工具注册时的 output.schema 校验返回 JSON。
 *
 * 背景：DSH 会按工具 OUTPUT_SCHEMA 校验返回 JSON；此前 memory_recall 未降级时返回
 * degraded:null 触发 "value.degraded must be a string"，memory_remember 未提供
 * confidence/importance 时返回 null 也有同样隐患。本测试防止这类输出契约退化：
 *   - 每个 memory_* 工具（remember / extract / recall / forget / continuity / archive /
 *     export / import / status / checkup / recap）都真实执行并校验；
 *   - 未提供可选字段时字段省略（不能是 null）；真实降级时 degraded 是字符串；
 *   - not_found / ambiguous / matched、错误路径、上游字符串 error 的规范化；
 *   - 返回值可 JSON.stringify，且 output.render 的文本块可 JSON.parse 后仍符合 schema。
 *
 * 运行：node tests/output-schema.test.mjs
 * 全部使用临时目录与合成数据，不读取真实用户记忆，不访问网络，不依赖外部包。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { ArchiveIndex } from '../lib/archive-index.js'
import { reclassifySystemContextInArchive } from '../lib/archive-maintenance.js'
import { resolveConfig } from '../lib/engine.js'
import { MemoryStore } from '../lib/store.js'
import { createStyleProfileService } from '../lib/style-profile.js'
import { registerMemoryTools } from '../lib/tools.js'
import { VectorIndex } from '../lib/vector-index.js'

const ISO = '2026-12-20T10:00:00.000Z'

const EXPECTED_TOOLS = [
  'memory_remember',
  'memory_extract',
  'memory_recall',
  'memory_forget',
  'memory_continuity',
  'memory_archive',
  'memory_export',
  'memory_import',
  'memory_status',
  'memory_checkup',
  'memory_recap',
  'memory_style',
  'memory_feedback',
  'memory_dashboard',
]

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

// ---------------------------------------------------------------------------
// 轻量 JSON Schema 校验器：只实现 OUTPUT_SCHEMA 实际用到的子集，
// 报错文案与 DSH 对齐（"value.<字段> must be a <类型>"），不引入外部依赖。
// 未声明 additionalProperties:false 时忽略 schema 未声明的额外字段。
// ---------------------------------------------------------------------------
const TYPE_CHECKS = {
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: (value) => Array.isArray(value),
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
}

const TYPE_ARTICLES = { object: 'an', array: 'an', integer: 'an', string: 'a', number: 'a', boolean: 'a', null: '' }

function describeValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  return typeof value
}

function validateSchema(schema, value, at = 'value', errors = []) {
  if (!schema || typeof schema !== 'object') return errors
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const ok = types.some((type) => (TYPE_CHECKS[type] ? TYPE_CHECKS[type](value) : true))
    if (!ok) {
      const label =
        types.length > 1
          ? `one of ${types.join(' / ')}`
          : `${TYPE_ARTICLES[types[0]] ?? 'a'} ${types[0]}`.trim()
      errors.push(`${at} must be ${label}（实际 ${describeValue(value)}）`)
      return errors
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${at} must be one of ${schema.enum.join(', ')}`)
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push(`${at}.${key} is required`)
      }
    }
    if (schema.properties) {
      for (const [key, child] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          validateSchema(child, value[key], `${at}.${key}`, errors)
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!schema.properties || !Object.prototype.hasOwnProperty.call(schema.properties, key)) {
          errors.push(`${at}.${key} is not allowed`)
        }
      }
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => validateSchema(schema.items, item, `${at}[${index}]`, errors))
  }
  return errors
}

// ---------------------------------------------------------------------------
// 测试脚手架：临时目录 + 真实 MemoryStore + 真实 registerMemoryTools + fake ctx
// ---------------------------------------------------------------------------
function fakeToolCtx() {
  const tools = new Map()
  return {
    tools,
    ctx: {
      effect(fn) {
        fn()
      },
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => {}
        },
      },
    },
  }
}

async function withTemp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-schema-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

/**
 * 与 index.js 的 archiveApi 同形的测试替身：
 * - stats 读真实归档文件；
 * - backfill / purge 在缺参时返回与 index.js 相同的「字符串 error」结果，
 *   用来验证工具层把上游字符串 error 规范成 { code, message } 对象（schema 要求 error 是 object）。
 * extract 默认不接入（null），需要时由 options.extract 注入。
 */
async function createHarness(root, options = {}) {
  const store = new MemoryStore(path.join(root, 'store'))
  await store.load()
  const config = resolveConfig(options.config ?? {})
  const archiveIndex = new ArchiveIndex(config.archiveIndex)
  const recallState = { at: 0, cue: '', status: 'not_run', tokens: 0, degraded: null, items: [] }
  const styleService =
    options.style === false
      ? null
      : createStyleProfileService({
          dataDir: path.join(root, 'store'),
          archivePath: store.archivePath,
          config: options.styleConfig ? { ...config.styleProfile, ...options.styleConfig } : config.styleProfile,
        })
  if (styleService) await styleService.load()
  const archiveApi =
    options.archive === false
      ? null
      : {
          stats: () => store.archiveStats(),
          backfill: async () => ({ ok: false, error: 'sessionQuery 服务不可用，无法回填历史会话。' }),
          purge: async (args = {}) => {
            if (!args.all && !args.session_id && !args.before) {
              return { ok: false, error: 'purge 需要 session_id、before 或 all 之一。' }
            }
            const removed = await store.purgeArchiveWhere((entry) => {
              if (args.all) return true
              if (args.session_id && String(entry.session_id ?? '') === args.session_id) return true
              if (args.before && typeof entry.at === 'string' && entry.at < args.before) return true
              return false
            })
            return { ok: true, removed, note: '测试用归档清理完成。' }
          },
          reclassifySystemContext: async (options = {}) =>
            reclassifySystemContextInArchive(store.archivePath, { apply: options.apply === true }),
        }
  const { ctx, tools } = fakeToolCtx()
  registerMemoryTools(ctx, {
    store,
    // registerConfig 仅用于故障注入测试（让 runCheckup 走内部异常路径）；正常情况用真实配置。
    config: options.registerConfig ?? config,
    runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
    recallState,
    archive: archiveApi,
    archiveIndex,
    vectorIndex: options.vectorIndex ?? null,
    extract: typeof options.extract === 'function' ? options.extract : null,
    style: styleService,
  })
  return { root, store, config, ctx, tools, recallState, archiveIndex, style: styleService }
}

async function withHarness(options, fn) {
  if (typeof options === 'function') {
    fn = options
    options = {}
  }
  return withTemp(async (root) => {
    const harness = await createHarness(root, options)
    return fn(harness)
  })
}

/** 递归收集不能无损经过 JSON 往返的值。 */
function collectNonLossless(value, at, errors, seen = new Set()) {
  if (value === null) return
  const kind = typeof value
  if (kind === 'undefined') {
    errors.push(`${at} 是 undefined`)
    return
  }
  if (kind === 'number') {
    if (!Number.isFinite(value)) errors.push(`${at} 不是有限数（${String(value)}）`)
    return
  }
  if (kind === 'function' || kind === 'symbol' || kind === 'bigint') {
    errors.push(`${at} 是 ${kind}`)
    return
  }
  if (kind !== 'object') return
  if (seen.has(value)) {
    errors.push(`${at} 存在循环引用`)
    return
  }
  seen.add(value)
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) errors.push(`${at}[${index}] 是稀疏空位`)
      else collectNonLossless(value[index], `${at}[${index}]`, errors, seen)
    }
  } else {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      errors.push(`${at} 不是普通对象（${Object.prototype.toString.call(value)}）`)
      return
    }
    for (const [key, item] of Object.entries(value)) collectNonLossless(item, `${at}.${key}`, errors, seen)
  }
  seen.delete(value)
}

/**
 * 校验一次工具返回值：
 * 1) 原始结果按 output.schema 校验（含 null/NaN 等 JSON 之外的隐患）；
 * 2) JSON.stringify 成功，且往返后的 JSON 仍符合 schema；
 * 3) output.render 返回 text 块，块内 JSON.parse 后仍符合 schema，并与直接序列化一致。
 */
function assertOutputContract(definition, args, value, label) {
  const output = definition.output
  assert.ok(output && output.schema && typeof output.schema === 'object', `${label}: 缺少 output.schema`)
  // DSH 还要求返回值是“无损 JSON”：原始对象里不能藏 undefined / NaN / Infinity / 函数等
  // 会被 JSON.stringify 静默丢弃或改写的值（只在候选等未声明子结构里也成立）。
  const losslessErrors = []
  collectNonLossless(value, 'value', losslessErrors)
  assert.deepEqual(losslessErrors, [], `${label}: 返回值不是无损 JSON：${losslessErrors.join('；')}`)
  const rawErrors = validateSchema(output.schema, value, 'value')
  assert.deepEqual(rawErrors, [], `${label}: 返回值不符合 output.schema：${rawErrors.join('；')}`)

  let text
  try {
    text = JSON.stringify(value)
  } catch (error) {
    assert.fail(`${label}: 返回值无法 JSON 序列化：${error && error.message ? error.message : String(error)}`)
  }
  assert.equal(typeof text, 'string', `${label}: JSON.stringify 应返回字符串`)
  const parsed = JSON.parse(text)
  const roundtripErrors = validateSchema(output.schema, parsed, 'value')
  assert.deepEqual(roundtripErrors, [], `${label}: JSON 往返后不符合 output.schema：${roundtripErrors.join('；')}`)

  if (typeof output.render === 'function') {
    const blocks = output.render(args, value)
    assert.ok(Array.isArray(blocks) && blocks.length > 0, `${label}: output.render 应返回非空文本块数组`)
    for (const block of blocks) {
      assert.equal(block && block.type, 'text', `${label}: output.render 只能返回 text 块`)
      assert.equal(typeof block.text, 'string', `${label}: output.render 的 text 必须是字符串`)
      const rendered = JSON.parse(block.text)
      const renderErrors = validateSchema(output.schema, rendered, 'value')
      assert.deepEqual(renderErrors, [], `${label}: render 文本不符合 output.schema：${renderErrors.join('；')}`)
      assert.deepEqual(rendered, parsed, `${label}: render 文本与 JSON.stringify 结果不一致`)
    }
  }
}

async function call(harness, name, args = {}, label = name) {
  const definition = harness.tools.get(name)
  assert.ok(definition, `工具 ${name} 未注册`)
  let value
  try {
    value = await definition.execute({ ...args })
  } catch (error) {
    assert.fail(`${label}: execute 抛出异常（工具应返回 fail 对象）：${error && error.message ? error.message : String(error)}`)
  }
  assertOutputContract(definition, args, value, label)
  return value
}

function cardRecord(id, factKey, summary, links) {
  return {
    id,
    owner_id: 'local-user',
    scope_id: 'companion',
    fact_key: factKey,
    topic_id: 'topic',
    summary,
    source_refs: [{ event_id: `e-${id}`, excerpt: '合成原话。' }],
    created_at: ISO,
    last_user_mention_at: ISO,
    mention_events: [],
    ongoing_until: null,
    pinned: false,
    recall_only: false,
    tier: 'hot',
    stage: 'detail',
    status: 'valid',
    supersedes: null,
    keywords: [],
    links,
    facets: {
      types: ['fact'],
      occurred_time: { start: null, end: null, precision: 'unknown' },
      places: [],
      people: [],
      objects: [],
      topics: [],
    },
  }
}

// ===========================================================================
console.log('校验器自检与注册契约')
// ===========================================================================

await test('轻量校验器能复现 DSH 的 value.<字段> must be a <类型> 报错（null 违反 string/number）', () => {
  const schema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      degraded: { type: 'string' },
      confidence: { type: 'number' },
      error: { type: 'object' },
      bytes: { type: 'integer' },
    },
  }
  assert.deepEqual(
    validateSchema(schema, { ok: true, degraded: 'archive_index_max_entries', confidence: 0.5, error: { code: 'x', message: 'y' }, bytes: 1 }),
    [],
  )
  assert.ok(
    validateSchema(schema, { degraded: null }).some((message) => message.includes('value.degraded must be a string')),
    'degraded:null 必须报 value.degraded must be a string',
  )
  assert.ok(
    validateSchema(schema, { confidence: null }).some((message) => message.includes('value.confidence must be a number')),
    'confidence:null 必须报 value.confidence must be a number',
  )
  assert.ok(
    validateSchema(schema, { error: 'boom' }).some((message) => message.includes('value.error must be an object')),
    'error:string 必须报 value.error must be an object',
  )
  assert.ok(
    validateSchema(schema, { bytes: 1.5 }).some((message) => message.includes('value.bytes must be an integer')),
    'bytes:1.5 必须报 value.bytes must be an integer',
  )
  // schema 未声明 additionalProperties:false 时，额外字段（如 created/heat/channels）与 DSH 一样放行。
  assert.deepEqual(validateSchema(schema, { ok: true, created: true, channels: { cards: {} } }), [])
})

await test('无损 JSON 校验能识别隐藏的 undefined / NaN', () => {
  const errors = []
  collectNonLossless({ ok: true, candidates: [{ confidence: undefined, importance: Number.NaN }] }, 'value', errors)
  assert.ok(errors.some((message) => message.includes('confidence 是 undefined')))
  assert.ok(errors.some((message) => message.includes('importance 不是有限数')))
  const cleanErrors = []
  collectNonLossless({ ok: true, list: [1, 'a', null, { x: 0.5 }] }, 'value', cleanErrors)
  assert.deepEqual(cleanErrors, [])
})

await test('全部 14 个 memory_* 工具注册，output.schema 关键类型声明不被放宽', async () => {
  await withHarness({}, async (harness) => {
    assert.deepEqual([...harness.tools.keys()].sort(), [...EXPECTED_TOOLS].sort())
    for (const [name, definition] of harness.tools) {
      assert.ok(definition.output && definition.output.schema && typeof definition.output.schema === 'object', `${name} 缺少 output.schema`)
      assert.equal(definition.output.schema.type, 'object', `${name} 的输出 schema 顶层必须是 object`)
      assert.equal(typeof definition.output.render, 'function', `${name} 缺少 output.render`)
      assert.equal(typeof definition.execute, 'function', `${name} 缺少 execute`)
    }
    const schema = harness.tools.get('memory_recall').output.schema
    assert.equal(schema.properties.degraded.type, 'string', 'degraded 必须是可选 string（未降级时省略，不能放宽成 nullable）')
    assert.equal(schema.properties.error.type, 'object', 'error 必须声明为 object（上游字符串 error 应在工具层规范化）')
    assert.equal(schema.properties.confidence.type, 'number')
    assert.equal(schema.properties.importance.type, 'number')
    assert.equal(Object.hasOwn(schema, 'required'), false, '输出 schema 不应把可选字段设为必填')
  })
})

// ===========================================================================
console.log('写入与召回')
// ===========================================================================

await test('memory_remember：未提供 confidence/importance 时字段省略，输出符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const result = await call(
      harness,
      'memory_remember',
      {
        summary: '老大喜欢在阳台种蓝莓。',
        source_excerpt: '老大：我在阳台种了蓝莓。',
        keywords: ['蓝莓', '阳台'],
        objects: ['蓝莓'],
        places: ['阳台'],
      },
      'memory_remember(省略可选分数)',
    )
    assert.equal(result.ok, true)
    assert.equal(Object.hasOwn(result, 'confidence'), false, '未提供 confidence 时不应输出该字段')
    assert.equal(Object.hasOwn(result, 'importance'), false, '未提供 importance 时不应输出该字段')
    assert.equal(typeof result.id, 'string')
    assert.equal(typeof result.tier, 'string')
    assert.equal(result.recordStatus, 'valid')
  })
})

await test('memory_remember：提供 confidence/importance 与维度时输出数字并通过 schema', async () => {
  await withHarness({}, async (harness) => {
    const result = await call(
      harness,
      'memory_remember',
      {
        summary: '老大周末去海边拍胶片相机。',
        source_excerpt: '老大：周末去海边拍胶片相机。',
        memory_type: 'episodic',
        confidence: 0.42,
        importance: 0.8,
        types: ['experience'],
        keywords: ['海边', '相机'],
        places: ['海边'],
        objects: ['相机'],
        occurred_start: '2026-12-20',
        occurred_precision: 'day',
      },
      'memory_remember(带可选分数)',
    )
    assert.equal(result.ok, true)
    assert.equal(result.confidence, 0.42)
    assert.equal(result.importance, 0.8)
    assert.equal(result.memoryType, 'episodic')
    assert.equal(harness.store.get(result.id).memory_type, 'episodic')
  })
})

await test('memory_remember：错误路径返回 error 对象并通过 schema', async () => {
  await withHarness({}, async (harness) => {
    const cases = [
      [{ summary: '   ' }, 'invalid_summary'],
      [{ summary: '有效摘要', confidence: 2, source_excerpt: '原话' }, 'invalid_score'],
      [{ summary: '有效摘要', confidence: '0.5', source_excerpt: '原话' }, 'invalid_score'],
      [{ summary: '有效摘要', source_excerpt: '原话', memory_type: 'bogus' }, 'invalid_memory_type'],
      [{ summary: '没有出处的摘要' }, 'missing_source'],
    ]
    for (const [args, code] of cases) {
      const result = await call(harness, 'memory_remember', args, `memory_remember(${code})`)
      assert.equal(result.ok, false)
      assert.equal(result.error.code, code)
      assert.equal(typeof result.error.message, 'string')
    }
    assert.equal(harness.store.size(), 0, '错误路径不应写入记忆卡')
  })
})

await test('memory_recall：matched 路径省略 degraded，字段与 JSON 符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const card = await call(harness, 'memory_remember', {
      summary: '老大喜欢在阳台种蓝莓。',
      source_excerpt: '老大：我在阳台种了蓝莓。',
      keywords: ['蓝莓', '阳台'],
      objects: ['蓝莓'],
      places: ['阳台'],
      topics: ['种花'],
    })
    await call(harness, 'memory_remember', {
      summary: '周末去海边拍相机照片。',
      source_excerpt: '老大：周末去海边拍照。',
      keywords: ['海边', '相机'],
      objects: ['相机'],
      places: ['海边'],
    })
    const result = await call(harness, 'memory_recall', { cue: '蓝莓阳台' }, 'memory_recall(matched)')
    assert.equal(result.ok, true)
    assert.equal(result.status, 'matched')
    assert.ok(result.items.length > 0)
    assert.equal(result.items[0].id, card.id)
    assert.equal(Object.hasOwn(result, 'degraded'), false, '未降级时应省略 degraded 字段')
    assert.equal(harness.recallState.degraded, null)
  })
})

await test('memory_recall：ambiguous 路径返回多条候选并符合 schema', async () => {
  await withHarness({ config: { selection: { maxRecalledItemsPerRequest: 1 } } }, async (harness) => {
    const seed = {
      summary: '老大喜欢在阳台种蓝莓。',
      source_excerpt: '老大：我在阳台种了蓝莓。',
      keywords: ['蓝莓', '阳台'],
      objects: ['蓝莓'],
      places: ['阳台'],
      topics: ['种花'],
      types: ['fact'],
    }
    await call(harness, 'memory_remember', seed, 'memory_remember(ambiguous-1)')
    await call(harness, 'memory_remember', seed, 'memory_remember(ambiguous-2)')
    assert.equal(harness.store.size(), 2)
    const result = await call(harness, 'memory_recall', { cue: '蓝莓阳台' }, 'memory_recall(ambiguous)')
    assert.equal(result.ok, true)
    assert.equal(result.status, 'ambiguous')
    assert.equal(result.items.length, 1)
    assert.ok(result.candidates.length > 1, 'ambiguous 应保留多条候选')
    assert.equal(Object.hasOwn(result, 'degraded'), false, '未降级时应省略 degraded 字段')
  })
})

await test('memory_recall：未命中返回 not_found（items 为空）且省略 degraded，符合 schema', async () => {
  await withHarness({}, async (harness) => {
    await call(harness, 'memory_remember', {
      summary: '老大喜欢在阳台种蓝莓。',
      source_excerpt: '老大：我在阳台种了蓝莓。',
      keywords: ['蓝莓'],
    })
    const result = await call(harness, 'memory_recall', { cue: '量子纠缠zzz' }, 'memory_recall(not_found)')
    assert.equal(result.ok, true)
    assert.equal(result.status, 'not_found')
    assert.deepEqual(result.items, [])
    assert.equal(Object.hasOwn(result, 'degraded'), false, '未降级时应省略 degraded 字段')
    assert.equal(harness.recallState.degraded, null)
  })
})

await test('memory_recall：归档索引 max_entries 真实降级时输出字符串 degraded，并通过 schema', async () => {
  await withHarness({ config: { archiveIndex: { enabled: true, maxEntries: 1 } } }, async (harness) => {
    for (const turn of [
      { id: 's1#1', kind: 'turn', session_id: 's1', seq: 1, at: '2026-12-20T10:00:00.000Z', speaker: 'user', text: '老大说周末要去海边拍胶片相机。' },
      { id: 's1#2', kind: 'turn', session_id: 's1', seq: 2, at: '2026-12-20T10:01:00.000Z', speaker: 'assistant', text: '海边拍照记得带三脚架。' },
    ]) {
      await harness.store.archiveTurn(turn)
    }
    const result = await call(harness, 'memory_recall', { cue: '海边胶片相机' }, 'memory_recall(degraded)')
    assert.equal(result.ok, true)
    assert.equal(typeof result.degraded, 'string', '真实降级时应输出字符串 degraded')
    assert.equal(result.degraded, 'archive_index_max_entries')
    assert.equal(harness.archiveIndex.degraded, 'max_entries')
    assert.equal(harness.recallState.degraded, 'archive_index_max_entries')
  })
})

await test('memory_recall：空 cue 的错误路径符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const result = await call(harness, 'memory_recall', { cue: '   ' }, 'memory_recall(missing_cue)')
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'missing_cue')
  })
})

// ===========================================================================
console.log('遗忘与连续性')
// ===========================================================================

await test('memory_forget：recall_only / allow_normal / unpin / supersede / delete 全部符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const a = await call(harness, 'memory_remember', { summary: '卡片甲：老大喜欢米饭。', source_excerpt: '老大：我爱吃米饭。' }, 'memory_remember(forget-A)')
    const b = await call(
      harness,
      'memory_remember',
      { summary: '卡片乙：老大养了一只猫。', source_excerpt: '老大：我养了猫。', pinned: true },
      'memory_remember(forget-B)',
    )

    const recallOnly = await call(harness, 'memory_forget', { id: a.id, mode: 'recall_only' }, 'memory_forget(recall_only)')
    assert.equal(recallOnly.status, 'recall_only')
    assert.equal(recallOnly.tier, 'cold')

    const missingReason = await call(harness, 'memory_forget', { id: a.id, mode: 'allow_normal' }, 'memory_forget(allow_normal 缺 reason)')
    assert.equal(missingReason.ok, false)
    assert.equal(missingReason.error.code, 'missing_reason')

    const allow = await call(
      harness,
      'memory_forget',
      { id: a.id, mode: 'allow_normal', reason: '老大说以后正常提' },
      'memory_forget(allow_normal)',
    )
    assert.equal(allow.status, 'allow_normal')
    assert.equal(allow.tier, 'hot')

    const unpin = await call(harness, 'memory_forget', { id: b.id, mode: 'unpin' }, 'memory_forget(unpin)')
    assert.equal(unpin.status, 'unpinned')

    const supersede = await call(
      harness,
      'memory_forget',
      { id: b.id, mode: 'supersede', superseded_by: a.id },
      'memory_forget(supersede)',
    )
    assert.equal(supersede.status, 'superseded')
    assert.equal(supersede.superseded_by, a.id)

    const deleted = await call(harness, 'memory_forget', { id: a.id, mode: 'delete' }, 'memory_forget(delete)')
    assert.equal(deleted.status, 'deleted')
    assert.equal(harness.store.get(a.id), undefined)
  })
})

await test('memory_forget：not_found 与 invalid_mode 错误路径符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const missing = await call(harness, 'memory_forget', { id: 'm-not-exist', mode: 'delete' }, 'memory_forget(not_found)')
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'not_found')

    const card = await call(harness, 'memory_remember', { summary: '非法 mode 用卡片。', source_excerpt: '原话。' })
    const bad = await call(harness, 'memory_forget', { id: card.id, mode: 'bogus' }, 'memory_forget(invalid_mode)')
    assert.equal(bad.ok, false)
    assert.equal(bad.error.code, 'invalid_mode')
  })
})

await test('memory_continuity：省略参数 / 写入 / reset 三种输出符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const noop = await call(harness, 'memory_continuity', {}, 'memory_continuity(no-op)')
    assert.equal(noop.ok, true)
    assert.equal(noop.changed, false)
    assert.equal(noop.cleared, false)
    assert.equal(typeof noop.continuity, 'object')

    const updated = await call(
      harness,
      'memory_continuity',
      { base_persona: '合成人格：测试用', current_state: '合成状态：正在做输出契约测试。', note: '用户原话。' },
      'memory_continuity(写入)',
    )
    assert.equal(updated.changed, true)
    assert.equal(updated.cleared, false)
    assert.equal(updated.continuity.base_persona, '合成人格：测试用')
    assert.equal(updated.continuity.current_state, '合成状态：正在做输出契约测试。')

    const reset = await call(harness, 'memory_continuity', { reset: true }, 'memory_continuity(reset)')
    assert.equal(reset.changed, true)
    assert.equal(reset.cleared, true)
    assert.equal(reset.continuity.base_persona, '')
    assert.equal(reset.continuity.current_state, '')
  })
})

// ===========================================================================
console.log('归档')
// ===========================================================================

await test('memory_archive：stats 输出符合 schema，bytes 为整数', async () => {
  await withHarness({}, async (harness) => {
    await call(harness, 'memory_remember', { summary: '归档统计用卡片。', source_excerpt: '老大：记一下。' })
    await harness.store.archiveTurn({
      id: 's1#1',
      kind: 'turn',
      session_id: 's1',
      seq: 1,
      at: ISO,
      speaker: 'user',
      text: '归档统计用对话。',
    })
    const stats = await call(harness, 'memory_archive', { action: 'stats' }, 'memory_archive(stats)')
    assert.equal(stats.ok, true)
    assert.equal(Number.isInteger(stats.bytes), true)
    assert.equal(typeof stats.entries, 'number')
    assert.ok(stats.entries >= 2)
  })
})

await test('memory_archive：上游字符串 error 被规范成 error 对象；缺 reason / 非法 action / 未接入均符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const backfill = await call(harness, 'memory_archive', { action: 'backfill' }, 'memory_archive(backfill 字符串 error)')
    assert.equal(backfill.ok, false)
    assert.equal(typeof backfill.error, 'object', '上游字符串 error 必须规范成对象')
    assert.equal(backfill.error.code, 'archive_error')
    assert.equal(typeof backfill.error.message, 'string')

    const noSelector = await call(
      harness,
      'memory_archive',
      { action: 'purge', reason: '用户要求清理' },
      'memory_archive(purge 字符串 error)',
    )
    assert.equal(noSelector.ok, false)
    assert.equal(typeof noSelector.error, 'object')
    assert.equal(noSelector.error.code, 'archive_error')
    assert.equal(typeof noSelector.error.message, 'string')

    const missingReason = await call(harness, 'memory_archive', { action: 'purge' }, 'memory_archive(missing_reason)')
    assert.equal(missingReason.ok, false)
    assert.equal(missingReason.error.code, 'missing_reason')

    const invalidAction = await call(harness, 'memory_archive', { action: 'bogus' }, 'memory_archive(invalid_action)')
    assert.equal(invalidAction.ok, false)
    assert.equal(invalidAction.error.code, 'invalid_action')

    const purged = await call(harness, 'memory_archive', { action: 'purge', reason: '用户要求清理', all: true }, 'memory_archive(purge 成功)')
    assert.equal(purged.ok, true)
    assert.equal(typeof purged.removed, 'number')
  })

  await withHarness({ archive: false }, async (harness) => {
    const unavailable = await call(harness, 'memory_archive', { action: 'stats' }, 'memory_archive(archive_unavailable)')
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.error.code, 'archive_unavailable')
  })
})

await test('memory_archive：reclassify_system_context dry-run/apply 输出符合 schema，且不与 candidates 数组字段冲突', async () => {
  await withHarness({}, async (harness) => {
    await harness.store.archiveTurn({
      kind: 'turn',
      session_id: 's1',
      seq: 1,
      at: ISO,
      speaker: 'user',
      text: '<system-reminder>\n合成提醒包装',
      system_context: false,
    })
    const dry = await call(
      harness,
      'memory_archive',
      { action: 'reclassify_system_context' },
      'memory_archive(reclassify dry-run)',
    )
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.candidateCount, 1)
    assert.equal(Object.hasOwn(dry, 'candidates'), false, '数值候选数必须叫 candidateCount，不能占用 candidates 数组字段')
    assert.equal(Object.hasOwn(dry, 'backup'), true)
    assert.equal(dry.backup, null)

    const applied = await call(
      harness,
      'memory_archive',
      { action: 'reclassify_system_context', apply: true },
      'memory_archive(reclassify apply)',
    )
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, true)
    assert.equal(applied.changed, 1)
    assert.equal(typeof applied.backup, 'string')

    const again = await call(
      harness,
      'memory_archive',
      { action: 'reclassify_system_context' },
      'memory_archive(reclassify again)',
    )
    assert.equal(again.candidateCount, 0)
    assert.equal(again.changed, 0)
  })
})

// ===========================================================================
console.log('导出与导入')
// ===========================================================================

await test('memory_export：内联 soul 与 file_path 写盘两种输出符合 schema', async () => {
  await withHarness({}, async (harness) => {
    await call(harness, 'memory_remember', { summary: '导出用卡片。', source_excerpt: '老大：导出测试。' })
    await call(harness, 'memory_continuity', { base_persona: '合成人格', current_state: '合成状态', note: '原话。' })

    const inline = await call(harness, 'memory_export', {}, 'memory_export(内联)')
    assert.equal(inline.ok, true)
    assert.equal(typeof inline.soul, 'string')
    assert.equal(typeof inline.counts, 'object')
    const doc = JSON.parse(inline.soul)
    assert.ok(Array.isArray(doc.records), 'soul 文本应包含可解析的 records 数组')
    assert.equal(Object.hasOwn(inline, 'path'), false, '内联导出不应带 path 字段')

    const file = path.join(harness.root, 'exports', 'soul.json')
    const written = await call(harness, 'memory_export', { file_path: file }, 'memory_export(file_path)')
    assert.equal(written.ok, true)
    assert.equal(typeof written.path, 'string')
    assert.equal(Number.isInteger(written.bytes), true)
    assert.ok(written.bytes > 0)
    assert.equal(Object.hasOwn(written, 'soul'), false, '写盘导出不应回显 soul 文本')
    assert.equal(JSON.parse(await readFile(file, 'utf8')).format, doc.format)
  })
})

await test('memory_import：merge / replace / file_path 导入输出符合 schema', async () => {
  let soul
  await withHarness({}, async (harness) => {
    await call(harness, 'memory_remember', { summary: '导出用卡片。', source_excerpt: '老大：导出测试。' })
    soul = (await call(harness, 'memory_export', {}, 'memory_export(导入前置)')).soul
  })

  await withHarness({}, async (harness) => {
    const merged = await call(harness, 'memory_import', { soul, mode: 'merge' }, 'memory_import(merge)')
    assert.equal(merged.ok, true)
    assert.equal(merged.mode, 'merge')
    assert.equal(typeof merged.counts, 'object')
    assert.ok(Array.isArray(merged.conflicts))
    assert.ok(Array.isArray(merged.removedLinks))
    assert.equal(harness.store.size(), 1)

    const again = await call(harness, 'memory_import', { soul, mode: 'merge' }, 'memory_import(merge 重复)')
    assert.equal(again.ok, true)
    assert.ok(again.conflicts.length >= 1, '相同 id 的重复 merge 应报告 conflicts')

    const file = path.join(harness.root, 'soul.json')
    await writeFile(file, soul, 'utf8')
    const fromFile = await call(harness, 'memory_import', { file_path: file, mode: 'merge' }, 'memory_import(file_path)')
    assert.equal(fromFile.ok, true)

    const replaced = await call(
      harness,
      'memory_import',
      { soul, mode: 'replace', confirm: true, reason: '用户确认恢复' },
      'memory_import(replace)',
    )
    assert.equal(replaced.ok, true)
    assert.equal(replaced.mode, 'replace')
    assert.equal(harness.store.size(), 1)
  })
})

await test('memory_import：参数 / 读取 / replace 确认 / 坏文档错误路径符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const missingArgs = await call(harness, 'memory_import', {}, 'memory_import(BAD_ARGS 空)')
    assert.equal(missingArgs.ok, false)
    assert.equal(missingArgs.error.code, 'BAD_ARGS')

    const bothArgs = await call(harness, 'memory_import', { soul: '{}', file_path: 'x.json' }, 'memory_import(BAD_ARGS 二选一)')
    assert.equal(bothArgs.ok, false)
    assert.equal(bothArgs.error.code, 'BAD_ARGS')

    const badMode = await call(harness, 'memory_import', { soul: '{}', mode: 'bogus' }, 'memory_import(BAD_MODE)')
    assert.equal(badMode.ok, false)
    assert.equal(badMode.error.code, 'BAD_MODE')

    const readFailed = await call(
      harness,
      'memory_import',
      { file_path: path.join(harness.root, 'missing-soul.json'), mode: 'merge' },
      'memory_import(READ_FAILED)',
    )
    assert.equal(readFailed.ok, false)
    assert.equal(readFailed.error.code, 'READ_FAILED')

    const noConfirm = await call(
      harness,
      'memory_import',
      { soul: '{}', mode: 'replace', reason: '理由' },
      'memory_import(CONFIRM_REQUIRED)',
    )
    assert.equal(noConfirm.ok, false)
    assert.equal(noConfirm.error.code, 'CONFIRM_REQUIRED')

    const badDoc = await call(harness, 'memory_import', { soul: '{oops', mode: 'merge' }, 'memory_import(坏 soul 文本)')
    assert.equal(badDoc.ok, false)
    assert.equal(typeof badDoc.error.code, 'string')
    assert.equal(typeof badDoc.error.message, 'string')
  })
})

// ===========================================================================
console.log('状态 / 体检 / 回顾 / 提炼')
// ===========================================================================

await test('memory_status：有卡片与空库两种输出符合 schema', async () => {
  await withHarness({}, async (harness) => {
    await call(harness, 'memory_remember', {
      summary: '状态用卡片。',
      source_excerpt: '老大：记一下状态。',
      objects: ['蓝莓'],
    })
    await call(harness, 'memory_continuity', { base_persona: '合成人格', current_state: '合成状态' })
    const status = await call(harness, 'memory_status', { top: 1 }, 'memory_status(有卡片)')
    assert.equal(status.ok, true)
    assert.equal(typeof status.counts, 'object')
    assert.equal(typeof status.tokens, 'object')
    assert.equal(typeof status.lifecycle, 'object')
    assert.ok(Array.isArray(status.top))
    assert.ok(status.top.length <= 1)
  })

  await withHarness({}, async (harness) => {
    const empty = await call(harness, 'memory_status', {}, 'memory_status(空库)')
    assert.equal(empty.ok, true)
    assert.deepEqual(empty.top, [])
    assert.equal(empty.counts.total, 0)
  })
})

await test('memory_checkup：正常 / unhealthy / issues 截断输出符合 schema', async () => {
  await withHarness({}, async (harness) => {
    await harness.store.put(cardRecord('m-dup-1', 'user.current_city', '老大住在南京。', ['m-missing-link']))
    await harness.store.put(cardRecord('m-dup-2', 'user.current_city', '老大住在杭州。', ['m-missing-link']))

    const full = await call(harness, 'memory_checkup', {}, 'memory_checkup(默认)')
    assert.equal(full.ok, true)
    assert.equal(typeof full.healthy, 'boolean')
    assert.ok(Array.isArray(full.issues))
    assert.ok(Array.isArray(full.suggestions))
    assert.equal(typeof full.summary, 'string')
    assert.ok(full.issues.length > 1, '合成数据应产生多条问题')
    assert.equal(full.issuesTruncated, false)

    const limited = await call(harness, 'memory_checkup', { limit: 1, threshold: 0.5 }, 'memory_checkup(limit=1)')
    assert.equal(limited.issues.length, 1)
    assert.equal(limited.issuesTruncated, true)
  })
})

await test('memory_checkup：上游内部错误返回字符串 error 时被规范成对象并通过 schema', async () => {
  const faultyConfig = new Proxy(
    {},
    {
      get() {
        throw new Error('合成故障：配置不可读')
      },
    },
  )
  await withHarness({ registerConfig: faultyConfig }, async (harness) => {
    const result = await call(harness, 'memory_checkup', {}, 'memory_checkup(上游字符串 error)')
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'object', 'runCheckup 内部错误的字符串 error 必须规范成对象')
    assert.equal(result.error.code, 'checkup_failed')
    assert.ok(result.error.message.includes('合成故障'))
  })
})

await test('memory_recap：mark_seen:false / true 输出符合 schema', async () => {
  await withHarness({}, async (harness) => {
    await call(harness, 'memory_remember', {
      summary: '回顾用卡片：老大开始学吉他。',
      source_excerpt: '老大：我最近在学吉他。',
      types: ['project'],
    })
    await call(harness, 'memory_continuity', { base_persona: '合成人格', current_state: '合成状态', note: '原话。' })

    const readOnly = await call(harness, 'memory_recap', { days: 7, mark_seen: false }, 'memory_recap(mark_seen=false)')
    assert.equal(readOnly.ok, true)
    assert.equal(readOnly.marked, false)
    assert.equal(typeof readOnly.period, 'object')
    assert.equal(typeof readOnly.counts, 'object')
    assert.equal(typeof readOnly.text, 'string')
    assert.equal(typeof readOnly.continuity, 'object')
    assert.equal(harness.store.state.last_recap_at, null, 'mark_seen:false 不应推进 last_recap_at')

    const marked = await call(harness, 'memory_recap', { days: 7, mark_seen: true }, 'memory_recap(mark_seen=true)')
    assert.equal(marked.ok, true)
    assert.equal(marked.marked, true)
    assert.equal(typeof harness.store.state.last_recap_at, 'string')
  })
})

await test('memory_style：未接入错误、show/rebuild/set/clear 输出均符合 schema', async () => {
  await withHarness({ style: false }, async (harness) => {
    const unavailable = await call(harness, 'memory_style', { action: 'show' }, 'memory_style(style_unavailable)')
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.error.code, 'style_unavailable')
  })

  await withHarness({ config: { styleProfile: { enabled: true, minSamples: 2 } } }, async (harness) => {
    const entries = [
      { kind: 'turn', session_id: 's1', seq: 1, at: ISO, speaker: 'user', text: '下雨了，今天不想出门，点个外卖吧', system_context: false },
      {
        kind: 'turn',
        session_id: 's1',
        seq: 2,
        at: ISO,
        speaker: 'assistant',
        text: '首先，建议检查环境变量。\n\n**总结一下**：\n- 检查日志\n- 确认配置\n\n希望以上内容对你有所帮助！',
      },
      { kind: 'turn', session_id: 's1', seq: 3, at: ISO, speaker: 'user', text: '这个报错又是那个路径的问题，你帮我看一眼？', system_context: false },
      { kind: 'turn', session_id: 's1', seq: 4, at: ISO, speaker: 'assistant', text: '好的，先这样吧' },
    ]
    for (const entry of entries) await harness.store.archiveTurn(entry)

    const show = await call(harness, 'memory_style', { action: 'show' }, 'memory_style(show 空画像)')
    assert.equal(show.ok, true)
    assert.equal(show.enabled, true)
    assert.equal(show.section, '')
    assert.equal(show.sectionTokens, 0)
    assert.equal(Object.hasOwn(show, 'profile'), false, '无画像时省略 profile 字段而不是 null')

    const rebuilt = await call(harness, 'memory_style', { action: 'rebuild' }, 'memory_style(rebuild)')
    assert.equal(rebuilt.ok, true)
    assert.equal(rebuilt.rebuilt, true)
    assert.equal(rebuilt.profile.samples.userMessages, 2)
    assert.equal(rebuilt.profile.samples.assistantMessages, 2)
    assert.equal(rebuilt.profile.preferences.lists, 'avoid')
    assert.ok(rebuilt.section.includes('少用列表'))
    assert.ok(rebuilt.sectionTokens > 0 && rebuilt.sectionTokens <= 240)

    const set = await call(
      harness,
      'memory_style',
      { action: 'set', lists: 'allow', emoji: 'off', banned_phrases: ['首先'], notes: '短一点' },
      'memory_style(set)',
    )
    assert.equal(set.ok, true)
    assert.equal(set.preferencesChanged, true)
    assert.equal(set.profile.preferences.lists, 'allow')
    assert.equal(set.profile.preferences.emoji, 'off')
    assert.deepEqual(set.profile.preferences.bannedPhrases, ['首先'])
    assert.equal(set.profile.preferences.notes, '短一点')
    assert.equal(set.section.includes('少用列表'), false)

    const same = await call(harness, 'memory_style', { action: 'set', lists: 'allow' }, 'memory_style(set 相同值)')
    assert.equal(same.preferencesChanged, false)

    const chatMode = await call(harness, 'memory_style', { action: 'set', scene_mode: 'chat' }, 'memory_style(set scene_mode=chat)')
    assert.equal(chatMode.ok, true)
    assert.equal(chatMode.profile.preferences.sceneMode, 'chat')
    assert.ok(chatMode.section.includes('当前按闲聊场景'))

    const taskMode = await call(harness, 'memory_style', { action: 'set', scene_mode: 'task' }, 'memory_style(set scene_mode=task)')
    assert.equal(taskMode.ok, true)
    assert.equal(taskMode.profile.preferences.sceneMode, 'task')
    assert.ok(taskMode.section.includes('当前按技术/任务场景'))

    const emptySet = await call(harness, 'memory_style', { action: 'set' }, 'memory_style(set 无字段)')
    assert.equal(emptySet.ok, false)
    assert.equal(emptySet.error.code, 'invalid_preferences')

    const badAction = await call(harness, 'memory_style', { action: 'nope' }, 'memory_style(非法 action)')
    assert.equal(badAction.ok, false)
    assert.equal(badAction.error.code, 'invalid_action')

    const cleared = await call(harness, 'memory_style', { action: 'clear' }, 'memory_style(clear)')
    assert.equal(cleared.ok, true)
    assert.equal(cleared.cleared, true)

    const afterClear = await call(harness, 'memory_style', { action: 'show' }, 'memory_style(clear 后 show)')
    assert.equal(Object.hasOwn(afterClear, 'profile'), false)
    assert.equal(afterClear.section, '')
  })
})

await test('memory_status：先加载向量缓存再统计，不会把已缓存向量显示成 0', async () => {
  await withTemp(async (root) => {
    const cacheDir = path.join(root, 'vec-cache')
    const writer = new VectorIndex({ model: 'test-model' }, { dataDir: cacheDir })
    writer.vectors.set('e1', new Float32Array([1, 0, 0, 0]))
    writer.dim = 4
    await writer.save()
    const fresh = new VectorIndex({ model: 'test-model' }, { dataDir: cacheDir })
    const harness = await createHarness(root, { vectorIndex: fresh })
    const result = await call(harness, 'memory_status', {}, 'memory_status(向量缓存未预加载)')
    assert.equal(result.ok, true)
    assert.equal(result.vector.vectors, 1)
    assert.equal(result.vector.dim, 4)
    assert.equal(fresh.loaded, true)
  })
})

await test('memory_feedback：风格反馈微调偏好、记忆卡反馈更新 confidence/extensions，错误路径符合 schema', async () => {
  await withHarness({ config: { styleProfile: { enabled: true, minSamples: 0 } } }, async (harness) => {
    const set = await call(
      harness,
      'memory_style',
      { action: 'set', colloquial: 'low', emoji: 'normal', lists: 'allow', reply_length: 'long' },
      'memory_feedback 前置 set',
    )
    assert.equal(set.ok, true)
    const styleFb = await call(harness, 'memory_feedback', { target: 'style', verdict: 'too_official', note: '太官方了' }, 'memory_feedback(style too_official)')
    assert.equal(styleFb.ok, true)
    assert.equal(styleFb.verdict, 'too_official')
    assert.equal(styleFb.preferencesChanged, true)
    assert.equal(styleFb.profile.preferences.colloquial, 'medium')
    assert.equal(styleFb.profile.feedback[0].verdict, 'too_official')
    const styleOk = await call(harness, 'memory_feedback', { target: 'style', verdict: 'ok' }, 'memory_feedback(style ok)')
    assert.equal(styleOk.preferencesChanged, false)
    assert.equal(styleOk.profile.feedback.length, 2)
    const styleBad = await call(harness, 'memory_feedback', { target: 'style', verdict: 'wrong' }, 'memory_feedback(style invalid verdict)')
    assert.equal(styleBad.ok, false)
    assert.equal(styleBad.error.code, 'style_error')

    const memo = await call(
      harness,
      'memory_remember',
      { summary: '反馈测试卡', source_excerpt: '老大：记一下。', confidence: 0.7, importance: 0.8 },
      'memory_feedback 前置 remember',
    )
    assert.equal(typeof memo.id, 'string')
    const wrong = await call(harness, 'memory_feedback', { target: memo.id, verdict: 'wrong', note: '记错了' }, 'memory_feedback(memory wrong)')
    assert.equal(wrong.ok, true)
    assert.equal(wrong.verdict, 'wrong')
    assert.equal(wrong.confidence, 0.6)
    assert.equal(wrong.feedback.wrong, 1)
    assert.equal(wrong.feedback.lastVerdict, 'wrong')
    const okFb = await call(harness, 'memory_feedback', { target: memo.id, verdict: 'ok' }, 'memory_feedback(memory ok)')
    assert.equal(okFb.confidence, 0.65)
    assert.equal(okFb.feedback.ok, 1)
    const forgotFb = await call(harness, 'memory_feedback', { target: memo.id, verdict: 'forgot' }, 'memory_feedback(memory forgot)')
    assert.equal(forgotFb.feedback.forgot, 1)
    assert.equal(forgotFb.confidence, 0.65)
    const missing = await call(harness, 'memory_feedback', { target: 'nope', verdict: 'ok' }, 'memory_feedback(not_found)')
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'not_found')
    const badVerdict = await call(harness, 'memory_feedback', { target: memo.id, verdict: 'too_official' }, 'memory_feedback(memory invalid verdict)')
    assert.equal(badVerdict.ok, false)
    assert.equal(badVerdict.error.code, 'invalid_verdict')
  })
})

await test('memory_style：add_example / remove_example 认可示例输出符合 schema', async () => {
  await withHarness({ config: { styleProfile: { enabled: true, minSamples: 2 } } }, async (harness) => {
    const added = await call(
      harness,
      'memory_style',
      { action: 'add_example', text: '先给结论，细节按需展开', source: '用户说「对，就这样」' },
      'memory_style(add_example)',
    )
    assert.equal(added.ok, true)
    assert.equal(typeof added.example.id, 'string')
    assert.equal(added.example.text, '先给结论，细节按需展开')
    assert.equal(added.profile.fewShots.length, 1)
    const second = await call(harness, 'memory_style', { action: 'add_example', text: '示例二' }, 'memory_style(add_example 2)')
    assert.equal(second.profile.fewShots.length, 2)
    const third = await call(harness, 'memory_style', { action: 'add_example', text: '示例三' }, 'memory_style(add_example 3)')
    assert.equal(third.profile.fewShots.length, 3)
    const fourth = await call(harness, 'memory_style', { action: 'add_example', text: '示例四' }, 'memory_style(add_example 4)')
    assert.equal(fourth.ok, false)
    assert.equal(fourth.error.code, 'too_many_examples')
    const empty = await call(harness, 'memory_style', { action: 'add_example', text: '   ' }, 'memory_style(add_example 空文本)')
    assert.equal(empty.ok, false)
    assert.equal(empty.error.code, 'invalid_example')
    const removed = await call(harness, 'memory_style', { action: 'remove_example', example_id: added.example.id }, 'memory_style(remove_example)')
    assert.equal(removed.ok, true)
    assert.equal(removed.exampleRemoved, true)
    assert.equal(removed.profile.fewShots.length, 2)
    const missing = await call(harness, 'memory_style', { action: 'remove_example', example_id: 'nope' }, 'memory_style(remove_example 不存在)')
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'not_found')
  })
})

await test('memory_dashboard：只读看板返回卡片/归档/风格/体检与摘要，符合 schema', async () => {
  await withHarness({ config: { styleProfile: { enabled: true, minSamples: 0 } } }, async (harness) => {
    await call(
      harness,
      'memory_remember',
      { summary: '看板测试卡', source_excerpt: '老大：记一下。', confidence: 0.8, importance: 0.6 },
      'dashboard 前置 remember',
    )
    const dash = await call(harness, 'memory_dashboard', {}, 'memory_dashboard')
    assert.equal(dash.ok, true)
    assert.equal(typeof dash.generatedAt, 'string')
    assert.equal(dash.cards.valid, 1)
    assert.equal(dash.cards.top.length, 1)
    assert.equal(dash.cards.top[0].summary, '看板测试卡')
    assert.equal(dash.cards.scores.confidence.present, 1)
    assert.equal(typeof dash.archive, 'object')
    assert.equal(typeof dash.style, 'object')
    assert.equal(dash.style.enabled, true)
    assert.equal(typeof dash.health, 'object')
    assert.equal(dash.health.healthy, true)
    assert.ok(dash.summary.includes('记忆看板'))
    assert.ok(dash.summary.includes('卡片：有效 1'))
    assert.equal(JSON.stringify(dash).includes('undefined'), false, '看板输出必须是无损 JSON')
  })
})

await test('memory_extract：extract 未接入的错误路径符合 schema', async () => {
  await withHarness({}, async (harness) => {
    const result = await call(harness, 'memory_extract', { force: true }, 'memory_extract(extract_unavailable)')
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'extract_unavailable')
  })
})

await test('memory_extract：上游成功 / 字符串 error / 抛异常三种路径均符合 schema', async () => {
  await withHarness(
    {
      extract: async () => ({ ok: true, entries: 2, parsed: 1, valid: 1, created: 1, skipped: 0, superseded: 0, provider: 'p', model: 'm', createdIds: ['m-1'] }),
    },
    async (harness) => {
      const result = await call(harness, 'memory_extract', { force: true }, 'memory_extract(成功)')
      assert.equal(result.ok, true)
      assert.equal(result.created, 1)
    },
  )

  await withHarness({ extract: async () => ({ ok: false, error: 'llm 服务不可用' }) }, async (harness) => {
    const result = await call(harness, 'memory_extract', { force: true }, 'memory_extract(上游字符串 error)')
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'object', 'extract 的字符串 error 必须规范成对象')
    assert.equal(result.error.code, 'extract_failed')
    assert.equal(result.error.message, 'llm 服务不可用')
  })

  await withHarness(
    {
      extract: async () => {
        throw new Error('合成提炼故障')
      },
    },
    async (harness) => {
      const result = await call(harness, 'memory_extract', { force: true }, 'memory_extract(上游抛异常)')
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'extract_failed')
      assert.equal(result.error.message, '合成提炼故障')
    },
  )
})

await test('memory_remember：记录缺少 memory_type（未来 schema 不迁移）时省略字段而不是输出 null', async () => {
  await withHarness({}, async (harness) => {
    // 未来版本记录不参与 normalizeRecord 迁移，memory_type 保持缺失（不是 '' 或 null）。
    await harness.store.put({
      ...cardRecord('m-future', null, '来自未来版本的记忆', []),
      schema_version: 999,
    })
    assert.equal(harness.store.get('m-future').memory_type, undefined)

    const result = await call(
      harness,
      'memory_remember',
      { id: 'm-future', summary: '更新后的未来记忆' },
      'memory_remember(未来 schema 记录)',
    )
    assert.equal(result.ok, true)
    assert.equal(result.id, 'm-future')
    assert.equal(Object.hasOwn(result, 'memoryType'), false, '缺少 memory_type 时应省略 memoryType，而不是输出 null')
  })
})

// ===========================================================================
console.log('')
console.log(`输出 Schema 契约测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
