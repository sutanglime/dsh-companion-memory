/**
 * 记忆卡召回分层门控回归（lib/card-gating.js + lib/engine.js recallByCue）。
 *
 * 运行：node tests/card-gating.test.mjs
 * 全部为合成卡片与合成线索：不读真实用户记忆数据、不写磁盘、不依赖 LLM / 向量 / 运行环境分词器。
 *
 * 背景：记忆卡摘要几乎都以「用户」开头。旧行为下，普通（非 strong）卡只要和线索共享「用户」这类泛词，
 * matchScore≈0.03 也会进入 items；而直接设 0.12 这样的单一阈值又会误杀合法的低重叠改写。
 *
 * 选定的分层规则（见 lib/card-gating.js 顶部注释）：
 *   1) strong（≥2 维度命中 / ≥6 字原文引用 / ≥2 实体命中）→ 接受；
 *      其中 quote 与多实体命中不受「必须有实词重合」限制；
 *   2) 维度命中（facets / keywords 至少一个维度命中）+ 至少一个实词重合 → 接受（不受分数阈值限制）；
 *   3) 纯词面（只在摘要正文里字面重合）+ 至少一个实词重合 + matchScore ≥ minCardMatchScore → 接受；
 *   4) 其余拒绝；被拒的弱候选仍留在 candidates（accepted:false），但绝不进入 items / status。
 *
 * 校准表（默认配置，合成卡片；2026-12-27 实测）：
 *   ┌────────────────────────────┬────────────┬────────┬──────────────┬──────────────────────────────┐
 *   │ 用例                       │ matchScore │ strong │ matched 维度 │ 门控                         │
 *   ├────────────────────────────┼────────────┼────────┼──────────────┼──────────────────────────────┤
 *   │ cu-home（合法低重叠）      │ 0.1000     │ false  │ []           │ lexical 接受（实词：住在）   │
 *   │ cu-pref（合法低重叠）      │ 0.0696     │ false  │ []           │ lexical 接受（实词：早上）   │
 *   │ cg-venv（合法）            │ 0.4769     │ false  │ [topics]     │ dimension 接受               │
 *   │ P1-4 工具卡（合法低重叠）  │ 0.1000     │ false  │ []           │ lexical 接受（装依/依赖）    │
 *   │ 泛词噪声（live 形态）      │ 0.0286     │ false  │ []           │ rejected / generic_only      │
 *   │ 稀疏弱卡（共享「用户」）   │ 0.0571     │ false  │ []           │ rejected / generic_only      │
 *   │ 稀疏弱卡 2（超阈值泛词）   │ 0.0727     │ false  │ []           │ rejected / generic_only      │
 *   │ 泛词关键词命中 topics      │ 0.2286     │ false  │ [topics]     │ rejected / generic_only      │
 *   │ 停用词跨界碎片（框架句）   │ 0.2857     │ false  │ []           │ rejected / generic_only      │
 *   │ 单字用户弱卡（0.0615）     │ 0.0615     │ false  │ []           │ rejected / generic_only      │
 *   └────────────────────────────┴────────────┴────────┴──────────────┴──────────────────────────────┘
 * 阈值 0.065 落在稀疏泛词噪声上限 0.0615 与合法最低 0.0696 之间；但噪声与合法只差约 0.008，
 * 所以真正的第一道闸是「必须有实词重合」，阈值只是纯词面层的第二道闸（0.0727 的泛词噪声即由第一道闸拦下）。
 */
import assert from 'node:assert/strict'

import {
  CARD_GATING_DEFAULTS,
  CARD_GENERIC_TOKENS,
  countSharedTokens,
  evaluateCardGate,
  meaningfulTokens,
} from '../lib/card-gating.js'
import { recallByCue, resolveConfig } from '../lib/engine.js'

const NOW = Date.parse('2026-10-27T12:00:00+08:00')
const DAY = 86400000

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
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

function near(actual, expected, tolerance, label) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tolerance,
    `${label}: 期望 ${expected} ±${tolerance}，实际 ${actual}`,
  )
}

/** 构造一条与 MemoryStore 归一化后形状一致的合成记忆卡（只含测试需要用到的字段）。 */
function card(id, spec = {}) {
  return {
    id,
    status: 'valid',
    tier: 'cold',
    stage: 'cold',
    summary: spec.summary ?? '',
    keywords: spec.keywords ?? [],
    source_refs: [{ event_id: `${id}-e`, excerpt: spec.source_excerpt ?? spec.summary ?? '' }],
    created_at: NOW - DAY,
    last_user_mention_at: NOW - DAY,
    mention_events: [],
    pinned: false,
    recall_only: false,
    facets: {
      types: spec.types ?? [],
      occurred_time: spec.occurred_time ?? { precision: 'unknown' },
      places: (spec.places ?? []).map((name) => ({ name })),
      people: (spec.people ?? []).map((name) => ({ name })),
      objects: (spec.objects ?? []).map((name) => ({ name })),
      topics: spec.topics ?? [],
    },
  }
}

/** 只读最小 store：recallByCue 只调用 list()/{ state }。 */
function fakeStore(records) {
  return { list: () => records, state: {} }
}

function recall(records, cue, selectionOverride) {
  const config = resolveConfig(selectionOverride ? { selection: selectionOverride } : {})
  return recallByCue(fakeStore(records), cue, config, NOW)
}

// ---------------------------------------------------------------------------
// 合成卡片（合法低重叠 / strong / 维度命中）
// ---------------------------------------------------------------------------

// 与 eval/dynamics-cases.json 的 cu-home 新卡同构（合成数据）。
const homeCard = card('m-home', {
  summary: '用户已从杭州搬到成都高新区，现在住在成都',
  types: ['fact'],
  keywords: ['成都', '搬家', '居住'],
  places: ['成都'],
  topics: ['居住'],
  source_excerpt: '我上个月从杭州搬到成都高新区了，现在住在成都。',
})
const HOME_CUE = '我现在住在哪个城市？'

// 与 eval/dynamics-cases.json 的 cu-pref 新卡同构（合成数据）。
const prefCard = card('m-pref', {
  summary: '用户不再喝咖啡，改成每天早上喝热豆浆',
  types: ['preference'],
  keywords: ['热豆浆', '豆浆', '早餐'],
  objects: ['热豆浆'],
  topics: ['饮品'],
  source_excerpt: '我现在不喝咖啡了，改成每天早上喝热豆浆，冰美式戒掉了。',
})
const PREF_CUE = '我现在早上喝什么？'

// 与 eval/dynamics-cases.json 的 cg-venv-near 卡同构（合成数据）。
const venvCard = card('m-venv', {
  summary: '用 Python 虚拟环境装依赖前先激活 .venv，否则 pip 会装到系统 Python 里',
  types: ['howto'],
  keywords: ['venv', '虚拟环境', 'pip', '依赖', 'python'],
  topics: ['python', '环境'],
  source_excerpt: '装依赖之前一定要先激活 .venv',
})
const VENV_CUE = '用虚拟环境装 pip 依赖前要先激活什么？'

// 与 selfcheck「P1-4 工具」用例同构：无 keywords、无 facets 的普通卡，纯词面低重叠。
const toolCard = card('m-tool', {
  summary: '装依赖前先激活虚拟环境',
  source_excerpt: '装依赖前先激活虚拟环境',
})
const TOOL_CUE = '装依赖之前要做什么'

// 两个实词都只在摘要里（memory-center 风格）。
const balconyCard = card('m-balcony', {
  summary: '阳台上的蓝莓熟了，私聊记录',
  source_excerpt: '阳台上的蓝莓熟了',
})

const placeCard = card('m-place', {
  summary: '用户上周去了杭州看展',
  types: ['experience'],
  places: ['杭州'],
  source_excerpt: '上周去杭州看展',
})

const keywordCard = card('m-keyword', {
  summary: '周末露营要带天幕和折叠椅',
  types: ['howto'],
  keywords: ['露营', '天幕'],
  topics: ['户外'],
  source_excerpt: '周末露营要带天幕',
})

// 地点 + 物品两个维度：strong。
const strongCard = card('m-strong', {
  summary: '2019年10月在南京旅行时买了一台胶片相机',
  types: ['experience'],
  keywords: ['南京', '胶片相机'],
  places: ['南京'],
  objects: ['胶片相机'],
  topics: ['旅行'],
  source_excerpt: '在南京买了胶片相机',
})

// 只有 ≥6 字原文引用、没有任何 token 重合：quote 是独立强证据。
const quoteCard = card('m-quote', {
  summary: '那次经历很难忘',
  source_excerpt: '我们在海边看了日出然后吃了早餐',
})
const QUOTE_CUE = '你还记得我们在海边看了日出然后吃了早餐吗'

// 关键词在 topics 维度命中（实词 咖啡），分数低于任何纯词面阈值也应被维度层接受。
const coffeeTopicCard = card('m-coffee-topic', {
  summary: '用户周末喜欢在阳台做手冲咖啡，还会配上自己烤的曲奇，下午常常一边看书一边听音乐',
  types: ['preference'],
  keywords: ['咖啡', '曲奇'],
  topics: ['生活'],
  source_excerpt: '我周末喜欢在阳台做手冲咖啡',
})

// 无 keywords / 无 facets：唯一实词 咖啡 只出现在长摘要正文 → 纯词面低分（0.0235）。
const bareLongCard = card('m-bare-long', {
  summary: '用户周末喜欢在阳台做手冲咖啡，还会配上自己烤的曲奇，下午常常一边看书一边听音乐',
  types: ['preference'],
  source_excerpt: '我周末喜欢在阳台做手冲咖啡',
})

// ---------------------------------------------------------------------------
// 合成噪声卡片（只与线索共享泛词 / 停用词，或词面几乎无关）
// ---------------------------------------------------------------------------

// 泛词噪声：cue 里的「用户 / 之前 / 那个 / 事情 / 什么」都在停用词/泛词表里。
const liveGenericCard = card('m-noise-live', {
  summary: '用户喜欢在周末喝咖啡，尤其是手冲',
  types: ['preference'],
  keywords: ['咖啡', '周末', '手冲'],
  topics: ['生活'],
  source_excerpt: '我周末喜欢喝手冲咖啡。',
})
const LIVE_GENERIC_CUE = '用户之前说的那个事情是什么来着？'

const sparseUserCard = card('m-noise-sparse', {
  summary: '用户喜欢猫',
  types: ['preference'],
  keywords: ['猫'],
  source_excerpt: '我喜欢猫。',
})
const SPARSE_USER_CUE = '用户之前说过什么来着？'

// 0.0727：高于 0.065 的纯阈值，但重合只有泛词「用户」——只有实词闸门能拦住。
const sparseShortCard = card('m-noise-short', {
  summary: '用户住在杭州',
  types: ['fact'],
  keywords: ['杭州'],
  places: ['杭州'],
  source_excerpt: '我住在杭州。',
})
const SPARSE_SHORT_CUE = '用户今天好累啊'

// 0.2286：keywords:['用户'] 让 topics 维度命中，但这是泛词关键词，不算证据。
const genericKeywordCard = card('m-noise-keyword', {
  summary: '用户觉得这件事很重要，已经记录下来了',
  types: ['fact'],
  keywords: ['用户', '记录'],
  topics: ['生活'],
  source_excerpt: '这件事很重要。',
})
const GENERIC_KEYWORD_CUE = '用户你还记得上次那个事情吗'

// 0.2857：与框架句共享「之前 / 说过」及跨界碎片，高于 0.12 的旧粗暴阈值——实词闸门仍拒绝。
const frameFragmentCard = card('m-noise-frame', {
  summary: '用户之前说过喜欢晴天',
  types: ['preference'],
  keywords: ['喜欢', '晴天'],
  source_excerpt: '我之前说过喜欢晴天。',
})
const FRAME_FRAGMENT_CUE = '用户之前说过什么来着？'

// 0.0615：与 lead 实测「合成稀疏弱卡噪声 0.0615」同值，仅共享「用户」。
const singleUserNoiseCard = card('m-noise-one', {
  summary: '用户养了一只橘猫',
  types: ['fact'],
  keywords: ['橘猫'],
  source_excerpt: '我养了一只橘猫。',
})
const SINGLE_USER_NOISE_CUE = '用户今天有点累'

const unrelatedCard = card('m-noise-unrelated', {
  summary: '用户喜欢晴天',
  types: ['preference'],
  keywords: ['晴天'],
  source_excerpt: '我喜欢晴天。',
})

// ===========================================================================
console.log('实词 token 与泛词过滤（lib/card-gating.js）')
// ===========================================================================

check('完全由泛词/对话框架词组成的线索，实词集合为空', () => {
  assert.equal(meaningfulTokens('用户之前说的那个事情是什么来着').size, 0)
  assert.equal(meaningfulTokens('用户之前说过什么来着').size, 0)
})

check('「用户」是领域泛词：不进入实词集合；实义词保留', () => {
  assert.ok(CARD_GENERIC_TOKENS.has('用户'), '用户应在领域泛词表')
  const cueTokens = meaningfulTokens('用户今天好累啊')
  assert.equal(cueTokens.has('用户'), false)
  assert.equal(cueTokens.has('今天'), false)
  assert.ok(cueTokens.has('好累'), '实义片段应保留')
  const recordTokens = meaningfulTokens('用户住在杭州')
  assert.equal(recordTokens.has('用户'), false)
  assert.ok(recordTokens.has('住在') && recordTokens.has('杭州'), '住在 / 杭州 应保留')
})

check('停用词跨界碎片被剪掉：户之 / 前说 / 过喜 不算实词，喜欢 / 晴天 保留', () => {
  const tokens = meaningfulTokens('用户之前说过喜欢晴天')
  for (const dropped of ['用户', '户之', '之前', '前说', '说过', '过喜']) {
    assert.equal(tokens.has(dropped), false, `${dropped} 不应进入实词集合`)
  }
  assert.ok(tokens.has('喜欢'), '喜欢 应保留')
  assert.ok(tokens.has('晴天'), '晴天 应保留')
})

check('拉丁词与数字按整词保留，英文停用词被过滤', () => {
  const tokens = meaningfulTokens('Python pip .venv what is the 2024 plan')
  for (const kept of ['python', 'pip', 'venv', '2024', 'plan']) assert.ok(tokens.has(kept), `${kept} 应保留`)
  for (const dropped of ['what', 'is', 'the']) assert.equal(tokens.has(dropped), false, `${dropped} 应过滤`)
})

check('countSharedTokens 只对集合求交集，非法入参安全返回 0', () => {
  assert.equal(countSharedTokens(meaningfulTokens('咖啡'), meaningfulTokens('喜欢咖啡')), 1)
  assert.equal(countSharedTokens(meaningfulTokens('咖啡'), meaningfulTokens('喝茶')), 0)
  assert.equal(countSharedTokens(null, new Set(['x'])), 0)
  assert.equal(countSharedTokens(new Set(['x']), undefined), 0)
})

check('单字成段的泛词（单字 keyword）被过滤，单字实词（如「猫」）保留', () => {
  assert.equal(meaningfulTokens('好').size, 0)
  assert.equal(meaningfulTokens('我').size, 0)
  assert.ok(meaningfulTokens('猫').has('猫'))
  assert.ok(meaningfulTokens('喜欢猫').has('欢猫'))
})

// ===========================================================================
console.log('分层判定纯函数（evaluateCardGate）')
// ===========================================================================

const baseSignal = { strong: false, quote: false, entityCount: 0, matchedCount: 0, matchScore: 0.03, contentOverlap: 1 }

check('只有泛词重合（contentOverlap=0）时：即使 strong 或分数很高也拒绝', () => {
  const strongNoContent = evaluateCardGate({ ...baseSignal, strong: true, matchedCount: 1, matchScore: 0.9, contentOverlap: 0 })
  assert.equal(strongNoContent.accepted, false)
  assert.equal(strongNoContent.tier, 'rejected')
  assert.equal(strongNoContent.reason, 'generic_only_overlap')
  const highScoreNoContent = evaluateCardGate({ ...baseSignal, matchScore: 0.9, contentOverlap: 0 })
  assert.equal(highScoreNoContent.accepted, false)
  assert.equal(highScoreNoContent.reason, 'generic_only_overlap')
})

check('原文引用与多实体命中不受泛词过滤和分数阈值限制', () => {
  const quoted = evaluateCardGate({ ...baseSignal, strong: true, quote: true, matchScore: 0, contentOverlap: 0 })
  assert.equal(quoted.accepted, true)
  assert.equal(quoted.tier, 'strong')
  assert.equal(quoted.reason, 'quote_hit')
  const entity = evaluateCardGate({ ...baseSignal, strong: true, entityCount: 2, matchScore: 0, contentOverlap: 0 })
  assert.equal(entity.accepted, true)
  assert.equal(entity.tier, 'strong')
  assert.equal(entity.reason, 'multi_entity_hit')
})

check('维度命中 + 实词重合：不受 minCardMatchScore 限制', () => {
  const dimension = evaluateCardGate({ ...baseSignal, matchedCount: 1, matchScore: 0.01, contentOverlap: 1 }, { minCardMatchScore: 0.99 })
  assert.equal(dimension.accepted, true)
  assert.equal(dimension.tier, 'dimension')
  assert.equal(dimension.reason, 'dimension_match')
})

check('纯词面层按阈值判定（>= 接受，< 拒绝）', () => {
  const atThreshold = evaluateCardGate({ ...baseSignal, matchScore: CARD_GATING_DEFAULTS.minCardMatchScore, contentOverlap: 1 })
  assert.equal(atThreshold.accepted, true)
  assert.equal(atThreshold.tier, 'lexical')
  const below = evaluateCardGate({ ...baseSignal, matchScore: CARD_GATING_DEFAULTS.minCardMatchScore - 0.0001, contentOverlap: 1 })
  assert.equal(below.accepted, false)
  assert.equal(below.tier, 'rejected')
  assert.equal(below.reason, 'below_min_card_match_score')
})

check('阈值配置：有效覆盖生效；NaN/缺省回退 0.065；越界夹取到 [0,1]', () => {
  assert.equal(CARD_GATING_DEFAULTS.minCardMatchScore, 0.065)
  assert.equal(evaluateCardGate(baseSignal).threshold, 0.065)
  assert.equal(evaluateCardGate(baseSignal, {}).threshold, 0.065)
  assert.equal(evaluateCardGate(baseSignal, { minCardMatchScore: NaN }).threshold, 0.065)
  assert.equal(evaluateCardGate(baseSignal, { minCardMatchScore: 'abc' }).threshold, 0.065)
  assert.equal(evaluateCardGate(baseSignal, { minCardMatchScore: -1 }).threshold, 0)
  assert.equal(evaluateCardGate(baseSignal, { minCardMatchScore: 9 }).threshold, 1)
  const custom = evaluateCardGate({ ...baseSignal, matchScore: 0.05, contentOverlap: 1 }, { minCardMatchScore: 0.04 })
  assert.equal(custom.accepted, true)
  assert.equal(custom.threshold, 0.04)
})

// ===========================================================================
console.log('合法低重叠改写必须保留（回归：单一阈值 0.12 会误杀这些用例）')
// ===========================================================================

const legitLowOverlap = [
  { label: 'cu-home', records: [homeCard], cue: HOME_CUE, id: 'm-home', score: 0.1 },
  { label: 'cu-pref', records: [prefCard], cue: PREF_CUE, id: 'm-pref', score: 0.0696 },
  { label: 'P1-4 工具卡', records: [toolCard], cue: TOOL_CUE, id: 'm-tool', score: 0.1 },
]

for (const item of legitLowOverlap) {
  check(`${item.label}：纯词面低重叠被接受（score≈${item.score} < 0.12）`, () => {
    const built = recall(item.records, item.cue)
    assert.equal(built.status, 'matched')
    assert.equal(built.items.length, 1)
    assert.equal(built.items[0].record.id, item.id)
    assert.equal(built.items[0].strong, false)
    assert.equal(built.items[0].gateTier, 'lexical')
    const candidate = built.candidates[0]
    assert.equal(candidate.id, item.id)
    near(candidate.matchScore, item.score, 0.0005, `${item.label} matchScore`)
    assert.ok(candidate.matchScore < 0.12, '这些合法用例的分数低于旧阈值 0.12，正是旧方案误杀的对象')
    assert.ok(candidate.matchScore >= resolveConfig({}).selection.minCardMatchScore, '合法最低用例应不低于默认阈值')
    assert.deepEqual(candidate.matched, [])
    assert.equal(candidate.strong, false)
    assert.equal(candidate.accepted, true)
    assert.ok(candidate.contentOverlap >= 1, '应记录到实词重合')
  })
}

check('合法低重叠对照：cu-home 实词「住在」、cu-pref 实词「早上」、P1-4 实词「装依/依赖」', () => {
  const home = recall([homeCard], HOME_CUE).candidates[0]
  const pref = recall([prefCard], PREF_CUE).candidates[0]
  const tool = recall([toolCard], TOOL_CUE).candidates[0]
  assert.equal(home.contentOverlap, 1)
  assert.equal(pref.contentOverlap, 2)
  assert.equal(tool.contentOverlap, 2)
})

check('阳台 蓝莓 这类双实词改写保留', () => {
  const built = recall([balconyCard], '阳台 蓝莓')
  assert.equal(built.status, 'matched')
  assert.equal(built.items[0].record.id, 'm-balcony')
  assert.equal(built.items[0].gateTier, 'lexical')
  near(built.candidates[0].matchScore, 0.16, 0.0005, 'balcony score')
})

// ===========================================================================
console.log('泛词噪声必须拒绝（且弱候选只留在 candidates，不进 items）')
// ===========================================================================

const noiseCases = [
  { label: 'live 泛词噪声（0.0286）', records: [liveGenericCard], cue: LIVE_GENERIC_CUE, id: 'm-noise-live', score: 0.0286 },
  { label: '稀疏弱卡·共享用户（0.0571）', records: [sparseUserCard], cue: SPARSE_USER_CUE, id: 'm-noise-sparse', score: 0.0571 },
  { label: '稀疏弱卡·超阈值泛词（0.0727）', records: [sparseShortCard], cue: SPARSE_SHORT_CUE, id: 'm-noise-short', score: 0.0727 },
  { label: '泛词关键词让 topics 命中（0.2286）', records: [genericKeywordCard], cue: GENERIC_KEYWORD_CUE, id: 'm-noise-keyword', score: 0.2286 },
  { label: '停用词跨界碎片框架句（0.2857）', records: [frameFragmentCard], cue: FRAME_FRAGMENT_CUE, id: 'm-noise-frame', score: 0.2857 },
  { label: '单字用户弱卡·与 0.0615 同值', records: [singleUserNoiseCard], cue: SINGLE_USER_NOISE_CUE, id: 'm-noise-one', score: 0.0615 },
]

for (const item of noiseCases) {
  check(`${item.label} → not_found / items 为空 / 弱候选保留但 accepted=false`, () => {
    const built = recall(item.records, item.cue)
    assert.equal(built.status, 'not_found')
    assert.equal(built.items.length, 0)
    assert.equal(built.candidates.length, 1, '弱候选应留在 candidates 供排查')
    const candidate = built.candidates[0]
    assert.equal(candidate.id, item.id)
    near(candidate.matchScore, item.score, 0.0005, `${item.label} matchScore`)
    assert.equal(candidate.accepted, false)
    assert.equal(candidate.gateTier, 'rejected')
    assert.equal(candidate.gateReason, 'generic_only_overlap')
    assert.equal(candidate.contentOverlap, 0, '只共享泛词 → 实词重合为 0')
  })
}

check('噪声分数可以高于默认阈值（0.0615 / 0.0727 / 0.2286 / 0.2857）：纯阈值不足以修复，实词闸门才是主规则', () => {
  const threshold = CARD_GATING_DEFAULTS.minCardMatchScore
  const scores = noiseCases.map((item) => recall(item.records, item.cue).candidates[0].matchScore)
  assert.ok(scores.some((score) => score > threshold), '至少一个泛词噪声分数高于默认阈值')
  assert.ok(scores.some((score) => score > 0.12), '至少一个泛词噪声分数高于旧阈值 0.12')
  for (const score of scores) assert.ok(score < 0.3, `合成噪声分数应在本校准范围内，实际 ${score}`)
})

check('默认阈值位于稀疏泛词噪声 0.0615 与合法最低 cu-pref 0.0696 之间', () => {
  const threshold = CARD_GATING_DEFAULTS.minCardMatchScore
  const noise = recall([singleUserNoiseCard], SINGLE_USER_NOISE_CUE).candidates[0].matchScore
  const legit = recall([prefCard], PREF_CUE).candidates[0].matchScore
  assert.ok(noise < threshold, `噪声 ${noise} 应低于阈值 ${threshold}`)
  assert.ok(threshold < legit, `阈值 ${threshold} 应低于合法最低 ${legit}`)
})

check('完全无关的卡片连候选都不产生（不靠实词/泛词凑数）', () => {
  const built = recall([unrelatedCard], '今天天气怎么样？')
  assert.equal(built.status, 'not_found')
  assert.equal(built.items.length, 0)
  assert.equal(built.candidates.length, 0)
})

check('纯词面有实词但低于阈值：归因 below_min_card_match_score（可调阈值放行）', () => {
  const strict = recall([bareLongCard], '咖啡')
  assert.equal(strict.status, 'not_found')
  assert.equal(strict.items.length, 0)
  assert.equal(strict.candidates.length, 1)
  assert.equal(strict.candidates[0].accepted, false)
  assert.equal(strict.candidates[0].gateTier, 'rejected')
  assert.equal(strict.candidates[0].gateReason, 'below_min_card_match_score')
  assert.ok(strict.candidates[0].contentOverlap >= 1)
  near(strict.candidates[0].matchScore, 0.0235, 0.0005, 'bare long card score')
  const relaxed = recall([bareLongCard], '咖啡', { minCardMatchScore: 0 })
  assert.equal(relaxed.status, 'matched')
  assert.equal(relaxed.items[0].gateTier, 'lexical')
})

// ===========================================================================
console.log('strong 与维度命中行为')
// ===========================================================================

check('strong：地点 + 物品两个维度命中，strong=true，进入 items', () => {
  const built = recall([strongCard], '你还记得当年在南京买的那个胶片相机吗')
  assert.equal(built.status, 'matched')
  assert.equal(built.items.length, 1)
  assert.equal(built.items[0].record.id, 'm-strong')
  assert.equal(built.items[0].strong, true)
  assert.equal(built.items[0].gateTier, 'strong')
  const candidate = built.candidates[0]
  assert.equal(candidate.strong, true)
  assert.equal(candidate.accepted, true)
  assert.ok(candidate.matched.length >= 2)
  near(candidate.matchScore, 0.3333, 0.0005, 'strong card score')
})

check('strong：原文引用独立成立（token 重合为 0、matchScore=0 仍接受）', () => {
  const built = recall([quoteCard], QUOTE_CUE)
  assert.equal(built.status, 'matched')
  assert.equal(built.items.length, 1)
  const candidate = built.candidates[0]
  assert.equal(candidate.strong, true)
  assert.equal(candidate.matchScore, 0)
  assert.equal(candidate.contentOverlap, 0)
  assert.equal(candidate.accepted, true)
  assert.equal(candidate.gateTier, 'strong')
  assert.equal(candidate.gateReason, 'quote_hit')
  assert.equal(built.items[0].gateTier, 'strong')
})

check('维度命中：单地点 / 单关键词（topics）→ dimension 接受，低于高阈值也不受影响', () => {
  const place = recall([placeCard], '我上次去杭州是什么时候？')
  assert.equal(place.status, 'matched')
  assert.equal(place.items[0].gateTier, 'dimension')
  assert.deepEqual(place.candidates[0].matched, ['places'])
  near(place.candidates[0].matchScore, 0.2921, 0.0005, 'single place score')

  const keyword = recall([keywordCard], '周末去露营要带什么？')
  assert.equal(keyword.status, 'matched')
  assert.equal(keyword.items[0].gateTier, 'dimension')
  assert.deepEqual(keyword.candidates[0].matched, ['topics'])
  near(keyword.candidates[0].matchScore, 0.3882, 0.0005, 'single keyword score')

  const highThreshold = { minCardMatchScore: 0.99 }
  assert.equal(recall([placeCard], '我上次去杭州是什么时候？', highThreshold).status, 'matched')
  assert.equal(recall([keywordCard], '周末去露营要带什么？', highThreshold).status, 'matched')
  assert.equal(recall([coffeeTopicCard], '咖啡', highThreshold).status, 'matched')
  assert.equal(recall([coffeeTopicCard], '咖啡', highThreshold).items[0].gateTier, 'dimension')
})

check('维度命中：cg-venv（topics）→ dimension 接受，matchScore≈0.4769', () => {
  const built = recall([venvCard], VENV_CUE)
  assert.equal(built.status, 'matched')
  assert.equal(built.items.length, 1)
  assert.equal(built.items[0].record.id, 'm-venv')
  assert.equal(built.items[0].gateTier, 'dimension')
  assert.ok(built.candidates[0].matched.includes('topics'))
  near(built.candidates[0].matchScore, 0.4769, 0.0005, 'cg-venv score')
})

// ===========================================================================
console.log('配置覆盖（config.selection.minCardMatchScore）')
// ===========================================================================

check('resolveConfig 默认值与覆盖：保留其它 selection 默认项', () => {
  const defaults = resolveConfig({})
  assert.equal(defaults.selection.minCardMatchScore, 0.065)
  assert.equal(defaults.selection.maxRecalledItemsPerRequest, 3)
  assert.equal(defaults.selection.maxIndexCandidates, 12)
  const overridden = resolveConfig({ selection: { minCardMatchScore: 0.2 } })
  assert.equal(overridden.selection.minCardMatchScore, 0.2)
  assert.equal(overridden.selection.maxRecalledItemsPerRequest, 3)
  assert.equal(overridden.selection.maxRecalledItemsPerRequest, defaults.selection.maxRecalledItemsPerRequest)
})

check('调高到 0.2：纯词面合法低重叠被拦（cu-home/cu-pref/P1-4），维度命中与 strong 不受影响', () => {
  const cfg = { minCardMatchScore: 0.2 }
  for (const item of legitLowOverlap) {
    const built = recall(item.records, item.cue, cfg)
    assert.equal(built.status, 'not_found', `${item.label} 应被 0.2 阈值拦下`)
    assert.equal(built.items.length, 0)
    assert.equal(built.candidates[0].accepted, false)
    assert.equal(built.candidates[0].gateReason, 'below_min_card_match_score')
  }
  assert.equal(recall([venvCard], VENV_CUE, cfg).status, 'matched', '维度命中不受纯词面阈值影响')
  assert.equal(recall([venvCard], VENV_CUE, cfg).items[0].gateTier, 'dimension')
  assert.equal(recall([strongCard], '你还记得当年在南京买的那个胶片相机吗', cfg).status, 'matched', 'strong 不受阈值影响')
  assert.equal(recall([strongCard], '你还记得当年在南京买的那个胶片相机吗', cfg).items[0].gateTier, 'strong')
})

check('调到 0：有实词重合的纯词面即可接受，但只共享泛词的噪声仍被拒绝', () => {
  const zero = { minCardMatchScore: 0 }
  assert.equal(recall([bareLongCard], '咖啡', zero).status, 'matched')
  assert.equal(recall([homeCard], HOME_CUE, zero).items[0].gateTier, 'lexical')
  for (const item of noiseCases) {
    const built = recall(item.records, item.cue, zero)
    assert.equal(built.status, 'not_found', `${item.label} 在阈值 0 时仍应被泛词闸门拒绝`)
    assert.equal(built.candidates[0].gateReason, 'generic_only_overlap')
  }
})

check('config.selection 直接传给 recallByCue：缺 minCardMatchScore 时走默认值', () => {
  const config = resolveConfig({})
  const legacyConfig = { ...config, selection: { ...config.selection } }
  delete legacyConfig.selection.minCardMatchScore
  const built = recallByCue(fakeStore([prefCard]), PREF_CUE, legacyConfig, NOW)
  assert.equal(built.status, 'matched')
  assert.equal(built.candidates[0].accepted, true)
  const strict = recallByCue(fakeStore([homeCard]), HOME_CUE, { ...legacyConfig, selection: { ...legacyConfig.selection, minCardMatchScore: 0.2 } }, NOW)
  assert.equal(strict.status, 'not_found')
})

// ===========================================================================
console.log('候选诊断与既有语义')
// ===========================================================================

check('items 带 gateTier；candidates 带 accepted/gateTier/gateReason/contentOverlap', () => {
  const built = recall([homeCard], HOME_CUE)
  assert.equal(built.items[0].gateTier, 'lexical')
  const candidate = built.candidates[0]
  assert.equal(candidate.accepted, true)
  assert.equal(candidate.gateTier, 'lexical')
  assert.equal(candidate.gateReason, 'content_overlap_above_threshold')
  assert.equal(typeof candidate.contentOverlap, 'number')
  assert.equal(candidate.entityScore, 0)
  assert.deepEqual(candidate.entities, [])
})

check('ambiguous 只按被接受的候选计算：多张弱候选不会把单条合法命中挤成 ambiguous', () => {
  const built = recall([homeCard, liveGenericCard, singleUserNoiseCard], '用户我现在住在哪个城市？')
  assert.equal(built.status, 'matched')
  assert.equal(built.items.length, 1)
  assert.equal(built.items[0].record.id, 'm-home')
  const rejected = built.candidates.filter((candidate) => candidate.accepted === false)
  assert.equal(rejected.length, 2, '两张只共享「用户」的弱卡仍在 candidates 里，但不被接受')
  for (const candidate of rejected) assert.equal(candidate.gateTier, 'rejected')
})

check('ambiguous 保留：4 条同分被接受候选、只注入 3 条时仍返回 ambiguous', () => {
  const copies = [1, 2, 3, 4].map((n) => ({ ...prefCard, id: `m-pref-${n}` }))
  const built = recall(copies, PREF_CUE)
  assert.equal(built.items.length, 3)
  assert.equal(built.candidates.filter((candidate) => candidate.accepted).length, 4)
  assert.equal(built.status, 'ambiguous')
})

check('只共享泛词的弱候选不会占据 items / 预算 / tokens', () => {
  const built = recall([liveGenericCard, sparseUserCard, singleUserNoiseCard], LIVE_GENERIC_CUE)
  assert.equal(built.status, 'not_found')
  assert.equal(built.items.length, 0)
  assert.equal(built.tokens, 0)
  assert.ok(built.candidates.every((candidate) => candidate.accepted === false))
})

console.log(`\n结果: ${passed} 通过, ${failed} 失败`)
if (failed > 0) {
  for (const item of failures) console.log(`  - ${item.name}: ${item.message}`)
  process.exitCode = 1
}
