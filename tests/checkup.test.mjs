/**
 * P2-2 记忆体检（lib/checkup.js）测试。
 * 运行：node tests/checkup.test.mjs
 * 全部使用合成数据与假 store；不读写磁盘、不联网、不读取真实用户数据。
 */
import assert from 'node:assert/strict'

import { buildSnapshot, resolveConfig } from '../lib/engine.js'
import { CHECKUP_OPTION_DEFAULTS, formatCheckup, runCheckup } from '../lib/checkup.js'

const NOW = Date.parse('2026-12-25T12:00:00.000Z')
const AT = new Date(NOW - 3600000).toISOString()
const PAST = new Date(NOW - 86400000).toISOString()
const FUTURE = new Date(NOW + 86400000).toISOString()
const CONFIG = resolveConfig({})

// 默认摘要池：每张卡按 id 里最后的数字取一条，确保互不近重复（彼此 Jaccard 最大 0.12）。
const SUMMARY_SEEDS = [
  '用户喜欢在阳台种蓝莓',
  '用户明天要去医院复查牙齿',
  '周末打算去市图书馆借书',
  '用户最近在学做番茄炒蛋',
  '计划下个月骑行环湖',
  '用户在整理旧相机和照片',
  '家里的橘猫抓坏了沙发',
  '用户报名了吉他练习课',
  '阳台的多肉需要换盆',
  '用户错过了地铁末班车',
  '朋友推荐了一家新面馆',
  '用户想买一双跑步鞋',
  '上周把书桌重新摆了一遍',
  '用户对花粉有点过敏',
  '晚上准备煲排骨汤',
  '用户把闹钟提前了半小时',
  '用户新买了一个蓝色马克杯',
  '昨天傍晚在小区里散步',
  '用户把旧毛衣捐了出去',
  '周末准备给绿萝换土',
]

function summaryOf(id) {
  const match = String(id).match(/(\d+)(?!.*\d)/)
  const index = match ? Number(match[1]) : 0
  return SUMMARY_SEEDS[index % SUMMARY_SEEDS.length]
}

function card(id, overrides = {}) {
  return {
    id,
    status: 'valid',
    tier: 'hot',
    pinned: false,
    recall_only: false,
    summary: summaryOf(id),
    source_refs: [{ event_id: 'e1', excerpt: '合成的用户原话' }],
    valid_from: AT,
    valid_to: null,
    fact_key: null,
    superseded_by: null,
    ongoing_until: null,
    memory_type: 'semantic',
    confidence: 0.8,
    importance: 0.6,
    created_at: AT,
    last_user_mention_at: AT,
    heat: 0.6,
    keywords: [],
    links: [],
    facets: { types: ['fact'], places: [], people: [], objects: [], topics: [] },
    ...overrides,
  }
}

/** 假 store：只暴露 list() 与 state，不落盘。 */
function storeOf(records, entity = {}) {
  return {
    list: () => records,
    state: {
      entity: { base_persona: '测试人格', current_state: '', state_version: 1, updated_at: null, ...entity },
      pin_overflow: [],
    },
  }
}

function check(records, options = {}, config = CONFIG) {
  return runCheckup(storeOf(records), config, { now: NOW, ...options })
}

function issueOf(report, code) {
  return report.issues.find((issue) => issue.code === code)
}

function issuesOf(report, code) {
  return report.issues.filter((issue) => issue.code === code)
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key])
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

test('空库 / null / 数组 store：稳定返回 healthy 报告，now 注入生效', () => {
  const empty = check([])
  assert.equal(empty.ok, true)
  assert.equal(empty.healthy, true)
  assert.deepEqual(empty.issues, [])
  assert.deepEqual(empty.suggestions, [])
  assert.deepEqual(empty.issueCounts, { high: 0, medium: 0, low: 0, total: 0 })
  assert.equal(empty.counts.total, 0)
  assert.equal(empty.counts.valid, 0)
  assert.equal(empty.counts.malformed, 0)
  assert.deepEqual(empty.counts.byType, { semantic: 0, episodic: 0, procedural: 0 })
  assert.equal(empty.counts.scores.confidence.coverage, 0)
  assert.equal(empty.budget.snapshotTokens, 0)
  assert.equal(empty.budget.pinnedUsed, 0)
  assert.equal(empty.budget.hotUsed, 0)
  assert.equal(empty.budget.recalledTokens, 0)
  assert.equal(empty.budget.recalledBudget, 480)
  assert.equal(empty.budget.snapshotBudget, 1600)
  assert.equal(empty.generatedAt, new Date(NOW).toISOString())

  assert.equal(runCheckup(null, undefined, { now: NOW }).healthy, true)
  assert.equal(runCheckup([], CONFIG, { now: NOW }).healthy, true)
  assert.equal(runCheckup({ list: () => [], state: {} }, CONFIG, { now: NOW }).healthy, true)
  assert.equal(runCheckup({ list: () => [] }, CONFIG, { now: new Date(NOW) }).generatedAt, new Date(NOW).toISOString())
  assert.equal(
    runCheckup({ list: () => [] }, CONFIG, { now: '2026-12-25T12:00:00.000Z' }).generatedAt,
    new Date(NOW).toISOString(),
  )
  // 未传 now 时退回 Date.now() 兜底，generatedAt 仍是合法 ISO 时间。
  const fallback = runCheckup({ list: () => [] }, CONFIG)
  assert.ok(Number.isFinite(Date.parse(fallback.generatedAt)))
  assert.ok(Object.isFrozen(CHECKUP_OPTION_DEFAULTS))
})

test('干净库：无问题、healthy=true，类型/分值统计与预算字段齐全', () => {
  const records = [card('m-1', { links: ['m-2'] }), card('m-2', { links: ['m-1'] })]
  const report = check(records)
  assert.equal(report.ok, true)
  assert.equal(report.healthy, true)
  assert.deepEqual(report.issues, [])
  assert.deepEqual(report.issueCounts, { high: 0, medium: 0, low: 0, total: 0 })
  assert.deepEqual(report.suggestions, [])

  const c = report.counts
  assert.equal(c.total, 2)
  assert.equal(c.malformed, 0)
  assert.equal(c.valid, 2)
  assert.equal(c.superseded, 0)
  assert.equal(c.otherStatus, 0)
  assert.equal(c.pinned, 0)
  assert.equal(c.hot, 2)
  assert.equal(c.cold, 0)
  assert.deepEqual(c.byType, { semantic: 2, episodic: 0, procedural: 0 })
  assert.deepEqual(c.scores.confidence, { present: 2, valid: 2, invalid: 0, coverage: 1 })
  assert.deepEqual(c.scores.importance, { present: 2, valid: 2, invalid: 0, coverage: 1 })
  assert.deepEqual(c.links, { sources: 2, dangling: 0 })

  // budget 与 buildSnapshot 的结果对齐（同配置、同 now）
  const snap = buildSnapshot(storeOf(records), CONFIG, NOW)
  const b = report.budget
  assert.equal(b.mode, 'estimated')
  assert.equal(b.pinnedTokens, snap.tokens.pinned)
  assert.equal(b.hotTokens, snap.tokens.hot)
  assert.equal(b.continuityTokens, snap.tokens.continuity)
  assert.equal(b.snapshotTokens, b.pinnedTokens + b.hotTokens)
  assert.equal(b.pinnedBudget, snap.tokens.budgets.pinned)
  assert.equal(b.hotBudget, snap.tokens.budgets.hot)
  assert.equal(b.recalledBudget, snap.tokens.budgets.recalled)
  assert.equal(b.snapshotBudget, snap.tokens.budgets.snapshot)
  assert.equal(b.pinnedUsed, snap.pinned.length)
  assert.equal(b.hotUsed, snap.hot.length)
  assert.equal(b.hotUsed, 2)
  assert.equal(b.pinnedLimit, CONFIG.selection.maxPinnedItems)
  assert.equal(b.hotLimit, CONFIG.selection.maxHotItemsPerRequest)
  assert.equal(b.pinnedPool, 0)
  assert.equal(b.pinnedExcluded, 0)
  assert.equal(b.hotPoolSize, 2)
  assert.equal(b.hotPoolLimit, CONFIG.selection.maxHotPoolItems)
  assert.equal(b.perTopicLimit, CONFIG.selection.maxHotItemsPerTopic)
})

test('重复稳定 fact_key：归一分组并报 medium；event / 带日期键被排除', () => {
  const records = [
    card('m-1', { fact_key: 'user.favorite_fruit' }),
    card('m-2', { fact_key: '  User.Favorite_Fruit ' }),
    card('m-3', { fact_key: 'event.travel', facets: { types: ['event'], places: [], people: [], objects: [], topics: [] } }),
    card('m-4', { fact_key: 'event.travel', facets: { types: ['event'], places: [], people: [], objects: [], topics: [] } }),
    card('m-5', { fact_key: 'event.2026-12-24.travel' }),
    card('m-6', { fact_key: 'event.2026-12-24.travel' }),
  ]
  const report = check(records)
  const dups = issuesOf(report, 'duplicate_fact_key')
  assert.equal(dups.length, 1)
  assert.equal(dups[0].severity, 'medium')
  assert.deepEqual(dups[0].ids, ['m-1', 'm-2'])
  assert.ok(dups[0].message.includes('user.favorite_fruit'))
  assert.ok(dups[0].message.includes('2 张有效卡'))
  assert.equal(issueOf(report, 'near_duplicate_summary'), undefined)
  assert.equal(report.healthy, false)
  assert.equal(report.issueCounts.medium, 1)
})

test('摘要近重复：lexicalSimilarity >= 0.7 输出 id 对，low 不影响 healthy，阈值可调', () => {
  const records = [
    card('m-1', { summary: '用户喜欢在阳台种蓝莓，每天早上浇水' }),
    card('m-2', { summary: '用户喜欢在阳台种蓝莓，每天早上浇水一次' }),
    card('m-3', { summary: '用户最近在学做番茄炒蛋，周末准备露一手' }),
  ]
  const report = check(records)
  const near = issuesOf(report, 'near_duplicate_summary')
  assert.equal(near.length, 1)
  assert.equal(near[0].severity, 'low')
  assert.deepEqual(near[0].ids, ['m-1', 'm-2'])
  assert.ok(near[0].message.includes('0.88'))
  assert.equal(report.healthy, true)
  assert.equal(report.issueCounts.low, 1)
  assert.equal(issueOf(report, 'checkup_truncated'), undefined)

  const strict = check(records, { nearDuplicateThreshold: 0.95 })
  assert.equal(issueOf(strict, 'near_duplicate_summary'), undefined)
  assert.equal(strict.healthy, true)
})

test('近重复对数量上限：限制输出并给出 checkup_truncated 提示', () => {
  const records = [
    card('m-1', { summary: '用户喜欢在阳台种蓝莓，每天早上浇水' }),
    card('m-2', { summary: '用户喜欢在阳台种蓝莓，每天早上浇水一次' }),
    card('m-3', { summary: '用户喜欢在阳台种蓝莓，每天早上浇水两次' }),
  ]
  const report = check(records, { maxNearDuplicatePairs: 1 })
  const near = issuesOf(report, 'near_duplicate_summary')
  assert.equal(near.length, 1)
  assert.deepEqual(near[0].ids, ['m-1', 'm-2'])
  assert.equal(report.omitted.nearDuplicatePairs, 2)
  const truncated = issueOf(report, 'checkup_truncated')
  assert.ok(truncated)
  assert.equal(truncated.severity, 'low')
  assert.ok(truncated.message.includes('近重复对 2 对'))
})

test('links 悬空：指向不存在 / 非 valid 记录逐条来源合并输出，重复目标只报一次', () => {
  const records = [
    card('m-1', { links: ['m-2', 'm-ghost', 'm-old', 'm-ghost'] }),
    card('m-2', { links: ['m-1'] }),
    card('m-old', { status: 'superseded', tier: 'cold', superseded_by: 'm-1', valid_to: AT }),
  ]
  const report = check(records)
  const dangling = issuesOf(report, 'dangling_link')
  assert.equal(dangling.length, 1)
  assert.equal(dangling[0].severity, 'medium')
  assert.deepEqual(dangling[0].ids, ['m-1', 'm-ghost', 'm-old'])
  assert.ok(dangling[0].message.includes('m-ghost（不存在）'))
  assert.ok(dangling[0].message.includes('m-old（superseded，可改链到 m-1）'))
  assert.equal(dangling[0].ids.filter((id) => id === 'm-ghost').length, 1)
  assert.deepEqual(report.counts.links, { sources: 2, dangling: 2 })
  assert.equal(report.healthy, false)
  assert.equal(issueOf(report, 'superseded_incomplete'), undefined)
})

test('links 结构非法：非数组 / 非字符串项报 invalid_links low，不误报悬空', () => {
  const records = [
    card('m-1', { links: 'm-2, m-3' }),
    card('m-2', { links: [null, 7, '  ', 'm-1'] }),
    card('m-3', { links: [] }),
  ]
  const report = check(records)
  const issue = issueOf(report, 'invalid_links')
  assert.ok(issue)
  assert.equal(issue.severity, 'low')
  assert.deepEqual(issue.ids, ['m-1', 'm-2'])
  assert.equal(issueOf(report, 'dangling_link'), undefined)
  assert.equal(report.healthy, true)
})

test('有效卡缺出处：空 source_refs / 空白 excerpt / 非数组 source_refs 都算无出处', () => {
  const records = [
    card('m-1', { source_refs: [] }),
    card('m-2', { source_refs: [{ event_id: 'e1', excerpt: '   ' }] }),
    card('m-3', { source_refs: [{ event_id: 'e1', excerpt: '用户原话在这' }] }),
    card('m-4', { source_refs: 'broken' }),
  ]
  const report = check(records)
  const issue = issueOf(report, 'missing_source')
  assert.ok(issue)
  assert.equal(issue.severity, 'medium')
  assert.deepEqual(issue.ids, ['m-1', 'm-2', 'm-4'])
  assert.ok(issue.message.includes('3 张有效卡'))
  assert.equal(report.healthy, false)
})

test('superseded / valid_to 不一致：缺 superseded_by/valid_to、valid 带 valid_to、悬空 superseded_by', () => {
  const records = [
    card('m-1'),
    card('m-2', { status: 'superseded', tier: 'cold', superseded_by: 'm-1', valid_to: AT }),
    card('m-3', { status: 'superseded', tier: 'cold', superseded_by: null, valid_to: null }),
    card('m-4', { valid_to: FUTURE }),
    card('m-5', { status: 'superseded', tier: 'cold', superseded_by: 'm-missing', valid_to: AT }),
  ]
  const report = check(records)
  const incomplete = issueOf(report, 'superseded_incomplete')
  assert.ok(incomplete)
  assert.equal(incomplete.severity, 'medium')
  assert.deepEqual(incomplete.ids, ['m-3'])
  assert.ok(incomplete.message.includes('缺 superseded_by 1 张'))
  assert.ok(incomplete.message.includes('缺 valid_to 1 张'))

  const validTo = issueOf(report, 'valid_has_valid_to')
  assert.ok(validTo)
  assert.equal(validTo.severity, 'medium')
  assert.deepEqual(validTo.ids, ['m-4'])

  const dangling = issueOf(report, 'dangling_superseded_by')
  assert.ok(dangling)
  assert.equal(dangling.severity, 'low')
  assert.deepEqual(dangling.ids, ['m-5', 'm-missing'])
  assert.ok(dangling.message.includes('m-5→m-missing'))

  assert.equal(report.counts.valid, 2)
  assert.equal(report.counts.superseded, 3)
  assert.equal(report.healthy, false)
})

test('类型分布与分值覆盖：按 deriveMemoryType 统计，非法分值报 low 且不崩溃', () => {
  const eventFacets = { types: ['event'], places: [], people: [], objects: [], topics: [] }
  const records = [
    card('m-1', { memory_type: 'semantic', confidence: 0, importance: 1 }),
    card('m-2', { memory_type: 'episodic', confidence: 0.5, importance: undefined }),
    card('m-3', { memory_type: 'procedural', confidence: 1, importance: 0.25 }),
    card('m-4', { memory_type: undefined, facets: eventFacets, confidence: undefined, importance: undefined }),
    card('m-5', { memory_type: 'weird', confidence: 1.5, importance: '0.8' }),
    card('m-6', { memory_type: 'Semantic', confidence: Number.NaN, importance: null }),
  ]
  const report = check(records)
  assert.deepEqual(report.counts.byType, { semantic: 3, episodic: 2, procedural: 1 })
  assert.deepEqual(report.counts.scores.confidence, { present: 5, valid: 3, invalid: 2, coverage: 0.5 })
  assert.deepEqual(report.counts.scores.importance, { present: 4, valid: 2, invalid: 2, coverage: 0.3333 })

  const scoreIssue = issueOf(report, 'invalid_score')
  assert.ok(scoreIssue)
  assert.equal(scoreIssue.severity, 'low')
  assert.deepEqual(scoreIssue.ids, ['m-5', 'm-6'])
  const typeIssue = issueOf(report, 'invalid_memory_type')
  assert.ok(typeIssue)
  assert.equal(typeIssue.severity, 'low')
  assert.deepEqual(typeIssue.ids, ['m-5'])
  // 只有 low 问题，整体仍算 healthy。
  assert.equal(report.healthy, true)
  assert.equal(report.issueCounts.high + report.issueCounts.medium, 0)
})

test('快照预算与固定事实超限：条数上限、token 预算、总预算超限分别处理', () => {
  // A. 条数上限：5 条固定事实，上限 4 -> m-5 被挤出
  const pinnedRecords = [1, 2, 3, 4, 5].map((n) => card(`m-${n}`, { pinned: true, tier: 'pinned' }))
  const configA = resolveConfig({ selection: { maxPinnedItems: 4 } })
  const reportA = check(pinnedRecords, {}, configA)
  const overflowA = issueOf(reportA, 'pinned_overflow')
  assert.ok(overflowA)
  assert.equal(overflowA.severity, 'high')
  assert.deepEqual(overflowA.ids, ['m-5'])
  assert.ok(overflowA.message.includes('固定 5 条'))
  assert.ok(overflowA.message.includes('仅 4 条'))
  assert.ok(overflowA.message.includes('条数上限 4'))
  assert.equal(reportA.budget.pinnedUsed, 4)
  assert.equal(reportA.budget.pinnedLimit, 4)
  assert.equal(reportA.budget.pinnedPool, 5)
  assert.equal(reportA.budget.pinnedExcluded, 1)
  assert.equal(reportA.counts.pinned, 5)
  assert.equal(reportA.healthy, false)
  // 即使 store.state.pin_overflow 是空数组（未跑 lifecycle），也能发现超限
  assert.deepEqual(storeOf(pinnedRecords).state.pin_overflow, [])

  // B. token 预算：固定卡的渲染成本超过 pinnedTokens，整池进不了快照
  const longSummary = `用户反复叮嘱的固定事项：${'记得按时吃药、早睡早起、多喝温水、认真吃饭、保持好心情。'.repeat(6)}`
  const tokenRecords = [
    card('m-1', { pinned: true, tier: 'pinned', summary: longSummary }),
    card('m-2', { pinned: true, tier: 'pinned' }),
  ]
  const configB = resolveConfig({ budgets: { pinnedTokens: 40 } })
  const reportB = check(tokenRecords, {}, configB)
  const overflowB = issueOf(reportB, 'pinned_overflow')
  assert.ok(overflowB)
  assert.equal(overflowB.severity, 'high')
  assert.deepEqual(overflowB.ids, ['m-1', 'm-2'])
  assert.ok(overflowB.message.includes('token 预算 0/40'))
  assert.equal(reportB.budget.pinnedUsed, 0)
  assert.equal(reportB.budget.pinnedExcluded, 2)
  assert.equal(reportB.budget.pinnedPool, 2)
  assert.equal(reportB.budget.pinnedTokens, 0)

  // C. 固定 + 活跃实际占用超过总预算（buildSnapshot 不拦总预算），报 low
  const configC = resolveConfig({ budgets: { memorySnapshotTokens: 20, pinnedTokens: 20, hotTokens: 100 } })
  const reportC = check([card('m-1'), card('m-2')], {}, configC)
  const over = issueOf(reportC, 'snapshot_over_budget')
  assert.ok(over)
  assert.equal(over.severity, 'low')
  assert.ok(reportC.budget.snapshotTokens > reportC.budget.snapshotBudget)
  assert.equal(reportC.budget.snapshotBudget, 20)
  assert.equal(reportC.healthy, true)
})

test('issues 排序 / 去重 / 建议优先级：high→medium→low，同 severity 按 code，建议最多 5 件', () => {
  const records = [
    card('m-1', { pinned: true, tier: 'pinned' }),
    card('m-2', { pinned: true, tier: 'pinned' }),
    card('m-3', { pinned: true, tier: 'pinned' }),
    card('m-4', { pinned: true, tier: 'pinned' }),
    card('m-5', { pinned: true, tier: 'pinned' }),
    card('m-6', { fact_key: 'user.city' }),
    card('m-7', { fact_key: 'user.city' }),
    card('m-8', { source_refs: [] }),
    card('m-9', { summary: '用户喜欢在阳台种蓝莓，每天早上浇水' }),
    card('m-10', { summary: '用户喜欢在阳台种蓝莓，每天早上浇水一次' }),
    card('m-11', { ongoing_until: PAST }),
    card('m-12', { links: ['ghost-x', 'ghost-x'] }),
  ]
  const config = resolveConfig({ selection: { maxPinnedItems: 4 } })
  const report = check(records, {}, config)

  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ['pinned_overflow', 'dangling_link', 'duplicate_fact_key', 'missing_source', 'near_duplicate_summary', 'ongoing_expired'],
  )
  assert.deepEqual(report.issueCounts, { high: 1, medium: 3, low: 2, total: 6 })
  const rank = { high: 0, medium: 1, low: 2 }
  const ranks = report.issues.map((issue) => rank[issue.severity])
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b))
  assert.deepEqual(report.issues[0].ids, ['m-5'])
  assert.deepEqual(report.issues[1].ids, ['ghost-x', 'm-12'])
  assert.deepEqual(report.issues[2].ids, ['m-6', 'm-7'])
  assert.deepEqual(report.issues[3].ids, ['m-8'])
  // id 按字符串字典序稳定排序（与 engine.js 的 `a.id < b.id` 口径一致）
  assert.deepEqual(report.issues[4].ids, ['m-10', 'm-9'])
  assert.deepEqual(report.issues[5].ids, ['m-11'])

  // 去重：code + ids 组合唯一
  const uniqueKeys = new Set(report.issues.map((issue) => `${issue.code}|${(issue.ids ?? []).join(',')}`))
  assert.equal(uniqueKeys.size, report.issues.length)

  // 建议按优先级排序，最多 5 件；第 6 个（ongoing_expired）被裁掉
  assert.equal(report.suggestions.length, 5)
  assert.deepEqual(report.suggestions.map((item) => item.code), [
    'pinned_overflow',
    'dangling_link',
    'duplicate_fact_key',
    'missing_source',
    'near_duplicate_summary',
  ])
  assert.equal(report.suggestions[0].priority, 'high')
  assert.deepEqual(
    report.suggestions.map((item) => rank[item.priority]),
    report.suggestions.map((item) => rank[item.priority]).sort((a, b) => a - b),
  )
  assert.ok(report.suggestions.every((item) => typeof item.action === 'string' && item.action.length > 0))
  assert.equal(check(records, { maxSuggestions: 2 }, config).suggestions.length, 2)

  // 相同输入重复运行结果稳定
  assert.deepEqual(check(records, {}, config), report)
  assert.equal(report.healthy, false)
})

test('只读：不修改 records / state，缺 heat 的记录不会被 buildSnapshot 补写（深冻结也不报错）', () => {
  const records = [
    card('m-1', { heat: undefined, last_user_mention_at: undefined, links: ['m-2', 'ghost'] }),
    card('m-2', { pinned: true, tier: 'pinned', heat: undefined }),
    card('m-3', { status: 'superseded', tier: 'cold', heat: undefined, superseded_by: 'm-1', valid_to: AT }),
    card('m-4', { heat: undefined, source_refs: [] }),
  ]
  const store = storeOf(records, { current_state: '合成相处状态' })
  const beforeRecords = JSON.stringify(records)
  const beforeState = JSON.stringify(store.state)
  deepFreeze(records)
  deepFreeze(store.state)

  const report = runCheckup(store, CONFIG, { now: NOW })
  assert.equal(report.ok, true)
  assert.equal(JSON.stringify(records), beforeRecords)
  assert.equal(JSON.stringify(store.state), beforeState)
  assert.equal(records[0].heat, undefined)
  assert.equal(records[1].heat, undefined)
  assert.equal(records[0].last_user_mention_at, undefined)
  assert.equal(store.state.pin_overflow.length, 0)
  // 预算里连续性状态已计入 hotTokens，但记录本身未被改动
  assert.equal(report.budget.continuityTokens > 0, true)
})

test('坏数据容错：非对象、缺 id、未知 status、坏字段都不抛错；list() 抛错返回 ok:false', () => {
  const records = [
    null,
    'oops',
    42,
    {},
    {
      id: 'bad-1',
      status: 'valid',
      summary: 123,
      facets: null,
      source_refs: 'bad',
      links: 'bad',
      confidence: Number.NaN,
      importance: null,
      memory_type: 'weird',
    },
    { id: 'bad-2', status: 'weird', links: [null, 3, 'ghost'] },
    { id: 'bad-3', status: 'valid', summary: '', confidence: 0.5, importance: 0.5, source_refs: [], valid_from: '???' },
  ]
  const report = runCheckup(storeOf(records), CONFIG, { now: NOW })
  assert.equal(report.ok, true)
  assert.equal(report.counts.total, 7)
  assert.equal(report.counts.malformed, 3)
  assert.equal(report.counts.valid, 2)
  assert.equal(report.counts.superseded, 0)
  assert.equal(report.counts.otherStatus, 2)
  assert.deepEqual(report.counts.byType, { semantic: 2, episodic: 0, procedural: 0 })
  assert.deepEqual(report.counts.scores.confidence, { present: 2, valid: 1, invalid: 1, coverage: 0.5 })

  const codes = new Set(report.issues.map((issue) => issue.code))
  for (const code of [
    'malformed_record',
    'missing_id',
    'unknown_status',
    'empty_summary',
    'missing_source',
    'missing_valid_from',
    'invalid_links',
    'invalid_score',
    'invalid_memory_type',
  ]) {
    assert.ok(codes.has(code), `缺少 ${code}`)
  }
  assert.deepEqual(issueOf(report, 'missing_id').ids, ['#3'])
  assert.deepEqual(issueOf(report, 'unknown_status').ids, ['#3', 'bad-2'])
  assert.deepEqual(issueOf(report, 'missing_source').ids, ['bad-1', 'bad-3'])
  assert.deepEqual(issueOf(report, 'empty_summary').ids, ['bad-1', 'bad-3'])
  assert.deepEqual(issueOf(report, 'invalid_links').ids, ['bad-1'])
  assert.deepEqual(issueOf(report, 'invalid_score').ids, ['bad-1'])
  assert.deepEqual(issueOf(report, 'invalid_memory_type').ids, ['bad-1'])
  assert.equal(report.healthy, false)

  const broken = runCheckup(
    {
      list: () => {
        throw new Error('boom')
      },
    },
    CONFIG,
    { now: NOW },
  )
  assert.equal(broken.ok, false)
  assert.equal(broken.error, 'boom')
  assert.equal(broken.healthy, false)
  assert.equal(broken.issues[0].code, 'internal_error')
  assert.equal(broken.counts.valid, 0)
})

test('ongoing_until：按传入 now 判断过期，进行中计数与 recall_only 统计正确', () => {
  const records = [
    card('m-1', { ongoing_until: PAST }),
    card('m-2', { ongoing_until: FUTURE }),
    card('m-3', { ongoing_until: null }),
    card('m-4', { ongoing_until: 'not-a-date' }),
    card('m-5', { ongoing_until: PAST, recall_only: true, tier: 'cold' }),
  ]
  const report = check(records)
  const issue = issueOf(report, 'ongoing_expired')
  assert.ok(issue)
  assert.equal(issue.severity, 'low')
  assert.deepEqual(issue.ids, ['m-1', 'm-5'])
  assert.equal(report.counts.ongoingActive, 1)
  assert.equal(report.counts.ongoingExpired, 2)
  assert.equal(report.counts.recallOnly, 1)
  assert.equal(report.healthy, true)
})

test('大输出限制：重复键分组上限与每条 issue 的 ids 上限，message 说明总数', () => {
  const dupRecords = [
    card('d-1', { fact_key: 'k.alpha' }),
    card('d-2', { fact_key: 'k.alpha' }),
    card('d-3', { fact_key: 'k.beta' }),
    card('d-4', { fact_key: 'k.beta' }),
    card('d-5', { fact_key: 'k.gamma' }),
    card('d-6', { fact_key: 'k.gamma' }),
  ]
  const dupReport = check(dupRecords, { maxDuplicateKeys: 1 })
  assert.equal(issuesOf(dupReport, 'duplicate_fact_key').length, 1)
  assert.deepEqual(issueOf(dupReport, 'duplicate_fact_key').ids, ['d-1', 'd-2'])
  assert.equal(dupReport.omitted.duplicateFactKeys, 2)
  assert.ok(issueOf(dupReport, 'checkup_truncated').message.includes('重复 fact_key 分组 2 个'))

  const manyMissing = Array.from({ length: 15 }, (_, index) => card(`s-${index + 1}`, { source_refs: [] }))
  const idsReport = check(manyMissing, { maxIdsPerIssue: 4 })
  const issue = issueOf(idsReport, 'missing_source')
  assert.ok(issue)
  assert.equal(issue.ids.length, 4)
  assert.deepEqual(issue.ids, ['s-1', 's-10', 's-11', 's-12'])
  assert.ok(issue.message.includes('15 张有效卡'))
  assert.ok(issue.message.includes('等 15 条'))
  assert.equal(issueOf(idsReport, 'checkup_truncated'), undefined)
  assert.equal(issueOf(idsReport, 'near_duplicate_summary'), undefined)
})

test('formatCheckup：健康/需关注文本、错误输入与空报告都稳定', () => {
  const clean = check([card('m-1'), card('m-2')])
  const cleanText = formatCheckup(clean)
  assert.ok(cleanText.includes('健康'))
  assert.ok(cleanText.includes('问题：无'))
  assert.ok(cleanText.includes('confidence 覆盖 100%'))
  assert.ok(cleanText.includes('快照预算：'))
  assert.ok(cleanText.includes('临时召回 0/480'))

  const dirty = check([card('m-1', { source_refs: [] })])
  const dirtyText = formatCheckup(dirty)
  assert.ok(dirtyText.includes('需关注'))
  assert.ok(dirtyText.includes('[medium] missing_source'))
  assert.ok(dirtyText.includes('建议：'))

  assert.ok(formatCheckup(null).includes('没有可用报告'))
  assert.ok(formatCheckup({ ok: false, error: '坏了' }).includes('坏了'))
  assert.equal(typeof formatCheckup({ ok: true, counts: {}, budget: {}, issues: [], suggestions: [] }), 'string')
})

console.log('')
console.log(`checkup 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
