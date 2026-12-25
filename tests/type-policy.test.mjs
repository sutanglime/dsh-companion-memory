/**
 * P1-4 记忆类型召回策略测试（lib/type-policy.js）。
 * 运行：node tests/type-policy.test.mjs
 * 只使用合成数据；不读写磁盘、不联网、不依赖时钟。
 */
import assert from 'node:assert/strict'

import { deriveMemoryType } from '../lib/model.js'
import {
  EPISODIC_CUES,
  INTENT_PRIORITY,
  PROCEDURAL_CUES,
  TYPE_LABELS,
  TYPE_MATCH_BOOST,
  boostMatchScore,
  describeTypePolicy,
  detectTypeIntent,
  recordMemoryType,
  typeLabel,
  typeMatch,
} from '../lib/type-policy.js'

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

function record(overrides = {}) {
  return {
    id: 'm-1',
    summary: '合成记忆',
    status: 'valid',
    tier: 'hot',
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

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

const semanticRecord = record({ id: 'm-fact', summary: '主人喜欢米饭', memory_type: 'semantic', facets: { types: ['fact'] } })
const episodicRecord = record({ id: 'm-event', summary: '那次去杭州看荷花', memory_type: 'episodic', facets: { types: ['event'] } })
const proceduralRecord = record({ id: 'm-howto', summary: '蒸米饭的步骤', memory_type: 'procedural', facets: { types: ['howto'] } })

console.log('标签')
test('TYPE_LABELS / typeLabel：三类中文标签，未知与空值安全回退「事实」', () => {
  assert.deepEqual({ ...TYPE_LABELS }, { semantic: '事实', episodic: '经历', procedural: '方法' })
  assert.ok(Object.isFrozen(TYPE_LABELS))
  assert.equal(typeLabel('semantic'), '事实')
  assert.equal(typeLabel('episodic'), '经历')
  assert.equal(typeLabel('procedural'), '方法')
  assert.equal(typeLabel(' PROCEDURAL '), '方法')
  assert.equal(typeLabel('quantum'), '事实')
  assert.equal(typeLabel(''), '事实')
  assert.equal(typeLabel(null), '事实')
  assert.equal(typeLabel(undefined), '事实')
  assert.equal(typeLabel(123), '事实')
  assert.equal(typeLabel('constructor'), '事实') // 不命中原型链
  assert.equal(typeLabel('__proto__'), '事实')
})

console.log('显式意图识别')
test('detectTypeIntent：显式方法类线索 → procedural', () => {
  for (const cue of ['这个怎么做', '如何蒸米饭', '步骤是什么', '有什么方法', '教我一下', '流程是怎样的', '有没有技巧', '怎样做红烧肉', '怎么办', '做法', '教程', '如何', '怎么']) {
    const result = detectTypeIntent(cue)
    assert.equal(result.type, 'procedural', cue)
    assert.ok(result.matched.length > 0, cue)
    assert.equal(result.secondary, null, cue)
  }
  assert.deepEqual(detectTypeIntent('怎么做').matched, ['怎么做'])
  assert.deepEqual(detectTypeIntent('如何做').matched, ['如何做'])
  assert.deepEqual(detectTypeIntent('怎样做').matched, ['怎样做'])
  assert.deepEqual(detectTypeIntent('教我一下').matched, ['教我'])
})

test('detectTypeIntent：显式经历类线索 → episodic', () => {
  for (const cue of ['那次是什么时候', '哪天下雨的', '当时的情况', '那天发生了什么', '日期是哪一天', '几月几号去的', '以前的一次旅行', '发生过什么', '啥时候', '何时']) {
    const result = detectTypeIntent(cue)
    assert.equal(result.type, 'episodic', cue)
    assert.ok(result.matched.length > 0, cue)
    assert.equal(result.secondary, null, cue)
  }
  // 最长匹配去重：「几月几号」不会再重复命中「几号」
  assert.deepEqual(detectTypeIntent('几月几号去的').matched, ['几月几号'])
  // 命中词按在 cue 中出现的顺序返回
  assert.deepEqual(detectTypeIntent('日期是哪一天').matched, ['日期', '哪一天'])
  assert.deepEqual(detectTypeIntent('什么时候发生了什么').matched, ['什么时候', '发生了什么'])
})

test('detectTypeIntent：无显式意图不默认 semantic，返回 null；评价类「怎么」不误判', () => {
  for (const cue of ['上次那个猫', '那盆绿萝', '你还记得吗', '今天好累', '外面在下雨', '', '   ', null, undefined, 123]) {
    const result = detectTypeIntent(cue)
    assert.equal(result.type, null, String(cue))
    assert.deepEqual(result.matched, [])
    assert.equal(result.secondary, null)
  }
  assert.equal(detectTypeIntent('我记得你爱吃米饭').type, null)
  assert.equal(detectTypeIntent('心情怎么样').type, null) // 「怎么样」是评价，不是做法
  assert.equal(detectTypeIntent('上次那个怎么样').type, null)
  assert.equal(detectTypeIntent('你觉得这个怎么样').type, null)
  assert.equal(detectTypeIntent('当时怎么回事').type, 'episodic') // 「怎么回事」被遮罩，但「当时」给出 episodic
  assert.equal(detectTypeIntent('怎么回事').type, null)
  assert.equal(detectTypeIntent('这个菜怎么样做').type, 'procedural') // 「怎么样做」仍是做法问句
  assert.equal(detectTypeIntent('怎么样才能更快').type, 'procedural')
})

test('detectTypeIntent：双意图/混合线索时 procedural 优先，结果确定且可重复', () => {
  assert.deepEqual([...INTENT_PRIORITY], ['procedural', 'episodic'])
  assert.ok(Object.isFrozen(INTENT_PRIORITY))

  const mixed = detectTypeIntent('当时是怎么做的')
  assert.equal(mixed.type, 'procedural')
  assert.deepEqual(mixed.matched, ['怎么做'])
  assert.deepEqual(mixed.secondary, { type: 'episodic', matched: ['当时'] })
  assert.deepEqual(detectTypeIntent('当时是怎么做的'), mixed)

  const teaching = detectTypeIntent('那次教我步骤')
  assert.equal(teaching.type, 'procedural')
  assert.deepEqual(teaching.matched, ['教我', '步骤'])
  assert.deepEqual(teaching.secondary, { type: 'episodic', matched: ['那次'] })

  const both = detectTypeIntent('什么时候该用什么方法')
  assert.equal(both.type, 'procedural')
  assert.deepEqual(both.matched, ['方法'])
  assert.deepEqual(both.secondary, { type: 'episodic', matched: ['什么时候'] })

  const onlyEpisodic = detectTypeIntent('那次是怎么回事')
  assert.equal(onlyEpisodic.type, 'episodic')
  assert.deepEqual(onlyEpisodic.matched, ['那次'])
  assert.equal(onlyEpisodic.secondary, null)

  const onlyProcedural = detectTypeIntent('教我步骤')
  assert.equal(onlyProcedural.type, 'procedural')
  assert.equal(onlyProcedural.secondary, null)
})

console.log('类型匹配与 boost')
test('typeMatch：无显式意图时，任何类型的 boost 恒为 0，分数原样不变', () => {
  const cues = ['上次那个猫', '你还记得吗', '今天好累', '', '心情怎么样', '怎么回事']
  const records = [semanticRecord, episodicRecord, proceduralRecord, record({ memory_type: 'quantum' }), null]
  for (const cue of cues) {
    for (const rec of records) {
      const result = typeMatch(rec, cue)
      assert.equal(result.intent, null)
      assert.equal(result.matched, false)
      assert.equal(result.boost, 0)
      assert.equal(boostMatchScore(0.42, rec, cue), 0.42)
    }
  }
})

test('typeMatch：procedural 线索只给 procedural 卡 boost，semantic / episodic 卡为 0', () => {
  const cue = '蒸米饭要多久，步骤是什么'
  assert.equal(detectTypeIntent(cue).type, 'procedural')
  assert.deepEqual(typeMatch(proceduralRecord, cue), {
    intent: 'procedural',
    recordType: 'procedural',
    matched: true,
    boost: TYPE_MATCH_BOOST,
  })
  for (const rec of [semanticRecord, episodicRecord]) {
    const result = typeMatch(rec, cue)
    assert.equal(result.intent, 'procedural')
    assert.equal(result.recordType, rec.memory_type)
    assert.equal(result.matched, false)
    assert.equal(result.boost, 0)
  }
  assert.equal(boostMatchScore(0.5, proceduralRecord, cue), 0.5 + TYPE_MATCH_BOOST)
  assert.equal(boostMatchScore(0.5, semanticRecord, cue), 0.5)
})

test('typeMatch：episodic 线索对称，只给 episodic 卡 boost', () => {
  const cue = '那次去杭州是什么时候'
  assert.equal(detectTypeIntent(cue).type, 'episodic')
  assert.deepEqual(typeMatch(episodicRecord, cue), {
    intent: 'episodic',
    recordType: 'episodic',
    matched: true,
    boost: TYPE_MATCH_BOOST,
  })
  for (const rec of [semanticRecord, proceduralRecord]) {
    const result = typeMatch(rec, cue)
    assert.equal(result.intent, 'episodic')
    assert.equal(result.recordType, rec.memory_type)
    assert.equal(result.matched, false)
    assert.equal(result.boost, 0)
  }
  assert.equal(boostMatchScore(0.6, episodicRecord, cue), 0.6 + TYPE_MATCH_BOOST)
  assert.equal(boostMatchScore(0.6, proceduralRecord, cue), 0.6)
})

test('typeMatch：无 memory_type 的旧卡按 facets 推导后仍能拿到 boost', () => {
  const legacyEpisodic = record({ id: 'old-event', facets: { types: ['event'] } })
  const legacyProcedural = record({ id: 'old-howto', facets: { types: ['howto'] } })
  assert.equal(typeMatch(legacyEpisodic, '那天发生了什么').boost, TYPE_MATCH_BOOST)
  assert.equal(typeMatch(legacyEpisodic, '那天发生了什么').recordType, 'episodic')
  assert.equal(typeMatch(legacyProcedural, '教我步骤').boost, TYPE_MATCH_BOOST)
  assert.equal(typeMatch(legacyProcedural, '教我步骤').recordType, 'procedural')
  // 混合旧 types：howto 优先（与 model.js 一致）
  const mixedLegacy = record({ facets: { types: ['event', 'skill'] } })
  assert.equal(recordMemoryType(mixedLegacy), 'procedural')
  assert.equal(typeMatch(mixedLegacy, '教我步骤').boost, TYPE_MATCH_BOOST)
})

test('recordMemoryType：与 model.deriveMemoryType 一致，未知类型/空记录安全回退', () => {
  const cases = [
    [record({ facets: { types: ['fact'] } }), 'semantic'],
    [record({ facets: { types: ['preference'] } }), 'semantic'],
    [record({ facets: { types: ['event'] } }), 'episodic'],
    [record({ facets: { types: ['experience'] } }), 'episodic'],
    [record({ facets: { types: ['howto'] } }), 'procedural'],
    [record({ facets: { types: ['skill'] } }), 'procedural'],
    [record({ facets: { types: ['event', 'howto'] } }), 'procedural'],
    [record({ facets: { types: [] } }), 'semantic'],
    [record({ facets: null }), 'semantic'],
    [record({ memory_type: 'episodic', facets: { types: ['howto'] } }), 'episodic'],
    [record({ memory_type: 'quantum', facets: { types: ['event'] } }), 'episodic'],
    [record({ memory_type: 'quantum', facets: { types: [] } }), 'semantic'],
    [null, 'semantic'],
    [undefined, 'semantic'],
    [{}, 'semantic'],
  ]
  for (const [rec, expected] of cases) {
    assert.equal(recordMemoryType(rec), expected)
    assert.equal(recordMemoryType(rec), deriveMemoryType(rec))
  }
  // 未知类型记录：回退 semantic，拿到的是 semantic 的 boost 规则（不做未知类型加分）
  const weird = record({ memory_type: 'quantum', facets: { types: [] } })
  assert.deepEqual(typeMatch(weird, '怎么做'), { intent: 'procedural', recordType: 'semantic', matched: false, boost: 0 })
  assert.equal(typeMatch(null, '怎么做').recordType, 'semantic')
  assert.equal(typeMatch(undefined, '那次是什么时候').boost, 0)
})

test('TYPE_MATCH_BOOST 是 0.04–0.06 的小常数，只翻转相近分数', () => {
  assert.equal(typeof TYPE_MATCH_BOOST, 'number')
  assert.ok(Number.isFinite(TYPE_MATCH_BOOST))
  assert.ok(TYPE_MATCH_BOOST >= 0.04 && TYPE_MATCH_BOOST <= 0.06)
  assert.equal(TYPE_MATCH_BOOST, 0.05)
  const cue = '怎么做'
  // 相近分数：procedural 0.78 + 0.05 = 0.83 > semantic 0.80 → 翻转
  const near = { semantic: boostMatchScore(0.80, semanticRecord, cue), procedural: boostMatchScore(0.78, proceduralRecord, cue) }
  assert.ok(near.procedural > near.semantic)
  // 差距大于 boost：semantic 0.90 vs procedural 0.78 + 0.05 = 0.83 → 不翻转
  const far = { semantic: boostMatchScore(0.90, semanticRecord, cue), procedural: boostMatchScore(0.78, proceduralRecord, cue) }
  assert.ok(far.procedural < far.semantic)
  // 不封顶：最高 0.98 + 0.05 = 1.03（≤ 1.05），不制造 1.0 并列
  assert.equal(boostMatchScore(0.98, proceduralRecord, cue), 0.98 + TYPE_MATCH_BOOST)
  assert.ok(boostMatchScore(0.98, proceduralRecord, cue) <= 1.05)
  // 非有限分数安全按 0 处理
  assert.equal(boostMatchScore(Number.NaN, proceduralRecord, cue), TYPE_MATCH_BOOST)
  assert.equal(boostMatchScore(undefined, semanticRecord, cue), 0)
})

test('纯度：不修改入参 record / cue / intent / score，可重复调用', () => {
  const rec = deepFreeze(
    record({
      id: 'm-frozen',
      summary: '合成：蒸米饭的步骤',
      memory_type: 'procedural',
      facets: { types: ['howto'], people: ['阿元'], topics: ['做饭'] },
      keywords: ['米饭'],
    }),
  )
  const before = JSON.stringify(rec)
  assert.equal(typeMatch(rec, '教我步骤').boost, TYPE_MATCH_BOOST)
  assert.equal(recordMemoryType(rec), 'procedural')
  assert.equal(boostMatchScore(0.5, rec, '教我步骤'), 0.5 + TYPE_MATCH_BOOST)
  assert.equal(boostMatchScore(0.5, rec, '教我步骤', deepFreeze(detectTypeIntent('教我步骤'))), 0.5 + TYPE_MATCH_BOOST)
  assert.equal(JSON.stringify(rec), before)

  const cue = '教我步骤'
  const intent = deepFreeze(detectTypeIntent(cue))
  const intentBefore = JSON.stringify(intent)
  assert.equal(typeMatch(rec, cue, intent).boost, TYPE_MATCH_BOOST)
  assert.equal(JSON.stringify(intent), intentBefore)

  // 返回的数组与对象每次都是新的，外部改动不影响后续结果
  const first = detectTypeIntent('教我步骤')
  first.matched.push('篡改')
  assert.deepEqual(detectTypeIntent('教我步骤').matched, ['教我', '步骤'])
  const firstMatch = typeMatch(rec, cue)
  firstMatch.boost = 99
  assert.equal(typeMatch(rec, cue).boost, TYPE_MATCH_BOOST)
  // 词表常量被冻结
  assert.ok(Object.isFrozen(PROCEDURAL_CUES))
  assert.ok(Object.isFrozen(EPISODIC_CUES))
})

test('typeMatch：可传入预计算的 intent（lead 逐条循环复用），语义清晰', () => {
  const cue = '那次是怎么回事'
  const intent = detectTypeIntent(cue)
  assert.equal(intent.type, 'episodic')
  assert.deepEqual(typeMatch(episodicRecord, cue, intent), typeMatch(episodicRecord, cue))
  assert.deepEqual(typeMatch(proceduralRecord, cue, intent), typeMatch(proceduralRecord, cue))
  // 传入「无意图」的 intent 时不会重新识别 cue
  const none = { type: null, matched: [] }
  assert.equal(typeMatch(proceduralRecord, '教我步骤', none).boost, 0)
  // 非法/不完整 intent 安全退化，不加分也不抛错
  assert.equal(typeMatch(proceduralRecord, '教我步骤', null).boost, 0)
  assert.equal(typeMatch(proceduralRecord, '教我步骤', { type: 'semantic' }).boost, 0)
  assert.equal(typeMatch(proceduralRecord, '教我步骤', 'procedural').boost, 0)
})

console.log('集成演练与自描述')
test('集成演练：boost 只改同 strong 桶内排序，不改变无意图排序与 strong', () => {
  // 模拟引擎：strong 先于分数；无意图时顺序与 raw 完全一致
  const candidates = [
    { id: 'a', record: semanticRecord, raw: 0.80, strong: true }, // 强命中（两个维度）
    { id: 'b', record: proceduralRecord, raw: 0.78, strong: false },
    { id: 'c', record: semanticRecord, raw: 0.80, strong: false },
  ]
  const sort = (rows) =>
    rows
      .map((row) => ({ id: row.id, strong: row.strong, score: row.score }))
      .sort((x, y) => (x.strong !== y.strong ? (x.strong ? -1 : 1) : y.score - x.score || (x.id < y.id ? -1 : 1)))

  // 无显式意图：boost 恒 0，顺序 = raw 顺序（a 强命中第一，c 与 b 按分数）
  const plainRows = candidates.map((row) => ({ ...row, score: boostMatchScore(row.raw, row.record, '你还记得吗') }))
  assert.deepEqual(sort(plainRows).map((row) => row.id), ['a', 'c', 'b'])
  assert.ok(plainRows.every((row) => row.score === candidates.find((c) => c.id === row.id).raw))

  // procedural 线索：b 同桶内 0.78 → 0.83 超过 c 的 0.80，但仍排在 strong 的 a 之后
  const boostRows = candidates.map((row) => ({ ...row, score: boostMatchScore(row.raw, row.record, '教我步骤') }))
  assert.deepEqual(sort(boostRows).map((row) => row.id), ['a', 'b', 'c'])
  assert.equal(boostRows.find((row) => row.id === 'a').score, 0.80)
  assert.equal(boostRows.find((row) => row.id === 'b').score, 0.78 + TYPE_MATCH_BOOST)
  assert.equal(boostRows.find((row) => row.id === 'c').score, 0.80)
})

test('describeTypePolicy：返回冻结的策略快照，包含标签、boost、词表、优先序与接入要点', () => {
  const policy = describeTypePolicy()
  assert.ok(Object.isFrozen(policy))
  assert.equal(policy.version, 1)
  assert.equal(policy.boost, TYPE_MATCH_BOOST)
  assert.deepEqual(policy.labels, TYPE_LABELS)
  assert.deepEqual([...policy.intentPriority], ['procedural', 'episodic'])
  for (const cue of ['怎么', '如何', '步骤', '方法', '教我', '流程', '技巧', '怎样做', '怎么做']) {
    assert.ok(policy.proceduralCues.includes(cue), cue)
  }
  for (const cue of ['什么时候', '哪天', '那次', '当时', '那天', '日期', '几月几号', '以前的一次', '发生过什么']) {
    assert.ok(policy.episodicCues.includes(cue), cue)
  }
  assert.ok(Object.isFrozen(policy.proceduralCues))
  assert.ok(policy.nonProceduralPatterns.length > 0)
  assert.ok(policy.nonProceduralPatterns.some((source) => source.includes('怎么回事')))
  assert.ok(Array.isArray(policy.integrationNotes) && policy.integrationNotes.length >= 3)
  assert.ok(policy.integrationNotes.some((note) => note.includes('detectTypeIntent(cue)')))
  assert.ok(policy.integrationNotes.some((note) => note.includes('strong')))
})

console.log('')
console.log(`type-policy 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
