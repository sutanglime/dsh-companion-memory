/**
 * 自检：用固定夹具验证冷热记忆引擎的纯函数。
 * 运行：node selfcheck.mjs
 *
 * 这些用例锁住的是方案里的机制而非观感：热度公式、有效提及上限、
 * 渐进冷却条件、冷召回禁止新近衰减、预算上限、归档正文抽取。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { deriveTurnEntry } from './lib/archive.js'
import { ArchiveIndex } from './lib/archive-index.js'
import { buildExtractionRecord, collectUnprocessed, findDuplicateCard, parseExtractedCards, runExtraction, validateExtractedCards } from './lib/extract.js'
import { VectorIndex } from './lib/vector-index.js'
import {
  ARCHIVE_INDEX_DEFAULTS,
  buildSnapshot,
  computeHeat,
  estimateTokens,
  isStableFactKey,
  lexicalSimilarity,
  lifecyclePass,
  qualifyingMentions,
  recallByCue,
  resolveConfig,
} from './lib/engine.js'
import { MemoryStore } from './lib/store.js'
import { addLink, suggestLinks } from './lib/engine.js'
import { buildSessionSummaries, loadSessionSummaries, recallViaSessions, routeSessions, saveSessionSummaries } from './lib/session-summaries.js'
import { exportSoul, importSoul, parseSoul, serializeSoul, SoulError } from './lib/transfer.js'
import { registerMemoryTools } from './lib/tools.js'
import { renderSnapshotText } from './lib/render.js'
import { MemoryCenter } from './lib/memory-center.js'
import { DEFAULT_SCOPE, ScopeError, parseScope } from './lib/scopes.js'
import { MEMORY_SCHEMA_VERSION, migrateRecordsDocument, normalizeRecord } from './lib/model.js'
import { RECAP_DEFAULTS, buildRecap, isQuietTime, isRecapDue } from './lib/growth-recap.js'

const DAY = 86400000
const HOUR = 3600000
const NOW = Date.parse('2026-10-27T12:00:00+08:00')

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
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

function near(actual, expected, tolerance, label) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: 期望 ${expected} ±${tolerance}，实际 ${actual}`,
  )
}

function record(overrides) {
  return {
    id: 'm-x',
    owner_id: 'u',
    scope_id: 'companion',
    fact_key: null,
    topic_id: 'topic-a',
    summary: '摘要',
    source_refs: [{ event_id: 'e1', excerpt: '原话' }],
    created_at: new Date(NOW - DAY).toISOString(),
    last_user_mention_at: new Date(NOW - DAY).toISOString(),
    mention_events: [],
    ongoing_until: null,
    pinned: false,
    recall_only: false,
    tier: 'hot',
    stage: 'detail',
    status: 'valid',
    supersedes: null,
    facets: {
      types: [],
      occurred_time: { start: null, end: null, precision: 'unknown' },
      places: [],
      people: [],
      objects: [],
      topics: [],
    },
    ...overrides,
  }
}

function fakeStore(records, state = {}) {
  return {
    records,
    list() {
      return records
    },
    state: {
      entity: { base_persona: '', current_state: '', state_version: 1, updated_at: null },
      pin_overflow: [],
      archive_watermarks: {},
      ...state,
    },
    get(id) {
      return records.find((item) => item.id === id)
    },
  }
}

function fakeToolCtx() {
  const tools = new Map()
  const ctx = {
    effect(fn) {
      fn()
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  }
  return { ctx, tools }
}

const config = resolveConfig({})

console.log('token 估算与词法相似度')
await check('estimateTokens 中文按字计', () => {
  assert.equal(estimateTokens('南京'), 2)
  assert.equal(estimateTokens(''), 0)
})
await check('estimateTokens 拉丁按 4 字符 1 token 估算', () => {
  assert.equal(estimateTokens('hello world'), 3)
})
await check('词法相似度：同义改写能匹配到地名', () => {
  assert.ok(lexicalSimilarity('当年在南京买的胶片相机', '2019年南京旅行买了一台胶片相机') > 0)
  assert.equal(lexicalSimilarity('今天好累', '南京旅行'), 0)
})

console.log('有效提及与热度公式')
await check('同一交互内的重复事件只计一次', () => {
  const r = record({
    mention_events: [
      { interaction_id: 'i1', occurred_at: new Date(NOW - HOUR).toISOString(), kind: 'substantive' },
      { interaction_id: 'i1', occurred_at: new Date(NOW - HOUR).toISOString(), kind: 'substantive' },
      { interaction_id: 'i1', occurred_at: new Date(NOW - HOUR).toISOString(), kind: 'substantive' },
    ],
  })
  assert.equal(qualifyingMentions(r, NOW, config.heat), 1)
})
await check('同一天最多计 3 次有效提及', () => {
  const sameDay = new Date(NOW - HOUR).toISOString()
  const r = record({
    mention_events: [1, 2, 3, 4, 5].map((n) => ({ interaction_id: `i${n}`, occurred_at: sameDay, kind: 'substantive' })),
  })
  assert.equal(qualifyingMentions(r, NOW, config.heat), 3)
})
await check('助手复述/检索读取等非实质性提及不计分', () => {
  const r = record({
    mention_events: [
      { interaction_id: 'i1', occurred_at: new Date(NOW - HOUR).toISOString(), kind: 'assistant_repeat' },
      { interaction_id: 'i2', occurred_at: new Date(NOW - HOUR).toISOString(), kind: 'retrieval' },
    ],
  })
  assert.equal(qualifyingMentions(r, NOW, config.heat), 0)
})
await check('heat = 0.45*F + 0.35*R + 0.20*O', () => {
  const at = new Date(NOW - DAY).toISOString()
  const r = record({
    last_user_mention_at: at,
    mention_events: [1, 2, 3].map((n) => ({ interaction_id: `i${n}`, occurred_at: at, kind: 'substantive' })),
  })
  const { heat, frequency, recency, ongoing } = computeHeat(r, NOW, config.heat)
  near(frequency, 0.5, 1e-9, 'F')
  near(recency, Math.pow(2, -1 / 7), 1e-9, 'R')
  assert.equal(ongoing, 0)
  near(heat, 0.45 * 0.5 + 0.35 * Math.pow(2, -1 / 7), 1e-9, 'heat')
})
await check('进行中事项在复核期限内加 0.20', () => {
  const at = new Date(NOW - DAY).toISOString()
  const withOngoing = record({
    last_user_mention_at: at,
    ongoing_until: new Date(NOW + 7 * DAY).toISOString(),
  })
  const expired = record({ last_user_mention_at: at, ongoing_until: new Date(NOW - DAY).toISOString() })
  near(
    computeHeat(withOngoing, NOW, config.heat).heat - computeHeat(expired, NOW, config.heat).heat,
    0.2,
    1e-9,
    'O 差值',
  )
})

console.log('渐进冷却与状态迁移')
await check('7 天候任期后低热度事件转入冷库', () => {
  const store = fakeStore([
    record({
      id: 'm-old',
      created_at: new Date(NOW - 10 * DAY).toISOString(),
      last_user_mention_at: new Date(NOW - 100 * HOUR).toISOString(),
    }),
  ])
  const report = lifecyclePass(store, config, NOW)
  assert.equal(store.records[0].tier, 'cold')
  assert.equal(store.records[0].stage, 'cold')
  assert.ok(report.changes.some((change) => change.id === 'm-old' && change.to === 'cold'))
})
await check('候任期内的事件不会被提前冷存', () => {
  const store = fakeStore([
    record({ id: 'm-new', created_at: new Date(NOW - DAY).toISOString(), last_user_mention_at: new Date(NOW - 5 * HOUR).toISOString() }),
  ])
  lifecyclePass(store, config, NOW)
  assert.equal(store.records[0].tier, 'hot')
  assert.equal(store.records[0].stage, 'detail')
})
await check('72 小时之后细节降为摘要表示', () => {
  const store = fakeStore([
    record({ id: 'm-mid', created_at: new Date(NOW - 2 * DAY).toISOString(), last_user_mention_at: new Date(NOW - 80 * HOUR).toISOString() }),
  ])
  lifecyclePass(store, config, NOW)
  assert.equal(store.records[0].stage, 'summary')
  assert.equal(store.records[0].tier, 'hot')
})
await check('recall_only 立即降为冷存', () => {
  const store = fakeStore([record({ id: 'm-ask', recall_only: true })])
  lifecyclePass(store, config, NOW)
  assert.equal(store.records[0].tier, 'cold')
})
await check('固定项不参与冷却', () => {
  const store = fakeStore([
    record({ id: 'm-pin', pinned: true, tier: 'pinned', created_at: new Date(NOW - 90 * DAY).toISOString(), last_user_mention_at: new Date(NOW - 90 * DAY).toISOString() }),
  ])
  lifecyclePass(store, config, NOW)
  assert.equal(store.records[0].tier, 'pinned')
  assert.equal(store.records[0].stage, 'detail')
})
await check('近 7 天 ≥3 次独立提及且跨 ≥2 天时冷存重新升温', () => {
  const day1 = new Date(NOW - 5 * DAY).toISOString()
  const day2 = new Date(NOW - 4 * DAY).toISOString()
  const store = fakeStore([
    record({
      id: 'm-back',
      tier: 'cold',
      stage: 'cold',
      mention_events: [
        { interaction_id: 'a', occurred_at: day1, kind: 'substantive' },
        { interaction_id: 'b', occurred_at: day1, kind: 'substantive' },
        { interaction_id: 'c', occurred_at: day2, kind: 'substantive' },
      ],
    }),
  ])
  lifecyclePass(store, config, NOW)
  assert.equal(store.records[0].tier, 'hot')
})

console.log('线索召回')
await check('没有用户线索时冷库不开闸', () => {
  const store = fakeStore([record({ id: 'm-1', tier: 'cold', stage: 'cold' })])
  assert.equal(recallByCue(store, '', config, NOW).status, 'disabled')
})
await check('地点 + 物品两个维度构成强精确命中', () => {
  const store = fakeStore([
    record({
      id: 'm-xian-camera',
      tier: 'cold',
      stage: 'cold',
      summary: '2019年10月用户在南京旅行时买了一台胶片相机。',
      topic_id: 'xian_2019',
      last_user_mention_at: new Date(NOW - 300 * DAY).toISOString(),
      facets: {
        types: ['experience', 'purchase'],
        occurred_time: { start: '2019-10-01', end: '2019-10-31', precision: 'month' },
        places: [{ name: '南京' }],
        people: [],
        objects: [{ name: '胶片相机' }],
        topics: ['travel', 'photography'],
      },
    }),
    record({
      id: 'm-hangzhou-cafe',
      tier: 'cold',
      stage: 'cold',
      summary: '2025年4月云城旅行的雨天，用户在河岸咖啡找了能安静看书的位置。',
      topic_id: 'hangzhou_2025',
      facets: {
        types: ['experience'],
        occurred_time: { start: '2025-04-13', end: '2025-04-13', precision: 'day' },
        places: [{ name: '云城' }],
        people: [],
        objects: [{ name: '河岸咖啡' }],
        topics: ['travel', 'reading'],
      },
    }),
  ])
  const result = recallByCue(store, '你还记得当年在南京买的那个胶片相机吗', config, NOW)
  assert.equal(result.status, 'matched')
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].record.id, 'm-xian-camera')
  assert.ok(result.items[0].strong, '应当判定为强精确匹配')
  assert.deepEqual([...result.supplied].sort(), ['objects', 'places'])
  assert.ok(result.tokens <= config.budgets.recalledTokens)
})
await check('冷召回不惩罚年代：内容相同则分数相同', () => {
  const base = {
    tier: 'cold',
    stage: 'cold',
    summary: '在南京买了一台胶片相机。',
    facets: {
      types: [],
      occurred_time: { start: null, end: null, precision: 'unknown' },
      places: [{ name: '南京' }],
      people: [],
      objects: [{ name: '胶片相机' }],
      topics: [],
    },
  }
  const store = fakeStore([
    record({ ...base, id: 'm-old', created_at: new Date(NOW - 900 * DAY).toISOString(), last_user_mention_at: new Date(NOW - 900 * DAY).toISOString() }),
    record({ ...base, id: 'm-recent', created_at: new Date(NOW - DAY).toISOString(), last_user_mention_at: new Date(NOW - HOUR).toISOString() }),
  ])
  const result = recallByCue(store, '在南京买的胶片相机', config, NOW)
  const byId = Object.fromEntries(result.candidates.map((candidate) => [candidate.id, candidate.matchScore]))
  near(byId['m-old'], byId['m-recent'], 1e-12, '年代不同的同内容候选分数')
})
await check('未命中返回 not_found 而不是编造', () => {
  const store = fakeStore([record({ id: 'm-1', tier: 'cold', stage: 'cold', summary: '在云城喝咖啡。', facets: { types: [], occurred_time: { start: null, end: null, precision: 'unknown' }, places: [{ name: '云城' }], people: [], objects: [], topics: [] } })])
  const result = recallByCue(store, '南京的擀面皮', config, NOW)
  assert.equal(result.status, 'not_found')
  assert.equal(result.items.length, 0)
})

console.log('快照与预算')
await check('固定事实上限 4 条', () => {
  const records = [1, 2, 3, 4, 5, 6].map((n) =>
    record({ id: `m-pin-${n}`, pinned: true, tier: 'pinned', topic_id: `t${n}`, summary: `固定事实 ${n}` }),
  )
  const snapshot = buildSnapshot(fakeStore(records), config, NOW)
  assert.equal(snapshot.pinned.length, 4)
})
await check('活跃记忆每主题最多 2 条', () => {
  const records = [1, 2, 3, 4, 5].map((n) => record({ id: `m-h${n}`, topic_id: 'same-topic', summary: `同主题事件 ${n}` }))
  const snapshot = buildSnapshot(fakeStore(records), config, NOW)
  assert.ok(snapshot.hot.length <= config.selection.maxHotItemsPerTopic, `同主题应 ≤2，实际 ${snapshot.hot.length}`)
})
await check('活跃记忆上限 8 条且不超 960 tokens', () => {
  const records = Array.from({ length: 20 }, (_, index) =>
    record({ id: `m-h${index}`, topic_id: `t${index}`, summary: `事件 ${index}：${'细节'.repeat(20)}` }),
  )
  const snapshot = buildSnapshot(fakeStore(records), config, NOW)
  assert.ok(snapshot.hot.length <= config.selection.maxHotItemsPerRequest)
  assert.ok(snapshot.tokens.hot <= config.budgets.hotTokens, `hot tokens ${snapshot.tokens.hot} 超预算`)
})
await check('固定事实超额时如实报告而不静默丢弃', () => {
  const records = [1, 2, 3, 4, 5].map((n) => record({ id: `m-pin-${n}`, pinned: true, tier: 'pinned', topic_id: `t${n}` }))
  const store = fakeStore(records)
  lifecyclePass(store, config, NOW)
  const snapshot = buildSnapshot(store, config, NOW)
  assert.equal(snapshot.overflow.pinnedTotal, 5)
  assert.deepEqual(snapshot.overflow.pinned, ['m-pin-5'])
})

console.log('归档正文抽取')
await check('用户消息正文被正确抽出', () => {
  const entry = deriveTurnEntry(
    { type: 'user/message', seq: 10, time: NOW, data: { role: 'user', content: [{ type: 'text', text: '今天有点累' }] } },
    { id: 's1' },
  )
  assert.equal(entry.speaker, 'user')
  assert.equal(entry.text, '今天有点累')
  assert.equal(entry.session_id, 's1')
  assert.equal(entry.system_context, false)
})
await check('harness 注入的运行时上下文被标记，不当作人话', () => {
  const entry = deriveTurnEntry(
    {
      type: 'user/message',
      seq: 11,
      time: NOW,
      data: { role: 'user', content: [{ type: 'text', text: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.' }] },
    },
    { id: 's1' },
  )
  assert.equal(entry.system_context, true)
  // DSH 0.4 起运行时上下文加 <system-reminder> 包装，记忆快照标记可能落在 240 字之后。
  const wrappedSnapshot = deriveTurnEntry(
    {
      type: 'user/message',
      seq: 15,
      time: NOW,
      data: {
        role: 'user',
        content: [{ type: 'text', text: `<system-reminder>\nThe following context is injected by the host.\n${'说明'.repeat(140)}\n【陪伴记忆快照】合成快照` }],
      },
    },
    { id: 's1' },
  )
  assert.equal(wrappedSnapshot.system_context, true)
  const wrappedPtc = deriveTurnEntry(
    {
      type: 'user/message',
      seq: 16,
      time: NOW,
      data: { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nThis session has a fresh persistent PTC environment.' }] },
    },
    { id: 's1' },
  )
  assert.equal(wrappedPtc.system_context, true)
  const wrapperedGoal = deriveTurnEntry(
    {
      type: 'user/message',
      seq: 17,
      time: NOW,
      data: { role: 'user', content: [{ type: 'text', text: '<goal_round> Objective: 合成目标' }] },
    },
    { id: 's1' },
  )
  assert.equal(wrapperedGoal.system_context, true)
  // 真正用户发言里引用提醒标记（不在开头）时，不能被误判为注入。
  const quoted = deriveTurnEntry(
    {
      type: 'user/message',
      seq: 18,
      time: NOW,
      data: { role: 'user', content: [{ type: 'text', text: '今天好累\n我在日志里看到 <system-reminder> 这样的标签' }] },
    },
    { id: 's1' },
  )
  assert.equal(quoted.system_context, false)
})
await check('助手工具轮也留档，正文为空时记下工具名', () => {
  const entry = deriveTurnEntry(
    {
      type: 'assistant/message',
      seq: 12,
      time: NOW,
      data: { turn: 3, step: 2, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] }, stream: [] },
    },
    { id: 's1' },
  )
  assert.equal(entry.speaker, 'assistant')
  assert.equal(entry.text, '')
  assert.deepEqual(entry.tool_calls, ['read'])
  assert.equal(entry.turn, 3)
})
await check('工具结果与系统消息不入档', () => {
  assert.equal(deriveTurnEntry({ type: 'tool/result', seq: 13, time: NOW, data: {} }, { id: 's1' }), null)
  assert.equal(deriveTurnEntry({ type: 'system/message', seq: 14, time: NOW, data: {} }, { id: 's1' }), null)
})

console.log('归档词法索引')

function turn(overrides) {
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

await check('只索引对话轮次：系统注入上下文与空正文被排除', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ seq: 1, text: '今天有点累' }))
  index.addEntry(turn({ seq: 2, text: 'Current runtime context. ...', system_context: true }))
  index.addEntry(turn({ seq: 3, text: '' }))
  index.addEntry({ kind: 'memory_card', memory_id: 'm-1' })
  assert.equal(index.size, 1)
})
await check('同一条（session#seq）重复加入只算一次', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ seq: 7, text: '重复内容' }))
  index.addEntry(turn({ seq: 7, text: '重复内容' }))
  assert.equal(index.size, 1)
})
await check('稀有词压过泛词：泛词因 df 过高被忽略', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ session_id: 'rare', seq: 1, text: '我喜欢用星云平台的接口', speaker: 'user' }))
  for (let i = 0; i < 39; i += 1) {
    index.addEntry(turn({ session_id: 'generic', seq: i + 1, text: '插件相关的一般说明' }))
  }
  const result = index.search('星云平台 插件', 3)
  // 中文线索按设计不判定"已定位"，但排序必须把含稀有词的那条排第一、泛词条目被 df 过滤掉
  assert.equal(result.rareHit, true)
  assert.equal(result.candidates.length, 1, '含泛词的条目应当因 df 过高完全不进候选')
  assert.equal(result.candidates[0].id, 'rare#1')
})
await check('冷召回不惩罚年代：内容相同则分数相同（时间字段不参与打分）', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ session_id: 'old', seq: 1, at: '2019-01-01T00:00:00.000Z', text: '在南京买了胶片相机' }))
  index.addEntry(turn({ session_id: 'new', seq: 1, at: '2026-10-01T00:00:00.000Z', text: '在南京买了胶片相机' }))
  const result = index.search('在南京买的胶片相机', 2)
  const byId = Object.fromEntries(result.candidates.map((c) => [c.id, c.score]))
  assert.equal(byId['old#1'], byId['new#1'])
})
await check('只命中部分线索时低于阈值：返回候选而不是当成已定位', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ session_id: 'a', seq: 1, text: 'alpha' }))
  index.addEntry(turn({ session_id: 'b', seq: 1, text: 'beta' }))
  index.addEntry(turn({ session_id: 'c', seq: 1, text: 'gamma' }))
  index.addEntry(turn({ session_id: 'd', seq: 1, text: 'delta' }))
  const result = index.search('alpha beta gamma delta', 3)
  assert.equal(result.items.length, 0, '部分命中不应算已定位')
  assert.ok(result.candidates.length > 0, '但应当留下候选卡')
  assert.ok(result.bestScore < 0.32)
})
await check('中文二元组单独命中不足以判定已定位（需判别性线索）', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ session_id: 'a', seq: 1, text: '关于视频与插件的一段说明' }))
  for (let i = 0; i < 30; i += 1) index.addEntry(turn({ session_id: `f${i}`, seq: 1, text: `别的内容 ${i}` }))
  const result = index.search('视频插件', 3)
  assert.equal(result.hasLatinCue, false)
  assert.equal(result.accepted, false, '中文二元组不该单独构成已定位')
  assert.equal(result.items.length, 0)
  assert.ok(result.candidates.length > 0, '但应当留候选卡')
})
await check('含拉丁/数字的线索可以判定已定位', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ session_id: 'npm', seq: 1, text: '把 npm token 写进凭据文件' }))
  for (let i = 0; i < 30; i += 1) index.addEntry(turn({ session_id: `f${i}`, seq: 1, text: `别的内容 ${i}` }))
  const result = index.search('npm token 怎么填', 3)
  assert.equal(result.hasLatinCue, true)
  assert.equal(result.accepted, true)
  assert.ok(result.items.length >= 1)
  assert.equal(result.items[0].id, 'npm#1')
})
await check('返回条数不超过 limit', () => {
  const index = new ArchiveIndex({})
  for (let i = 0; i < 10; i += 1) {
    index.addEntry(turn({ session_id: 'x', seq: i + 1, text: '同一件事的重复描述：插件与记忆' }))
  }
  const result = index.search('插件与记忆', 2)
  assert.ok(result.items.length <= 2)
  assert.ok(result.candidates.length <= 12)
})
await check('超过条目上限时标记 degraded 而不是静默丢弃', () => {
  const index = new ArchiveIndex({ maxEntries: 2 })
  index.addEntry(turn({ session_id: 'a', seq: 1, text: '第一条' }))
  index.addEntry(turn({ session_id: 'b', seq: 1, text: '第二条' }))
  index.addEntry(turn({ session_id: 'c', seq: 1, text: '第三条' }))
  assert.equal(index.size, 2)
  assert.equal(index.stats().degraded, 'max_entries')
})
await check('索引统计可用于状态查询', () => {
  const index = new ArchiveIndex({})
  index.addEntry(turn({ seq: 1, text: '统计一下这条记录的 token' }))
  const stats = index.stats()
  assert.equal(stats.entries, 1)
  assert.ok(stats.distinctTokens > 0)
  assert.ok(stats.postings > 0)
  assert.equal(stats.degraded, null)
})

console.log('存储与清理')
const dir = await mkdtemp(path.join(tmpdir(), 'companion-memory-selfcheck-'))
try {
  const store = new MemoryStore(dir)
  await store.load()
  await store.archiveTurn({ kind: 'turn', session_id: 's1', seq: 1, at: '2026-10-01T00:00:00.000Z', speaker: 'user', text: '一', memory_id: null })
  await store.archiveTurn({ kind: 'turn', session_id: 's2', seq: 1, at: '2026-10-20T00:00:00.000Z', speaker: 'assistant', text: '二', memory_id: null })
  await store.archiveTurn({ kind: 'memory_card', memory_id: 'm-1', at: '2026-10-21T00:00:00.000Z', summary: '卡' })

  await check('归档统计按会话与说话方分布', async () => {
    const stats = await store.archiveStats()
    assert.equal(stats.entries, 3)
    assert.equal(stats.turns, 2)
    assert.equal(stats.sessions, 2)
    assert.equal(stats.bySpeaker.user, 1)
  })
  await check('按会话清理只删该会话', async () => {
    const removed = await store.purgeArchiveWhere((entry) => entry.session_id === 's1')
    assert.equal(removed, 1)
    const stats = await store.archiveStats()
    assert.equal(stats.entries, 2)
    assert.equal(stats.bySession.s1, undefined)
  })
  await check('删除记忆卡连带清理其归档副本', async () => {
    const removed = await store.purgeArchive('m-1')
    assert.equal(removed, 1)
    assert.equal((await store.archiveStats()).entries, 1)
  })
  await check('状态与记忆卡可持久化并重载', async () => {
    await store.put(record({ id: 'm-persist', topic_id: 'persist' }))
    await store.saveState()
    const reopened = new MemoryStore(dir)
    await reopened.load()
    assert.ok(reopened.get('m-persist'))
    assert.equal(reopened.size(), 1)
  })
  await check('并发写入互不破坏（唯一临时文件名）', async () => {
    const concurrent = new MemoryStore(dir)
    await concurrent.load()
    await Promise.all([
      concurrent.saveState(),
      concurrent.saveState(),
      concurrent.saveRecords(),
      concurrent.saveState(),
      concurrent.saveRecords(),
    ])
    const reread = new MemoryStore(dir)
    await reread.load()
    assert.equal(reread.state.version, 1)
    assert.ok(reread.size() >= 1)
  })
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

await check('向量门控：纯中文线索被向量放行，原词法门控仍拒绝', () => {
  const index = new ArchiveIndex({
    vector: { ...ARCHIVE_INDEX_DEFAULTS.vector, enabled: true, minCosine: 0.5 },
  })
  index.addEntry(turn({ session_id: 'a', seq: 1, text: '在南京买了胶片相机', speaker: 'user' }))
  index.addEntry(turn({ session_id: 'b', seq: 1, text: '今天天气不错', speaker: 'user' }))
  index.setVectors(
    new Map([
      ['a#1', Float32Array.from([1, 0])],
      ['b#1', Float32Array.from([0, 1])],
    ]),
  )
  const plain = index.search('在南京买的相机', 3)
  assert.equal(plain.accepted, false, '没有向量时沿用旧门控：纯中文不成已定位')
  const withVec = index.search('在南京买的相机', 3, { queryVector: Float32Array.from([1, 0]) })
  assert.equal(withVec.accepted, true)
  assert.equal(withVec.acceptedBy, 'vector')
  assert.equal(withVec.items[0].id, 'a#1')
  assert.ok(withVec.vectorMax > 0.99)
})
await check('向量余弦低于阈值时不放行', () => {
  const index = new ArchiveIndex({
    vector: { ...ARCHIVE_INDEX_DEFAULTS.vector, enabled: true, minCosine: 0.9 },
  })
  index.addEntry(turn({ session_id: 'a', seq: 1, text: '在南京买了胶片相机', speaker: 'user' }))
  index.setVectors(new Map([['a#1', Float32Array.from([1, 0])]]))
  const r = index.search('在南京买的相机', 3, { queryVector: Float32Array.from([0.6, 0.8]) })
  assert.equal(r.accepted, false)
  assert.equal(r.items.length, 0)
})
await check('RRF 融合：向量和 BM25 都靠前的条目排在只靠一边的前面', () => {
  const index = new ArchiveIndex({
    vector: { ...ARCHIVE_INDEX_DEFAULTS.vector, enabled: true, minCosine: 0.2 },
  })
  index.addEntry(turn({ session_id: 'a', seq: 1, text: '插件 插件 说明 alpha', speaker: 'user' }))
  index.addEntry(turn({ session_id: 'b', seq: 1, text: 'alpha 内容', speaker: 'user' }))
  index.addEntry(turn({ session_id: 'c', seq: 1, text: '完全无关', speaker: 'user' }))
  index.setVectors(
    new Map([
      ['a#1', Float32Array.from([1, 0])],
      ['b#1', Float32Array.from([0.8, 0.6])],
      ['c#1', Float32Array.from([0, 1])],
    ]),
  )
  const r = index.search('alpha', 3, { queryVector: Float32Array.from([1, 0]) })
  assert.equal(r.accepted, true)
  assert.equal(r.items[0].id, 'a#1')
})
await check('VectorIndex 缓存可落盘并重载', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-vec-'))
  try {
    const a = new VectorIndex({ model: 'test-model' }, { dataDir: dir })
    a.loaded = true
    a.dim = 2
    a.vectors.set('a#1', Float32Array.from([1, 0]))
    a.vectors.set('b#1', Float32Array.from([0, 1]))
    await a.save()
    const b = new VectorIndex({ model: 'test-model' }, { dataDir: dir })
    await b.load()
    assert.equal(b.vectors.size, 2)
    assert.deepEqual([...b.vectors.get('a#1')], [1, 0])
    assert.deepEqual([...b.vectors.get('b#1')], [0, 1])
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
await check('自动提炼：collectUnprocessed 按 watermark 过滤并限量', () => {
  const entries = [
    { id: 'a#1', session_id: 'a', seq: 1, text: '一' },
    { id: 'a#2', session_id: 'a', seq: 2, text: '二' },
    { id: 'b#5', session_id: 'b', seq: 5, text: '三' },
    { id: 'a#3', session_id: 'a', seq: 3, text: '' },
  ]
  const out = collectUnprocessed(entries, { a: 1 }, 10)
  assert.deepEqual(out.map((e) => e.id), ['a#2', 'b#5'])
  assert.deepEqual(collectUnprocessed(entries, { a: 1 }, 1).map((e) => e.id), ['b#5'])
})
await check('自动提炼：parseExtractedCards 解析并清洗字段', () => {
  const text = '说明\\n```json\\n[{"summary":"市民喜欢米饭","source_excerpt":"我喜欢米饭","source_id":"a#2","types":["preference","bogus"],"fact_key":"user.likes.rice","topic_id":"food","people":["小明"],"confidence":0.8,"importance":1.2},{"summary":""}]\\n```'
  const cards = parseExtractedCards(text, 8)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].summary, '市民喜欢米饭')
  assert.deepEqual(cards[0].types, ['preference'])
  assert.equal(cards[0].fact_key, 'user.likes.rice')
  assert.equal(cards[0].topic_id, 'food')
  assert.equal(cards[0].people[0], '小明')
  assert.equal(cards[0].confidence, 0.8)
  assert.equal(cards[0].importance, 1, '超出 1 的 importance 应夹取到 1')
  assert.deepEqual(parseExtractedCards('没有卡片', 8), [])
})
await check('自动提炼：validateExtractedCards 只保留出处可核验的卡片', () => {
  const entries = [{ id: 'a#2', text: '我喜欢米饭和面条' }]
  const ok = validateExtractedCards([{ summary: 's', source_excerpt: '我喜欢米饭', source_id: 'a#2', types: ['fact'] }], entries)
  assert.equal(ok.length, 1)
  const bad = validateExtractedCards([{ summary: 's', source_excerpt: '他喜欢汉堡', source_id: 'a#2', types: ['fact'] }], entries)
  assert.equal(bad.length, 0)
  const wrongId = validateExtractedCards([{ summary: 's', source_excerpt: '我喜欢米饭', source_id: 'nope#1', types: ['fact'] }], entries)
  assert.equal(wrongId.length, 1)
  assert.equal(wrongId[0].source_id, 'a#2')
})
await check('自动提炼：去重检测（fact_key 相同或摘要相似）', () => {
  const records = [{ id: 'r1', status: 'valid', fact_key: 'user.likes.rice', summary: '用户喜欢吃米饭' }]
  assert.ok(findDuplicateCard({ fact_key: 'user.likes.rice', summary: '完全不同' }, records))
  assert.ok(findDuplicateCard({ fact_key: '', summary: '用户喜欢吃米饭' }, records))
  assert.equal(findDuplicateCard({ fact_key: 'user.city', summary: '用户住在苏州' }, records), undefined)
})
await check('自动提炼：buildExtractionRecord 生成带来源与 facets 的记忆卡', () => {
  const config = resolveConfig({})
  const store = { has: () => false }
  const card = {
    summary: '用户喜欢在苏州吃番茄意面', source_excerpt: '我喜欢苏州的番茄意面', source_id: 'a#2',
    types: ['preference'], fact_key: 'user.likes.hotdry', topic_id: 'food',
    people: ['用户'], places: ['苏州'], objects: ['番茄意面'], topics: ['饮食'],
    occurred_start: '2026-12-24', occurred_precision: 'day',
  }
  const source = { id: 'a#2', text: '我喜欢苏州的番茄意面', speaker: 'user', at: '2026-12-24T00:00:00Z' }
  const rec = buildExtractionRecord(store, card, source, config, Date.now())
  assert.ok(rec.id.startsWith('m-'))
  assert.equal(rec.status, 'valid')
  assert.equal(rec.tier, 'hot')
  assert.equal(rec.fact_key, 'user.likes.hotdry')
  assert.equal(rec.source_refs[0].event_id, 'a#2')
  assert.equal(rec.source_refs[0].excerpt, '我喜欢苏州的番茄意面')
  assert.deepEqual(rec.facets.places, [{ name: '苏州' }])
  assert.equal(rec.facets.occurred_time.precision, 'day')
  assert.equal(typeof rec.heat, 'number')
  assert.equal(rec.origin, 'auto-extract')
  assert.equal(rec.confidence, 0.6, '模型未给 confidence 时用保守默认 0.6')
  assert.equal(rec.importance, 0.5, '模型未给 importance 时用默认 0.5')
  const scored = buildExtractionRecord(store, { ...card, confidence: 0.9, importance: 0.3 }, source, config, Date.now())
  assert.equal(scored.confidence, 0.9)
  assert.equal(scored.importance, 0.3)
})

await check('自动提炼：runExtraction 走通 LLM → 记忆卡 → watermark', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-extract-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    const config = resolveConfig({ extract: { enabled: true, minEntries: 1 } })
    const index = new ArchiveIndex(config.archiveIndex)
    index.addEntry({ kind: 'turn', session_id: 'sx', seq: 1, at: '2026-12-24T00:00:00.000Z', speaker: 'user', text: '我喜欢苏州的番茄意面', system_context: false })
    const payload = JSON.stringify([{ summary: '用户喜欢苏州番茄意面', source_excerpt: '我喜欢苏州的番茄意面', source_id: 'sx#1', types: ['preference'], fact_key: 'user.likes.hotdry', topic_id: 'food', places: ['苏州'] }])
    const fakeCtx = {
      get(name) {
        if (name === 'llm') return { async *stream() { yield { type: 'text-delta', index: 0, text: payload }; yield { type: 'finish', reason: { kind: 'stop' } } } }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'test-model' }) }
        return undefined
      },
    }
    const result = await runExtraction({ ctx: fakeCtx, store, config, archiveIndex: index })
    assert.equal(result.ok, true)
    assert.equal(result.created, 1)
    assert.equal(store.size(), 1)
    const rec = store.list()[0]
    assert.equal(rec.summary, '用户喜欢苏州番茄意面')
    assert.equal(rec.origin, 'auto-extract')
    assert.equal(store.state.extract_watermark.sx, 1)
    const again = await runExtraction({ ctx: fakeCtx, store, config, archiveIndex: index, force: true })
    assert.equal(again.ok, true)
    assert.equal(again.skipped, 'nothing')
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

await check('A-MEM 式关联：共享 keywords/主题才会被建议链接', () => {
  const config = resolveConfig({})
  const store = { has: () => false }
  const recA = buildExtractionRecord(store, {
    summary: '用户喜欢在苏州吃番茄意面', source_excerpt: 'x', source_id: 's#1', types: ['preference'],
    keywords: ['番茄意面', '苏州'], topic_id: 'food', people: [], places: ['苏州'], objects: ['番茄意面'], topics: ['饮食'],
    occurred_precision: 'unknown',
  }, { id: 's#1', text: 'x' }, config, Date.now())
  const recB = { id: 'm-b', status: 'valid', summary: '另一个人也喜欢番茄意面', keywords: ['番茄意面'], facets: { types: ['fact'], topics: ['饮食'], places: [], people: [], objects: [], occurred_time: { precision: 'unknown' } } }
  const recC = { id: 'm-c', status: 'valid', summary: '完全无关', keywords: ['滑雪'], facets: { types: ['preference'], topics: [], places: [], people: [], objects: [], occurred_time: { precision: 'unknown' } } }
  assert.deepEqual(suggestLinks(recA, [recA, recB, recC]), ['m-b'])
  assert.equal(addLink(recA, 'm-b'), true)
  assert.equal(addLink(recA, 'm-b'), false)
})

await check('灵魂可移植性：真实导出 → 清空 → 导入恢复后连续性状态与记忆一致', async () => {
  const dirA = await mkdtemp(path.join(tmpdir(), 'cm-soul-a-'))
  const dirB = await mkdtemp(path.join(tmpdir(), 'cm-soul-b-'))
  try {
    const a = new MemoryStore(dirA)
    await a.load()
    a.state.entity = {
      ...a.state.entity,
      base_persona: '测试人格：温和、可靠、简洁',
      current_state: '正在一起做记忆插件',
      state_version: 7,
      updated_at: '2026-12-24T00:00:00.000Z',
    }
    await a.put({ id: 'm-soul-1', owner_id: 'local-user', scope_id: 'companion', fact_key: 'user.food', topic_id: 'food', summary: '用户喜欢番茄意面', source_refs: [{ event_id: 's#1', excerpt: '番茄意面' }], created_at: '2026-12-24T00:00:00.000Z', status: 'valid', tier: 'hot', stage: 'detail', facets: { types: ['preference'], occurred_time: { precision: 'unknown' }, places: [], people: [], objects: [], topics: ['饮食'] }, keywords: ['番茄意面'], links: [], heat: 0.5, heat_at: '2026-12-24T00:00:00.000Z' })
    await a.saveState()
    const doc = exportSoul(a)
    assert.equal(doc.format, 'dsh-companion-memory-soul')
    assert.equal(doc.format_version, 1)
    assert.equal(doc.records.length, 1)
    const exported = serializeSoul(doc)
    const b = new MemoryStore(dirB)
    await b.load()
    const result = await importSoul(b, exported, { mode: 'replace', confirm: true, reason: '自检恢复' })
    assert.equal(result.ok, true)
    assert.equal(result.counts.imported, 1)
    assert.equal(result.counts.skipped, 0)
    const data = { entity: a.state.entity, records: a.list() }
    const c = new MemoryStore(dirB)
    await c.load()
    assert.equal(c.state.entity.base_persona, data.entity.base_persona)
    assert.equal(c.state.entity.current_state, data.entity.current_state)
    assert.equal(c.state.entity.state_version, 7)
    assert.equal(c.list().length, 1)
    assert.equal(c.list()[0].summary, '用户喜欢番茄意面')
    assert.deepEqual(c.list()[0].keywords, ['番茄意面'])
  } finally {
    await rm(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    await rm(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('灵魂导入：merge 保留本机版本、报告冲突、清理悬空 links 且幂等', async () => {
  const dirA = await mkdtemp(path.join(tmpdir(), 'cm-merge-a-'))
  const dirB = await mkdtemp(path.join(tmpdir(), 'cm-merge-b-'))
  try {
    const a = new MemoryStore(dirA)
    await a.load()
    a.state.entity = { ...a.state.entity, base_persona: '测试人格', current_state: '在写记忆插件', state_version: 3, updated_at: '2026-12-24T00:00:00.000Z' }
    await a.put({ id: 'm-import-1', summary: '导入卡：喜欢番茄意面', status: 'valid', tier: 'hot', keywords: ['番茄意面'], links: ['m-local-1', 'm-missing'], facets: { types: ['preference'], occurred_time: { precision: 'unknown' }, places: [], people: [], objects: [], topics: [] } })
    await a.put({ id: 'm-dup', summary: '导入卡：旧版本', status: 'valid', tier: 'hot' })
    await a.saveState()
    const doc = exportSoul(a)

    const b = new MemoryStore(dirB)
    await b.load()
    b.state.entity = { ...b.state.entity, base_persona: '本机人格', current_state: '', state_version: 2 }
    await b.put({ id: 'm-dup', summary: '本机卡：不许覆盖', status: 'valid', tier: 'hot' })
    await b.put({ id: 'm-local-1', summary: '本机卡：留下', status: 'valid', tier: 'hot' })
    await b.put({ id: 'm-local-2', summary: '本机卡：孤链', status: 'valid', tier: 'hot', links: ['m-gone'] })
    await b.saveState()

    const first = await importSoul(b, doc, { mode: 'merge' })
    assert.equal(first.ok, true)
    assert.equal(first.counts.imported, 1)
    assert.ok(first.skippedIds.includes('m-dup'))
    assert.ok(first.conflicts.some((c) => c.id === 'm-dup'))
    assert.equal(b.get('m-dup').summary, '本机卡：不许覆盖')
    assert.equal(b.get('m-local-1').summary, '本机卡：留下')
    assert.deepEqual(b.get('m-import-1').links, ['m-local-1'])
    assert.deepEqual(b.get('m-local-2').links, [])
    assert.equal(first.counts.linksRemoved, 2)
    assert.equal(b.state.entity.base_persona, '本机人格')
    assert.equal(b.state.entity.current_state, '在写记忆插件')
    // 本机只缺 current_state，补入导入值后版本号递增：max(2, 3) + 1 = 4。
    assert.equal(b.state.entity.state_version, 4)

    const snapshot = JSON.stringify({ entity: b.state.entity, records: b.list() })
    const second = await importSoul(b, doc, { mode: 'merge' })
    assert.equal(second.ok, true)
    assert.equal(second.counts.imported, 0)
    assert.equal(second.counts.skipped, 2)
    assert.equal(JSON.stringify({ entity: b.state.entity, records: b.list() }), snapshot)
  } finally {
    await rm(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    await rm(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('灵魂导入：坏文档 / replace 缺确认被拒绝且现有数据不变', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-bad-soul-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    await store.put({ id: 'm-keep', summary: '不能被坏导入破坏', status: 'valid', tier: 'hot' })
    await store.saveState()
    const beforeRecords = JSON.stringify(store.list())
    const beforeEntity = JSON.stringify(store.state.entity)
    const good = exportSoul(store)
    await assert.rejects(() => importSoul(store, good, { mode: 'replace' }), (error) => error instanceof SoulError && error.code === 'CONFIRM_REQUIRED')
    await assert.rejects(() => importSoul(store, { format: 'wrong' }, { mode: 'replace', confirm: true, reason: 'x' }), (error) => error instanceof SoulError)
    await assert.rejects(() => importSoul(store, '{not json', { mode: 'merge' }), (error) => error instanceof SoulError && error.code === 'INVALID_JSON')
    assert.equal(JSON.stringify(store.list()), beforeRecords)
    assert.equal(JSON.stringify(store.state.entity), beforeEntity)
    assert.equal(store.get('m-keep').summary, '不能被坏导入破坏')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('会话摘要：合成归档生成摘要与关键词，强线索放行、弱线索只进候选', () => {
  const entries = [
    { id: 's1#1', session_id: 's1', seq: 1, at: '2026-12-20T10:00:00.000Z', speaker: 'user', text: '我想在南京用胶片相机拍夜景，预算一万。' },
    { id: 's1#2', session_id: 's1', seq: 2, at: '2026-12-20T10:01:00.000Z', speaker: 'assistant', text: '南京夜景用胶片相机很合适，建议带三脚架。' },
    { id: 's2#1', session_id: 's2', seq: 1, at: '2026-12-21T09:00:00.000Z', speaker: 'user', text: '今天天气不错，出去走走。' },
    { id: 's2#2', session_id: 's2', seq: 2, at: '2026-12-21T09:01:00.000Z', speaker: 'assistant', text: '今天很适合散步。' },
  ]
  const summaries = buildSessionSummaries(entries)
  assert.equal(summaries.length, 2)
  const s1 = summaries.find((s) => s.session_id === 's1')
  assert.ok(s1)
  assert.ok(s1.keys.length >= 3 && s1.keys.length <= 8)
  assert.ok(s1.keys.includes('南京') || s1.keys.includes('胶片') || s1.keys.includes('相机'))
  assert.deepEqual(s1.source_ids, ['s1#1', 's1#2'])

  const hit = routeSessions(summaries, '南京胶片相机')
  assert.equal(hit.accepted, true)
  assert.equal(hit.matched[0].session_id, 's1')
  const weak = routeSessions(summaries, '今天好累')
  assert.equal(weak.accepted, false)
  assert.deepEqual(weak.matched, [])

  const recalled = recallViaSessions(entries, '南京胶片相机')
  assert.equal(recalled.accepted, true)
  assert.ok(recalled.items.length > 0)
  assert.ok(recalled.items.every((item) => item.session_id === 's1'))
})

await check('会话摘要：持久化 roundtrip 且缺失/损坏文件返回空列表', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-summary-'))
  try {
    const summaries = [{ session_id: 's1', summary: '摘要', keys: ['南京', '相机'], first_at: '2026-12-20T10:00:00.000Z', last_at: '2026-12-20T10:01:00.000Z', turn_count: 2, source_ids: ['s1#1', 's1#2'] }]
    const file = path.join(dir, 'nested', 'session-summaries.json')
    await saveSessionSummaries(file, summaries)
    assert.deepEqual(await loadSessionSummaries(file), summaries)
    assert.deepEqual(await loadSessionSummaries(path.join(dir, 'missing.json')), [])
    const broken = path.join(dir, 'broken.json')
    await saveSessionSummaries(broken, summaries)
    const { writeFile } = await import('node:fs/promises')
    await writeFile(broken, '{oops', 'utf8')
    assert.deepEqual(await loadSessionSummaries(broken), [])
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('memory_recall：归档词法未放行时，会话摘要通道补位并保留原文出处', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-recall-session-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    const turns = [
      { id: 's1#1', kind: 'turn', session_id: 's1', seq: 1, at: '2026-12-20T10:00:00.000Z', speaker: 'user', text: '我想在南京用胶片相机拍夜景，预算一万。', system_context: false },
      { id: 's1#2', kind: 'turn', session_id: 's1', seq: 2, at: '2026-12-20T10:01:00.000Z', speaker: 'assistant', text: '南京夜景用胶片相机很合适，建议带三脚架。', system_context: false },
      { id: 's2#1', kind: 'turn', session_id: 's2', seq: 1, at: '2026-12-21T09:00:00.000Z', speaker: 'user', text: '今天天气不错，出去走走。', system_context: false },
    ]
    for (const turn of turns) await store.archiveTurn(turn)
    const resolved = resolveConfig({})
    const archiveIndex = new ArchiveIndex(resolved.archiveIndex)
    const { ctx, tools } = fakeToolCtx()
    registerMemoryTools(ctx, {
      store,
      config: resolved,
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState: { at: 0, cue: '', status: 'not_run', tokens: 0, degraded: null, items: [] },
      archive: null,
      archiveIndex,
      vectorIndex: null,
      extract: null,
    })
    const recall = tools.get('memory_recall')
    assert.ok(recall)
    const result = await recall.execute({ cue: '南京胶片相机' })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'matched')
    assert.equal(result.channels.archive.accepted, false)
    assert.equal(result.channels.sessions.usedAsFallback, true)
    assert.ok(result.items.length > 0)
    assert.ok(result.items.every((item) => item.source === 'session' && item.id.startsWith('s1#')))
    assert.ok(result.items[0].excerpt.includes('南京'))
    assert.equal(result.candidates.some((candidate) => candidate.source === 'session'), true)
    assert.equal(Object.hasOwn(result, 'degraded'), false, '正常命中时不应带 degraded 字段')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('memory_export / memory_import 工具：导出文本再导入新目录可恢复', async () => {
  const dirA = await mkdtemp(path.join(tmpdir(), 'cm-tool-soul-a-'))
  const dirB = await mkdtemp(path.join(tmpdir(), 'cm-tool-soul-b-'))
  try {
    const a = new MemoryStore(dirA)
    await a.load()
    a.state.entity = { ...a.state.entity, base_persona: '工具导出的人格', current_state: '工具导出的状态', state_version: 5, updated_at: '2026-12-24T00:00:00.000Z' }
    await a.put({ id: 'm-tool-1', summary: '工具导出的记忆卡', status: 'valid', tier: 'hot', keywords: ['导出'], links: [] })
    await a.saveState()
    const fakeA = fakeToolCtx()
    registerMemoryTools(fakeA.ctx, {
      store: a,
      config: resolveConfig({}),
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState: { items: [] },
      archive: null,
      archiveIndex: null,
      vectorIndex: null,
      extract: null,
    })
    const exported = await fakeA.tools.get('memory_export').execute({})
    assert.equal(exported.ok, true)
    assert.equal(exported.counts.records, 1)
    assert.equal(typeof exported.soul, 'string')

    const b = new MemoryStore(dirB)
    await b.load()
    const fakeB = fakeToolCtx()
    registerMemoryTools(fakeB.ctx, {
      store: b,
      config: resolveConfig({}),
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState: { items: [] },
      archive: null,
      archiveIndex: null,
      vectorIndex: null,
      extract: null,
    })
    const imported = await fakeB.tools.get('memory_import').execute({ soul: exported.soul, mode: 'replace', confirm: true, reason: '自检恢复' })
    assert.equal(imported.ok, true)
    assert.equal(imported.counts.imported, 1)
    assert.equal(b.state.entity.base_persona, '工具导出的人格')
    assert.equal(b.state.entity.current_state, '工具导出的状态')
    assert.equal(b.state.entity.state_version, 5)
    assert.equal(b.get('m-tool-1').summary, '工具导出的记忆卡')

    const rejected = await fakeB.tools.get('memory_import').execute({ soul: '{oops', mode: 'merge' })
    assert.equal(rejected.ok, false)
    assert.equal(b.get('m-tool-1').summary, '工具导出的记忆卡')
  } finally {
    await rm(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    await rm(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('会话摘要：超长会话切窗后，局部话题能被摘要通道命中', () => {
  const entries = []
  for (let i = 1; i <= 120; i += 1) {
    entries.push({ id: `long#${i}`, session_id: 'long', seq: i, at: new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 60000).toISOString(), speaker: 'user', text: `dsh 插件安装与配置检查第 ${i} 次，团队和助手继续看窗口状态。` })
  }
  for (let i = 121; i <= 140; i += 1) {
    entries.push({ id: `long#${i}`, session_id: 'long', seq: i, at: new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 60000).toISOString(), speaker: 'user', text: `天文观测排程核对第 ${i} 次，负责人说望远镜设备可以校准。` })
  }
  const whole = recallViaSessions(entries, '天文观测怎么排程')
  assert.equal(whole.accepted, false)
  const windowed = recallViaSessions(entries, '天文观测怎么排程', { maxEntriesPerWindow: 20 })
  assert.equal(windowed.accepted, true)
  assert.ok(windowed.items.length > 0)
  assert.ok(windowed.items.every((item) => item.seq > 120 && item.id === `long#${item.seq}`))
})

await check('P1-1 自动冲突：自动提炼同 fact_key 新值 supersede 旧卡并写 valid_to', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-conflict-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    const resolved = resolveConfig({ extract: { enabled: true, minEntries: 1 } })
    const index = new ArchiveIndex(resolved.archiveIndex)
    const oldEntry = { kind: 'turn', session_id: 's-old', seq: 1, at: '2026-03-10T00:00:00.000Z', speaker: 'user', text: '我住在甲市，已经住了三年。', system_context: false }
    const newEntry = { kind: 'turn', session_id: 's-new', seq: 1, at: '2026-11-05T00:00:00.000Z', speaker: 'user', text: '我已从甲市搬到乙市，现在住在乙市。', system_context: false }
    index.addEntry(oldEntry)
    index.addEntry(newEntry)
    const oldCard = {
      summary: '用户现在住在甲市', source_excerpt: '我住在甲市', source_id: 's-old#1', types: ['fact'], fact_key: 'user.city',
      topic_id: 'life', places: ['甲市'], occurred_start: '2026-03-10', occurred_precision: 'day',
    }
    const oldRecord = buildExtractionRecord(store, oldCard, oldEntry, resolved, Date.parse('2026-03-10T00:05:00.000Z'))
    oldRecord.valid_from = '2026-03-10'
    await store.put(oldRecord)
    const payload = JSON.stringify([{
      summary: '用户现在住在乙市', source_excerpt: '现在住在乙市', source_id: 's-new#1', types: ['fact'], fact_key: 'user.city',
      topic_id: 'life', places: ['乙市'], occurred_start: '2026-11-05', occurred_precision: 'day',
    }])
    const fakeCtx = {
      get(name) {
        if (name === 'llm') return { async *stream() { yield { type: 'text-delta', text: payload }; yield { type: 'finish', reason: { kind: 'stop' } } } }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'test-model' }) }
        return undefined
      },
    }
    const result = await runExtraction({ ctx: fakeCtx, store, config: resolved, archiveIndex: index, force: true, now: Date.parse('2026-11-05T00:05:00.000Z') })
    assert.equal(result.ok, true)
    assert.equal(result.created, 1)
    assert.equal(result.superseded, 1)
    const oldAfter = store.get(oldRecord.id)
    const newRecord = store.list().find((r) => r.id !== oldRecord.id)
    assert.ok(newRecord)
    assert.equal(oldAfter.status, 'superseded')
    assert.equal(oldAfter.superseded_by, newRecord.id)
    assert.equal(oldAfter.valid_to, newRecord.valid_from)
    assert.equal(newRecord.status, 'valid')
    assert.equal(newRecord.supersedes, oldRecord.id)
    assert.equal(store.list().filter((r) => r.fact_key === 'user.city' && r.status === 'valid').length, 1)
    const recalled = recallByCue(store, '我现在住在哪', resolved, Date.now())
    assert.ok(recalled.items.some((item) => item.record.id === newRecord.id))
    assert.ok(!recalled.items.some((item) => item.record.id === oldRecord.id))
    // 事件与带日期键不参与自动覆盖。
    assert.equal(isStableFactKey('user.city', ['fact']), true)
    assert.equal(isStableFactKey('event.2026-11-05.travel', ['event']), false)
    assert.equal(isStableFactKey('event.2026-11-05.travel', ['fact']), false)
    assert.equal(isStableFactKey('', ['fact']), false)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('memory_remember：同稳定 fact_key 新建自动 supersede 旧卡，事件不自动覆盖', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-auto-remember-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    const { ctx, tools } = fakeToolCtx()
    const recallState = { at: 0, cue: '', status: 'not_run', tokens: 0, degraded: null, items: [] }
    registerMemoryTools(ctx, {
      store,
      config: resolveConfig({}),
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState,
      archive: null,
      archiveIndex: null,
      vectorIndex: null,
      extract: null,
    })
    const remember = tools.get('memory_remember')
    const forget = tools.get('memory_forget')
    const oldRes = await remember.execute({ summary: '用户住在甲市', fact_key: 'user.city', types: ['fact'], source_excerpt: '我住在甲市', occurred_start: '2026-01-01' })
    const newRes = await remember.execute({ summary: '用户现在住在乙市', fact_key: 'user.city', types: ['fact'], source_excerpt: '我搬到了乙市', occurred_start: '2026-11-01' })
    assert.equal(oldRes.ok, true)
    assert.equal(newRes.ok, true)
    assert.ok(newRes.superseded.includes(oldRes.id))
    const oldAfter = store.get(oldRes.id)
    const newAfter = store.get(newRes.id)
    assert.equal(oldAfter.status, 'superseded')
    assert.equal(oldAfter.superseded_by, newAfter.id)
    assert.equal(oldAfter.valid_to, newAfter.valid_from)
    assert.equal(newAfter.supersedes, oldRes.id)
    const recall = await tools.get('memory_recall').execute({ cue: '我现在住在哪' })
    assert.ok(recall.items.some((item) => item.id === newAfter.id && item.source === 'card'))
    assert.ok(!recall.items.some((item) => item.id === oldAfter.id))

    const eventOld = await remember.execute({ summary: '用户参加了甲活动', fact_key: 'event.2026-06-01.fair', types: ['event'], source_excerpt: '参加了甲活动', occurred_start: '2026-06-01' })
    const eventNew = await remember.execute({ summary: '用户参加了乙活动', fact_key: 'event.2026-06-01.fair', types: ['event'], source_excerpt: '参加了乙活动', occurred_start: '2026-06-01' })
    assert.equal(eventOld.ok, true)
    assert.equal(eventNew.ok, true)
    assert.equal(store.get(eventOld.id).status, 'valid')
    assert.equal(store.get(eventNew.id).status, 'valid')
    // 显式 supersede 仍走 memory_forget；旧卡保留历史并写入 valid_to。
    const pet = await remember.execute({ summary: '用户喜欢猫', fact_key: 'user.pet', types: ['preference'], source_excerpt: '我喜欢猫' })
    const manualForget = await forget.execute({ id: pet.id, mode: 'supersede', reason: '测试显式更正' })
    assert.equal(manualForget.ok, true)
    assert.equal(store.get(pet.id).status, 'superseded')
    assert.ok(store.get(pet.id).valid_to)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('ArchiveIndex：问当前状态时新陈述优先，问旧事时不惩罚年代', () => {
  const index = new ArchiveIndex({})
  index.addEntry({ kind: 'turn', session_id: 'a-old', seq: 1, at: '2025-01-01T00:00:00.000Z', speaker: 'user', text: '我住在甲市，已经住了三年' })
  index.addEntry({ kind: 'turn', session_id: 'b-new', seq: 1, at: '2026-11-01T00:00:00.000Z', speaker: 'user', text: '我住在甲市，已经住了三年' })
  for (let i = 1; i <= 20; i += 1) {
    index.addEntry({ kind: 'turn', session_id: `filler-${i}`, seq: 1, at: '2026-01-01T00:00:00.000Z', speaker: 'user', text: `无关记录第${i}条，只谈天气与工程` })
  }
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  const current = index.search('我现在住在哪个城市', 3, { now })
  assert.equal(current.candidates[0].id, 'b-new#1')
  assert.ok(current.candidates[0].recencyFactor > current.candidates[1].recencyFactor)
  assert.equal(current.currentStateRerank.applied, true)

  const history = index.search('我当年住在哪个城市', 3, { now })
  const byId = Object.fromEntries(history.candidates.map((candidate) => [candidate.id, candidate.score]))
  assert.equal(byId['a-old#1'], byId['b-new#1'])
  assert.equal(history.currentStateRerank, undefined)
})

await check('作用域（P4-1 M1（原 P2-5））：解析与非法输入拒绝', () => {
  assert.deepEqual(parseScope('Private:Local-User'), { scope: 'private:local-user', kind: 'private', id: 'local-user' })
  assert.equal(parseScope('GROUP:123456').scope, 'group:123456')
  for (const bad of ['', 'private:', 'private', 'other:x', 'group:../x', 'group:a/b', 'group:中文', 'a:b:c']) {
    assert.throws(() => parseScope(bad), (error) => error instanceof ScopeError, `应拒绝 ${JSON.stringify(bad)}`)
  }
  assert.throws(() => parseScope(123), (error) => error instanceof ScopeError)
})

await check('共享记忆中心：作用域物理隔离、导出带 scope、跨作用域导入被拒绝', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cm-center-'))
  try {
    const center = new MemoryCenter(root)
    const priv = await center.storeFor(DEFAULT_SCOPE)
    const group = await center.storeFor('group:123456')
    await priv.put(record({ id: 'm-private', summary: '私聊里的蓝莓' }))
    await group.put(record({ id: 'm-group', summary: '群里的蓝莓' }))
    await priv.saveState()
    await group.saveState()
    assert.deepEqual(priv.list().map((r) => r.id), ['m-private'])
    assert.deepEqual(group.list().map((r) => r.id), ['m-group'])
    assert.equal(priv.get('m-group'), undefined)
    assert.equal(group.get('m-private'), undefined)
    assert.ok((await center.listScopes()).includes('group:123456'))

    const privDoc = await center.exportScope(DEFAULT_SCOPE, { now: NOW })
    assert.equal(privDoc.scope, DEFAULT_SCOPE)
    assert.equal(parseSoul(serializeSoul(privDoc)).scope, DEFAULT_SCOPE)
    await assert.rejects(
      () => center.importScope('group:123456', privDoc, { mode: 'merge' }),
      (error) => error instanceof ScopeError && error.code === 'SCOPE_MISMATCH',
    )
    assert.deepEqual(group.list().map((r) => r.id), ['m-group'])
    const groupDoc = await center.exportScope('group:123456', { now: NOW })
    assert.equal(groupDoc.scope, 'group:123456')
    const audit = await center.readAudit()
    assert.deepEqual(audit.map((entry) => entry.action), ['export', 'export'])
    assert.ok(!JSON.stringify(audit).includes('蓝莓'))
    assert.throws(() => parseScope('group:../../etc'), (error) => error instanceof ScopeError)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('记忆体模型（P1-4）：旧记录补 schema_version 与 memory_type，未来版本不降级', () => {
  const legacy = {
    version: 1,
    records: [
      { id: 'm-model-fact', summary: '事实卡', status: 'valid', facets: { types: ['fact'] } },
      { id: 'm-model-event', summary: '事件卡', status: 'valid', facets: { types: ['event'] } },
      { id: 'm-model-howto', summary: '方法卡', status: 'valid', facets: { types: ['howto'] } },
    ],
  }
  const migrated = migrateRecordsDocument(legacy)
  assert.equal(migrated.version, MEMORY_SCHEMA_VERSION)
  assert.equal(migrated.migrated, true)
  assert.deepEqual(
    migrated.records.map((r) => [r.id, r.schema_version, r.memory_type]),
    [
      ['m-model-fact', MEMORY_SCHEMA_VERSION, 'semantic'],
      ['m-model-event', MEMORY_SCHEMA_VERSION, 'episodic'],
      ['m-model-howto', MEMORY_SCHEMA_VERSION, 'procedural'],
    ],
  )
  assert.equal(migrateRecordsDocument(legacy).changed, false)
  const future = normalizeRecord({ id: 'm-future', summary: '未来卡', status: 'valid', schema_version: MEMORY_SCHEMA_VERSION + 3, memory_type: 'future_kind' })
  assert.equal(future.schema_version, MEMORY_SCHEMA_VERSION + 3)
  assert.equal(future.memory_type, 'future_kind')
})

await check('MemoryStore：旧 records.json 加载时迁移模型，下一次写入以 v2 落盘', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-model-store-'))
  try {
    await writeFile(
      path.join(dir, 'records.json'),
      JSON.stringify({
        version: 1,
        records: [{ id: 'm-legacy', summary: '旧卡', status: 'valid', tier: 'hot', facets: { types: ['howto'] }, keywords: [], links: [] }],
      }),
      'utf8',
    )
    const store = new MemoryStore(dir)
    await store.load()
    assert.equal(store.recordsMigratedFrom, 1)
    assert.equal(store.recordsDocVersion, 2)
    assert.equal(store.get('m-legacy').schema_version, 2)
    assert.equal(store.get('m-legacy').memory_type, 'procedural')
    await store.saveRecords()
    const saved = JSON.parse(await readFile(path.join(dir, 'records.json'), 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.records[0].memory_type, 'procedural')
    const reopened = new MemoryStore(dir)
    await reopened.load()
    assert.equal(reopened.get('m-legacy').schema_version, 2)
    assert.equal(reopened.recordsMigratedFrom, null)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('P1-4 类型策略：显式方法类线索只给方法卡加 boost，普通线索不加分', () => {
  const facets = {
    types: ['fact'],
    occurred_time: { start: null, end: null, precision: 'unknown' },
    places: [],
    people: [],
    objects: [],
    topics: [],
  }
  const proc = record({ id: 'm-type-proc', memory_type: 'procedural', summary: '房间布置步骤：先清空桌面再分类', facets })
  const sem = record({ id: 'm-type-sem', memory_type: 'semantic', summary: '房间布置步骤：先清空桌面再分类', facets })
  const store = fakeStore([proc, sem])
  const asked = recallByCue(store, '房间布置怎么做', config, NOW)
  const askedById = Object.fromEntries(asked.candidates.map((candidate) => [candidate.id, candidate]))
  assert.equal(asked.candidates[0].id, 'm-type-proc')
  assert.equal(askedById['m-type-proc'].memoryType, 'procedural')
  assert.equal(askedById['m-type-proc'].typeLabel, '方法')
  assert.ok(askedById['m-type-proc'].matchScore > askedById['m-type-sem'].matchScore)
  const plain = recallByCue(store, '房间布置', config, NOW)
  const plainById = Object.fromEntries(plain.candidates.map((candidate) => [candidate.id, candidate]))
  assert.equal(plainById['m-type-proc'].matchScore, plainById['m-type-sem'].matchScore)
  assert.equal(plainById['m-type-proc'].typeBoost, 0)
})

await check('P1-4 实体索引：实体命中进入候选字段，多个实体命中优先', () => {
  const facetsFor = (people, places) => ({
    types: ['fact'],
    occurred_time: { start: null, end: null, precision: 'unknown' },
    places,
    people,
    objects: [],
    topics: [],
  })
  const both = record({ id: 'm-entity-both', summary: '周末计划', facets: facetsFor([{ name: '小林' }], [{ name: '海边' }]) })
  const onlyPlace = record({ id: 'm-entity-place', summary: '周末计划', facets: facetsFor([], [{ name: '海边' }]) })
  const store = fakeStore([both, onlyPlace])
  const result = recallByCue(store, '小林去海边', config, NOW)
  const byId = Object.fromEntries(result.candidates.map((candidate) => [candidate.id, candidate]))
  assert.ok(byId['m-entity-both'])
  assert.ok(byId['m-entity-place'])
  assert.equal(byId['m-entity-both'].entityScore, 1)
  assert.equal(byId['m-entity-place'].entityScore, 0.5)
  assert.deepEqual([...byId['m-entity-both'].entities].sort(), ['小林', '海边'])
  assert.equal(result.candidates[0].id, 'm-entity-both')
})

await check('P1-4 工具：memory_remember 接受 memory_type / confidence / importance 并在召回输出中展示', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-model-tool-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    const { ctx, tools } = fakeToolCtx()
    const recallState = { at: 0, cue: '', status: 'not_run', tokens: 0, degraded: null, items: [] }
    registerMemoryTools(ctx, {
      store,
      config: resolveConfig({}),
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState,
      archive: null,
      archiveIndex: null,
      vectorIndex: null,
      extract: null,
    })
    const remember = tools.get('memory_remember')
    const recalled = tools.get('memory_recall')
    const invalid = await remember.execute({ summary: '错误分值', source_excerpt: '错误分值', confidence: 2 })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.error.code, 'invalid_score')
    const saved = await remember.execute({
      summary: '装依赖前先激活虚拟环境',
      source_excerpt: '装依赖前先激活虚拟环境',
      memory_type: 'procedural',
      confidence: 0.78,
      importance: 0.9,
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.memoryType, 'procedural')
    assert.equal(saved.typeLabel, '方法')
    assert.equal(saved.confidence, 0.78)
    assert.equal(saved.importance, 0.9)
    const plainSaved = await remember.execute({ summary: '普通记忆：用户喜欢晴天。', source_excerpt: '普通记忆：用户喜欢晴天。' })
    assert.equal(plainSaved.ok, true)
    assert.equal(Object.hasOwn(plainSaved, 'confidence'), false, '未提供 confidence 时应省略字段')
    assert.equal(Object.hasOwn(plainSaved, 'importance'), false, '未提供 importance 时应省略字段')
    const res = await recalled.execute({ cue: '装依赖之前要做什么' })
    const item = res.items.find((entry) => entry.source === 'card')
    assert.ok(item)
    assert.equal(item.memoryType, 'procedural')
    assert.equal(item.typeLabel, '方法')
    assert.equal(item.confidence, 0.78)
    assert.equal(item.importance, 0.9)
    assert.ok(res.candidates.some((candidate) => candidate.source === 'card' && candidate.memoryType === 'procedural' && candidate.typeLabel === '方法'))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('memory_checkup：只读体检能发现重复 fact_key、悬空 links 与缺出处', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-checkup-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    await store.put(record({ id: 'm-dup-a', fact_key: 'user.city', summary: '用户现在住在甲市' }))
    await store.put(record({ id: 'm-dup-b', fact_key: 'user.city', summary: '用户现在住在乙市' }))
    await store.put(record({ id: 'm-bad-link', summary: '链接坏掉的卡', links: ['m-missing'], source_refs: [] }))
    await store.saveState()
    const beforeRecords = JSON.stringify(store.list())
    const beforeState = JSON.stringify(store.state)
    const { ctx, tools } = fakeToolCtx()
    registerMemoryTools(ctx, {
      store,
      config: resolveConfig({}),
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState: { items: [] },
      archive: null,
      archiveIndex: null,
      vectorIndex: null,
      extract: null,
    })
    const checkup = tools.get('memory_checkup')
    assert.ok(checkup)
    const report = await checkup.execute({})
    assert.equal(report.ok, true)
    assert.equal(report.healthy, false)
    const codes = report.issues.map((issue) => issue.code)
    assert.ok(codes.includes('duplicate_fact_key'))
    assert.ok(codes.includes('dangling_link'))
    assert.ok(codes.includes('missing_source'))
    assert.equal(typeof report.summary, 'string')
    assert.ok(report.summary.length > 0)
    // 只读：体检不得改 records/state，也不得跑生命周期写回。
    assert.equal(JSON.stringify(store.list()), beforeRecords)
    assert.equal(JSON.stringify(store.state), beforeState)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('成长回顾（P3-2）：默认 opt-in 关闭、安静时段与到期规则、文本不泄露来源原文', () => {
  const now = Date.parse('2026-12-25T12:00:00+08:00')
  assert.equal(RECAP_DEFAULTS.enabled, false)
  assert.equal(isRecapDue({ now, lastRecapAt: null, enabled: false, intervalDays: 7 }).due, false)
  assert.equal(isRecapDue({ now, lastRecapAt: now - 8 * DAY, enabled: true, intervalDays: 7 }).due, true)
  assert.equal(isRecapDue({ now, lastRecapAt: now - 6 * DAY, enabled: true, intervalDays: 7 }).due, false)
  assert.equal(isQuietTime(Date.parse('2026-12-25T23:30:00+08:00'), { quietStartHour: 23, quietEndHour: 7, timezone: 'Asia/Shanghai' }), true)
  assert.equal(isQuietTime(now, { quietStartHour: 23, quietEndHour: 7, timezone: 'Asia/Shanghai' }), false)
  const recent = new Date(now - 2 * DAY).toISOString()
  const recap = buildRecap({
    records: [
      record({
        id: 'm-recap-1',
        summary: '近期养成了早睡的习惯',
        source_refs: [{ event_id: 'e1', excerpt: 'SOURCE-EXCERPT-SENTINEL' }],
        created_at: recent,
        last_user_mention_at: recent,
      }),
    ],
    continuity: { base_persona: '测试人格', current_state: '最近在调整作息', state_version: 3, updated_at: recent },
    now,
    since: now - 7 * DAY,
  })
  assert.equal(recap.counts.newCards, 1)
  assert.ok(recap.text.includes('近期养成了早睡的习惯'))
  assert.ok(!recap.text.includes('SOURCE-EXCERPT-SENTINEL'))
  assert.ok(recap.text.length > 0 && recap.text.length <= 4000)
})

await check('memory_recap 工具：生成回顾并维护 last_recap_at；mark_seen=false 不落盘', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-recap-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    const recent = new Date(Date.now() - DAY).toISOString()
    await store.put(record({ id: 'm-recap-tool', summary: '最近开始每天散步', created_at: recent, last_user_mention_at: recent }))
    await store.saveState()
    const { ctx, tools } = fakeToolCtx()
    registerMemoryTools(ctx, {
      store,
      config: resolveConfig({}),
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState: { items: [] },
      archive: null,
      archiveIndex: null,
      vectorIndex: null,
      extract: null,
    })
    const recapTool = tools.get('memory_recap')
    assert.ok(recapTool)
    const first = await recapTool.execute({ days: 7 })
    assert.equal(first.ok, true)
    assert.equal(first.marked, true)
    assert.ok(first.text.includes('每天散步'))
    assert.ok(store.state.last_recap_at)
    const afterFirst = store.state.last_recap_at
    const second = await recapTool.execute({ days: 7, mark_seen: false })
    assert.equal(second.ok, true)
    assert.equal(second.marked, false)
    assert.equal(store.state.last_recap_at, afterFirst)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

await check('快照渲染：易变数字移入尾部统计，召回保持最后，降级标签仅真实降级时出现', () => {
  const snapshot = {
    continuity: { base_persona: '测试人格', current_state: '最近在调整作息', state_version: 3, updated_at: null },
    pinned: [],
    hot: [],
    tokens: {
      mode: 'estimated',
      pinned: 0,
      hot: 10,
      continuity: 10,
      budgets: { pinned: 160, hot: 960, recalled: 480, snapshot: 1600 },
    },
    overflow: { pinned: [], pinnedTotal: 0 },
  }
  const plain = renderSnapshotText(snapshot, null, NOW)
  assert.ok(plain.includes('■ 连续性状态（不参加事件排序）\n基础人格：测试人格\n当前相处状态：最近在调整作息\n'))
  assert.ok(plain.includes('■ 固定事实\n（空）\n■ 活跃记忆\n（空）\n■ 快照统计（v3｜'))
  assert.ok(plain.indexOf('■ 快照统计') < plain.indexOf('■ 本线索召回'))
  assert.ok(plain.trimEnd().endsWith('只有用户给出线索时才调用 memory_recall。）'))
  assert.equal(plain.includes('lexical_fallback'), false)
  assert.equal(plain.includes('（v3，'), false, '版本号不应再出现在连续性标题里')

  const recall = { at: NOW, cue: '测试线索', status: 'matched', tokens: 20, degraded: null, items: [{ line: '- [h1] 合成召回行' }] }
  const recalled = renderSnapshotText(snapshot, recall, NOW)
  assert.ok(recalled.endsWith('- [h1] 合成召回行'))
  assert.ok(recalled.includes('■ 本线索召回（状态 matched，线索「测试线索」）\n- [h1] 合成召回行'))
  assert.equal(recalled.includes('｜降级'), false)
  const degraded = renderSnapshotText(snapshot, { ...recall, degraded: 'archive_index_disabled' }, NOW)
  assert.ok(degraded.includes('｜降级 archive_index_disabled）'))
})

await check('memory_recall：只有弱候选、没有接受条目时返回 not_found；degraded 未降级时省略', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-recall-weak-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    const turns = [{ id: 's1#1', kind: 'turn', session_id: 's1', seq: 1, at: '2026-12-20T10:00:00.000Z', speaker: 'user', text: '用户说胶片有点贵，暂时不买。', system_context: false }]
    for (let i = 1; i <= 30; i += 1) {
      turns.push({ id: `f${i}#1`, kind: 'turn', session_id: `f${i}`, seq: 1, at: '2026-12-01T00:00:00.000Z', speaker: 'user', text: `无关记录第${i}条，只谈天气与工程。`, system_context: false })
    }
    for (const turn of turns) await store.archiveTurn(turn)
    const resolved = resolveConfig({})
    const archiveIndex = new ArchiveIndex(resolved.archiveIndex)
    const { ctx, tools } = fakeToolCtx()
    const recallState = { at: 0, cue: '', status: 'not_run', tokens: 0, degraded: null, items: [] }
    registerMemoryTools(ctx, {
      store,
      config: resolved,
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState,
      archive: null,
      archiveIndex,
      vectorIndex: null,
      extract: null,
    })
    const result = await tools.get('memory_recall').execute({ cue: '南京胶片相机' })
    assert.equal(result.ok, true)
    assert.equal(result.items.length, 0)
    assert.equal(result.status, 'not_found')
    assert.ok(result.candidates.length > 0, '弱候选仍应保留在 candidates 中')
    assert.equal(result.channels.archive.accepted, false)
    assert.equal(Object.hasOwn(result, 'degraded'), false, '未降级时不应输出 degraded 字段（null 会违反输出 schema）')
    assert.equal(recallState.degraded, null)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

console.log('')
console.log(`自检结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  console.log('失败用例：')
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
