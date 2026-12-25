/**
 * 轻量实体索引测试：规范化、facets 提取、索引构建、线索匹配（中文子串 / 拉丁整词 / 最长不重叠 / 短名停用）、
 * 记录评分、实体召回与不修改入参。全部使用合成数据，不读取真实用户数据或归档。
 * 运行：node tests/entity-index.test.mjs
 */
import assert from 'node:assert/strict'

import {
  ENTITY_DIMENSIONS,
  normalizeEntityName,
  entitiesForRecord,
  buildEntityIndex,
  matchCueEntities,
  scoreRecordEntities,
  recallByEntities,
} from '../lib/entity-index.js'

// ---------------------------------------------------------------------------
// 合成数据与断言组运行器
// ---------------------------------------------------------------------------

const rec = (id, facets = {}, extra = {}) => ({
  id,
  status: 'valid',
  schema_version: 2,
  memory_type: 'semantic',
  topic_id: 'topic',
  summary: `合成记忆 ${id}`,
  facets: { types: ['fact'], people: [], places: [], objects: [], topics: [], ...facets },
  keywords: [],
  links: [],
  ...extra,
})

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

let passed = 0
let failed = 0
const failures = []

function test(name, fn) {
  try {
    fn()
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
// 1. 规范化
// ---------------------------------------------------------------------------

console.log('规范化 normalizeEntityName')
test('NFKC、空白折叠、小写与非法输入', () => {
  assert.deepEqual([...ENTITY_DIMENSIONS], ['people', 'places', 'objects', 'topics'])
  assert.equal(normalizeEntityName('  OpenAI  '), 'openai')
  assert.equal(normalizeEntityName('ＡＰＩ'), 'api')
  assert.equal(normalizeEntityName('  ＤＳＨ\t插件　开发\n'), 'dsh 插件 开发')
  assert.equal(normalizeEntityName('①号机'), '1号机')
  assert.equal(normalizeEntityName('iPhone   15  Pro'), 'iphone 15 pro')
  assert.equal(normalizeEntityName('   '), '')
  assert.equal(normalizeEntityName(''), '')
  assert.equal(normalizeEntityName(null), '')
  assert.equal(normalizeEntityName(undefined), '')
  assert.equal(normalizeEntityName(123), '')
  assert.equal(normalizeEntityName({ name: '小明' }), '')
})

// ---------------------------------------------------------------------------
// 2. entitiesForRecord：facets 提取
// ---------------------------------------------------------------------------

console.log('实体提取 entitiesForRecord')
test('字符串与 {name} 对象、同记录去重、保留首次显示名、忽略未知维度', () => {
  const raw = rec('m-facets', {
    people: ['OpenAI', { name: ' 小明 ' }, 'OpenAI', { name: '' }, 42, { label: '无 name' }],
    places: [{ name: '北京' }, '北京', '上海'],
    objects: ['胶片相机', { name: '相机' }],
    topics: ['旅行', ' 旅行 ', { name: '对象不是话题' }],
    types: ['event'],
  })
  const before = JSON.stringify(raw)
  const entities = entitiesForRecord(raw)
  assert.deepEqual(
    entities.map((entity) => entity.key),
    ['people:openai', 'people:小明', 'places:北京', 'places:上海', 'objects:胶片相机', 'objects:相机', 'topics:旅行'],
  )
  assert.deepEqual(entities[0], { kind: 'people', name: 'OpenAI', norm: 'openai', key: 'people:openai' })
  assert.deepEqual(entities[1], { kind: 'people', name: '小明', norm: '小明', key: 'people:小明' })
  assert.deepEqual(entities[6], { kind: 'topics', name: '旅行', norm: '旅行', key: 'topics:旅行' })
  assert.equal(entities.some((entity) => entity.key === 'people:对象不是话题'), false)
  assert.equal(JSON.stringify(raw), before)

  assert.deepEqual(entitiesForRecord(null), [])
  assert.deepEqual(entitiesForRecord({ id: 'x', facets: null }), [])
  assert.deepEqual(entitiesForRecord({ id: 'y', facets: { people: '不是数组' } }), [])
  assert.deepEqual(entitiesForRecord({ id: 'z', facets: { people: ['alice'] } }), [
    { kind: 'people', name: 'alice', norm: 'alice', key: 'people:alice' },
  ])
})

// ---------------------------------------------------------------------------
// 3. buildEntityIndex
// ---------------------------------------------------------------------------

console.log('索引构建 buildEntityIndex')
test('默认只收 valid 且有 id 的卡；同实体汇总 recordIds；重复 id 只收第一条；includeSuperseded 才收历史卡', () => {
  const records = [
    rec('m-a', { people: ['小明', { name: '小明' }], places: ['北京'], objects: ['相机'] }),
    rec('m-b', { people: [{ name: ' 小明 ' }], topics: ['旅行'] }),
    rec('m-c', { people: ['小明'] }, { status: 'superseded', superseded_by: 'm-d', valid_to: '2026-12-30T00:00:00.000Z' }),
    { id: 'm-d', facets: { people: ['小明'] } },
    rec('', { people: ['小明'] }),
    rec('  ', { people: ['小明'] }),
    rec('m-a', { people: ['重复 id 的实体'] }),
    null,
  ]
  const index = buildEntityIndex(records)
  assert.equal(index.recordCount, 2)
  assert.equal(index.byRecord.size, 2)
  assert.deepEqual([...index.byRecord.keys()], ['m-a', 'm-b'])
  assert.deepEqual(
    index.byRecord.get('m-a').map((entity) => entity.key),
    ['people:小明', 'places:北京', 'objects:相机'],
  )
  assert.deepEqual(index.entities.get('people:小明'), {
    key: 'people:小明',
    kind: 'people',
    name: '小明',
    norm: '小明',
    recordIds: ['m-a', 'm-b'],
  })
  assert.equal(index.entities.has('people:重复 id 的实体'), false)
  assert.equal(index.entities.get('topics:旅行').recordIds.includes('m-c'), false)
  assert.equal(index.entities.has('people:重复id的实体'), false)

  const withHistory = buildEntityIndex(records, { includeSuperseded: true })
  assert.equal(withHistory.recordCount, 3)
  assert.deepEqual(withHistory.entities.get('people:小明').recordIds, ['m-a', 'm-b', 'm-c'])
  assert.equal(withHistory.byRecord.has('m-d'), false)
  assert.equal(withHistory.byRecord.has(''), false)

  const named = buildEntityIndex([rec('r-1', { people: ['OpenAI'] }), rec('r-2', { people: ['openai'] })])
  assert.deepEqual(named.entities.get('people:openai'), {
    key: 'people:openai',
    kind: 'people',
    name: 'OpenAI',
    norm: 'openai',
    recordIds: ['r-1', 'r-2'],
  })

  assert.equal(buildEntityIndex(null).recordCount, 0)
  assert.equal(buildEntityIndex([]).entities.size, 0)
  assert.equal(buildEntityIndex(undefined, null).byRecord.size, 0)
})

// ---------------------------------------------------------------------------
// 4. matchCueEntities：基础匹配与拉丁边界
// ---------------------------------------------------------------------------

console.log('线索匹配 matchCueEntities')
const matchIndex = buildEntityIndex([
  rec('m-1', {
    people: ['小明', 'API 设计'],
    places: ['北京'],
    objects: ['API', 'gpt-4', '15', 'OpenAI'],
    topics: ['旅行', '相机'],
  }),
])

test('中文子串匹配、线索大小写与 NFKC；返回 key/kind/name/norm/start/end', () => {
  const matched = matchCueEntities(matchIndex, '我想问一下小明在北京的事')
  assert.deepEqual(
    matched.map((entity) => entity.key),
    ['people:小明', 'places:北京'],
  )
  assert.deepEqual(matched[0], { key: 'people:小明', kind: 'people', name: '小明', norm: '小明', start: 5, end: 7 })
  assert.deepEqual([matched[1].start, matched[1].end], [8, 10])

  // 线索同样做 NFKC + 小写；偏移基于规范化后的线索（用ＡＰＩ做设计 → 用api做设计）
  const fullWidth = matchCueEntities(matchIndex, '用ＡＰＩ做设计')
  assert.deepEqual(
    fullWidth.map((entity) => [entity.key, entity.start, entity.end]),
    [['objects:api', 1, 4]],
  )

  // 「API 设计」与「API」同时命中时只算更长的「API 设计」
  assert.deepEqual(matchCueEntities(matchIndex, 'api 设计').map((entity) => entity.key), ['people:api 设计'])
})

test('拉丁/数字整词边界：api 不匹配 rapid，15 不匹配 150', () => {
  assert.deepEqual(matchCueEntities(matchIndex, 'rapid'), [])
  assert.deepEqual(matchCueEntities(matchIndex, 'rapidapi'), [])
  assert.deepEqual(
    matchCueEntities(matchIndex, 'rapid api').map((entity) => [entity.key, entity.start, entity.end]),
    [['objects:api', 6, 9]],
  )
  assert.deepEqual(matchCueEntities(matchIndex, '用api接口调用').map((entity) => entity.key), ['objects:api'])
  assert.deepEqual(matchCueEntities(matchIndex, 'gpt-4o'), [])
  assert.deepEqual(matchCueEntities(matchIndex, 'gpt-4 模型').map((entity) => entity.key), ['objects:gpt-4'])
  assert.deepEqual(matchCueEntities(matchIndex, '150 元'), [])
  assert.deepEqual(matchCueEntities(matchIndex, '15 元').map((entity) => entity.key), ['objects:15'])
  assert.deepEqual(matchCueEntities(matchIndex, 'OPENAI').map((entity) => entity.key), ['objects:openai'])
  assert.deepEqual(matchCueEntities(matchIndex, 'openai接口').map((entity) => entity.key), ['objects:openai'])
})

// ---------------------------------------------------------------------------
// 5. 最长匹配与重叠
// ---------------------------------------------------------------------------

console.log('最长匹配与重叠')
const overlapIndex = buildEntityIndex([
  rec('o-1', { objects: ['胶片相机', '相机'], people: ['openai', 'open', 'ai'] }),
  rec('o-2', { topics: ['相机'] }),
])

test('最长优先、重叠短名不重复计、跨维度同名各自命中、同实体多次出现只保留首次', () => {
  const longest = matchCueEntities(overlapIndex, '我买了胶片相机')
  assert.deepEqual(
    longest.map((entity) => [entity.key, entity.start, entity.end]),
    [['objects:胶片相机', 3, 7]],
  )

  // 只有「相机」时，objects:相机 与 topics:相机 是两个实体、同一 span 各自命中
  const sameNorm = matchCueEntities(overlapIndex, '相机')
  assert.deepEqual(
    sameNorm.map((entity) => [entity.key, entity.start, entity.end]),
    [['objects:相机', 0, 2], ['topics:相机', 0, 2]],
  )

  // 不重叠的两次出现各自命中；重叠的第二次「相机」被最长匹配吞掉
  const twice = matchCueEntities(overlapIndex, '相机和胶片相机')
  assert.deepEqual(
    twice.map((entity) => entity.key),
    ['objects:相机', 'topics:相机', 'objects:胶片相机'],
  )

  // 拉丁重叠：openai 吞掉 open / ai；分开写则各自命中
  assert.deepEqual(matchCueEntities(overlapIndex, 'openai').map((entity) => entity.key), ['people:openai'])
  assert.deepEqual(
    matchCueEntities(overlapIndex, 'open ai').map((entity) => entity.key),
    ['people:open', 'people:ai'],
  )
  assert.deepEqual(
    matchCueEntities(overlapIndex, 'openai和open').map((entity) => entity.key),
    ['people:openai', 'people:open'],
  )

  const repeatIndex = buildEntityIndex([rec('r-1', { people: ['小明'] })])
  const repeated = matchCueEntities(repeatIndex, '小明和小明')
  assert.equal(repeated.length, 1)
  assert.deepEqual(
    repeated.map((entity) => [entity.key, entity.start, entity.end]),
    [['people:小明', 0, 2]],
  )
})

// ---------------------------------------------------------------------------
// 6. 短名 / 停用名 / 维度过滤 / 空线索
// ---------------------------------------------------------------------------

console.log('短名、停用名、维度过滤与空线索')
const filterIndex = buildEntityIndex([
  rec('f-1', { topics: ['鱼'], objects: ['相机'], people: ['小明'], places: ['北京'] }),
])

test('默认忽略长度 <2 的实体名；minNameLength 可放行', () => {
  assert.deepEqual(matchCueEntities(filterIndex, '鱼和相机').map((entity) => entity.key), ['objects:相机'])
  const allowShort = matchCueEntities(filterIndex, '鱼和相机', { minNameLength: 1 })
  assert.deepEqual(
    allowShort.map((entity) => [entity.key, entity.start, entity.end]),
    [['topics:鱼', 0, 1], ['objects:相机', 2, 4]],
  )
})

test('stopNames（归一化后比较）、kinds、空线索与无效索引', () => {
  assert.deepEqual(
    matchCueEntities(filterIndex, '北京和相机', { stopNames: [' 北京 '] }).map((entity) => entity.key),
    ['objects:相机'],
  )
  assert.deepEqual(matchCueEntities(filterIndex, '北京和相机', { stopNames: ['北京'], kinds: ['places'] }), [])
  assert.deepEqual(
    matchCueEntities(filterIndex, '小明和相机', { kinds: ['people'] }).map((entity) => entity.key),
    ['people:小明'],
  )
  assert.deepEqual(matchCueEntities(filterIndex, '小明和相机', { kinds: [] }), [])
  assert.deepEqual(matchCueEntities(filterIndex, '   '), [])
  assert.deepEqual(matchCueEntities(filterIndex, ''), [])
  assert.deepEqual(matchCueEntities(filterIndex, null), [])
  assert.deepEqual(matchCueEntities(null, '小明'), [])
  assert.deepEqual(matchCueEntities({}, '小明'), [])
})

// ---------------------------------------------------------------------------
// 7. 评分 scoreRecordEntities
// ---------------------------------------------------------------------------

console.log('记录评分 scoreRecordEntities')
const scoreRecords = [
  rec('m-1', { people: ['小明'], objects: ['相机'] }),
  rec('m-2', { people: ['小明'], topics: ['旅行'] }),
  rec('m-3', { objects: ['胶片相机', '相机'] }),
  rec('m-none', { people: ['小红'] }),
]
const scoreIndex = buildEntityIndex(scoreRecords)
const scoreCue = '小明用胶片相机拍相机'
const scoreMatches = matchCueEntities(scoreIndex, scoreCue)

test('分数 = 记录拥有命中实体数 / 线索命中实体总数；返回本记录命中的实体', () => {
  assert.deepEqual(
    scoreMatches.map((entity) => entity.key),
    ['people:小明', 'objects:胶片相机', 'objects:相机'],
  )
  const first = scoreRecordEntities(scoreRecords[0], scoreMatches, scoreIndex)
  assert.equal(first.score, 2 / 3)
  assert.deepEqual(first.matched, [
    { key: 'people:小明', kind: 'people', name: '小明', norm: '小明' },
    { key: 'objects:相机', kind: 'objects', name: '相机', norm: '相机' },
  ])

  const third = scoreRecordEntities(scoreRecords[2], scoreMatches, scoreIndex)
  assert.equal(third.score, 2 / 3)
  assert.deepEqual(
    third.matched.map((entity) => entity.key),
    ['objects:胶片相机', 'objects:相机'],
  )

  assert.equal(scoreRecordEntities(scoreRecords[1], scoreMatches, scoreIndex).score, 1 / 3)
  assert.deepEqual(scoreRecordEntities(scoreRecords[3], scoreMatches, scoreIndex), { score: 0, matched: [] })
  // 不传 index 时直接从 record.facets 现取，结果一致
  assert.equal(scoreRecordEntities(scoreRecords[0], scoreMatches).score, 2 / 3)
})

test('去重计分母、空命中、无效命中、仅 kind+norm 的命中与未入索引记录', () => {
  const duplicated = [scoreMatches[0], scoreMatches[0], scoreMatches[2]]
  // 去重后线索命中 people:小明 + objects:相机 共 2 个；m-2 只拥有小明
  assert.equal(scoreRecordEntities(scoreRecords[1], duplicated, scoreIndex).score, 0.5)

  assert.deepEqual(scoreRecordEntities(scoreRecords[0], [], scoreIndex), { score: 0, matched: [] })
  assert.deepEqual(scoreRecordEntities(null, scoreMatches, scoreIndex), { score: 0, matched: [] })
  assert.deepEqual(scoreRecordEntities(scoreRecords[0], [null, {}, { key: '' }], scoreIndex), { score: 0, matched: [] })

  const fallback = scoreRecordEntities(scoreRecords[0], [{ kind: 'objects', norm: '相机' }], scoreIndex)
  assert.equal(fallback.score, 1)
  assert.deepEqual(fallback.matched, [{ key: 'objects:相机', kind: 'objects', name: '相机', norm: '相机' }])

  // 历史卡没进默认索引，也能按 record.facets 现取评分
  const old = rec('m-old-score', { people: ['小明'] }, { status: 'superseded' })
  const oldScore = scoreRecordEntities(old, scoreMatches, scoreIndex)
  assert.equal(oldScore.score, 1 / 3)
  assert.deepEqual(oldScore.matched.map((entity) => entity.key), ['people:小明'])
})

// ---------------------------------------------------------------------------
// 8. 实体召回 recallByEntities
// ---------------------------------------------------------------------------

console.log('实体召回 recallByEntities')
const recallRecords = [
  rec('m-1', { people: ['小明'], objects: ['相机'] }),
  rec('m-2', { people: ['小明'], topics: ['旅行'] }),
  rec('m-3', { objects: ['胶片相机', '相机'] }),
  rec('m-old', { people: ['小明'] }, { status: 'superseded' }),
  rec('m-none', { people: ['小红'] }),
  { id: 'm-nostatus', facets: { people: ['小明'] } },
]

test('store.list() 与数组输入：只返回有命中的记录，按分数与 recordId 稳定排序，不返回正文', () => {
  const fakeStore = { list: () => recallRecords }
  const result = recallByEntities(fakeStore, scoreCue)
  assert.deepEqual(
    result.matchedEntities.map((entity) => entity.key),
    ['people:小明', 'objects:胶片相机', 'objects:相机'],
  )
  assert.deepEqual(
    result.candidates.map((candidate) => [candidate.recordId, candidate.score]),
    [
      ['m-1', 2 / 3],
      ['m-3', 2 / 3],
      ['m-2', 1 / 3],
    ],
  )
  assert.deepEqual(
    result.candidates[0].entities.map((entity) => entity.key),
    ['people:小明', 'objects:相机'],
  )
  assert.deepEqual(
    result.candidates[1].entities.map((entity) => entity.key),
    ['objects:胶片相机', 'objects:相机'],
  )
  for (const candidate of result.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ['entities', 'recordId', 'score'])
    assert.equal('summary' in candidate, false)
  }
  assert.equal(JSON.stringify(result).includes('合成记忆'), false)
  assert.equal(result.candidates.some((candidate) => candidate.recordId === 'm-old'), false)
  assert.equal(result.candidates.some((candidate) => candidate.recordId === 'm-nostatus'), false)

  const fromArray = recallByEntities(recallRecords, scoreCue)
  assert.deepEqual(fromArray, result)
})

test('includeSuperseded、maxCandidates、预建索引与空线索', () => {
  const withHistory = recallByEntities(recallRecords, scoreCue, { includeSuperseded: true })
  assert.ok(withHistory.candidates.some((candidate) => candidate.recordId === 'm-old' && candidate.score === 1 / 3))
  assert.equal(withHistory.candidates.some((candidate) => candidate.recordId === 'm-nostatus'), false)

  const limited = recallByEntities(recallRecords, scoreCue, { maxCandidates: 1 })
  assert.deepEqual(
    limited.candidates.map((candidate) => candidate.recordId),
    ['m-1'],
  )

  const index = buildEntityIndex(recallRecords)
  const fromIndex = recallByEntities(index, scoreCue)
  assert.deepEqual(fromIndex, recallByEntities(recallRecords, scoreCue))
  const fromOptionsIndex = recallByEntities(null, scoreCue, { index })
  assert.deepEqual(fromOptionsIndex, fromIndex)

  assert.deepEqual(recallByEntities(recallRecords, '   '), { matchedEntities: [], candidates: [] })
  assert.deepEqual(recallByEntities(null, '小明'), { matchedEntities: [], candidates: [] })
  assert.deepEqual(recallByEntities(recallRecords, '完全不相关的话'), { matchedEntities: [], candidates: [] })
})

// ---------------------------------------------------------------------------
// 9. 纯函数与不修改入参
// ---------------------------------------------------------------------------

console.log('纯函数与不修改入参')
test('build / match / score / recall 全程不修改记录、索引与命中列表（冻结输入也不报错）', () => {
  const records = [
    rec('p-1', { people: [{ name: '小明' }], objects: ['胶片相机', '相机'], topics: ['旅行'] }, { keywords: ['相机'] }),
    rec('p-2', { people: ['小明'] }, { status: 'superseded', superseded_by: 'p-1', valid_to: '2026-12-31T00:00:00.000Z' }),
  ]
  deepFreeze(records)
  const index = buildEntityIndex(records, deepFreeze({ includeSuperseded: false }))
  const matchOptions = deepFreeze({ minNameLength: 2, stopNames: ['旅行'], kinds: ['people', 'objects'] })
  const matched = matchCueEntities(index, '小明用胶片相机拍相机', matchOptions)
  assert.equal(matched.length, 3)
  assert.equal(matched.some((entity) => entity.key === 'topics:旅行'), false)

  const snapshot = () =>
    JSON.stringify({
      matched,
      entities: [...index.entities.values()],
      byRecord: [...index.byRecord.entries()],
      records,
    })
  const before = snapshot()

  const scored = scoreRecordEntities(records[0], matched, index)
  assert.equal(scored.score, 1)
  assert.deepEqual(
    scored.matched.map((entity) => entity.key),
    ['people:小明', 'objects:胶片相机', 'objects:相机'],
  )
  const recalled = recallByEntities(records, '小明用胶片相机拍相机', { ...matchOptions, maxCandidates: 2 })
  assert.deepEqual(
    recalled.candidates.map((candidate) => [candidate.recordId, candidate.score]),
    [['p-1', 1]],
  )
  const fromStore = recallByEntities({ list: () => records }, '小明', matchOptions)
  assert.equal(fromStore.candidates.length, 1)
  assert.equal(fromStore.candidates[0].recordId, 'p-1')

  assert.equal(snapshot(), before)
})

console.log('')
console.log(`entity-index 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
