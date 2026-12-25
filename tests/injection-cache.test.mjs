/**
 * 注入前缀缓存友好性审计测试：稳定/易变切分、分段解析、指纹、公共前缀、审计结论
 * （稳定前缀一致 / 漂移 / 易变只在尾部 / 位置异常）、样本不足与空输入安全、token 估算、不修改入参。
 * 全部使用合成数据；通过真实的 renderSnapshotText 生成部分样本，防止解析与渲染格式脱节。
 * 运行：node tests/injection-cache.test.mjs
 */
import assert from 'node:assert/strict'

import { estimateTokens as engineEstimateTokens } from '../lib/engine.js'
import { renderSnapshotText } from '../lib/render.js'
import {
  RECALL_SECTION_NAME,
  STATS_SECTION_NAME,
  auditInjectionCache,
  commonPrefixStats,
  estimateInjectionTokens,
  fingerprint,
  longestCommonPrefix,
  snapshotFingerprint,
  splitSnapshotSections,
  splitStableVolatile,
} from '../lib/injection-cache.js'

const NOW = Date.parse('2026-12-25T12:00:00.000Z')

// ---------------------------------------------------------------------------
// 合成快照 / 召回状态与断言组运行器
// ---------------------------------------------------------------------------

function makeSnapshot(overrides = {}) {
  return {
    continuity: {
      base_persona: '合成基础人格：简短温和',
      current_state: '合成当前状态：用户在整理阳台',
      state_version: 1,
      updated_at: null,
    },
    pinned: [{ id: 'p1', line: '- [p1] 合成固定事实：用户不吃香菜', tier: 'pinned' }],
    hot: [{ id: 'h1', line: '- [h1] 合成活跃记忆：蓝莓盆栽（主题 生活｜热度 0.50）', tier: 'hot', heat: 0.5, topic: '生活' }],
    tokens: {
      mode: 'estimated',
      pinned: 20,
      hot: 40,
      continuity: 16,
      budgets: { pinned: 160, hot: 960, recalled: 480, snapshot: 1600 },
    },
    overflow: { pinned: [], pinnedTotal: 1 },
    ...overrides,
  }
}

function makeRecall(at, overrides = {}) {
  return {
    at,
    cue: '蓝莓',
    status: 'matched',
    tokens: 20,
    degraded: null,
    items: [{ line: '- [h1] 合成活跃记忆：蓝莓盆栽（主题 生活｜热度 0.50｜匹配 0.90）' }],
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

const FULL_CODES = (result) => result.findings.map((finding) => finding.code)

// ---------------------------------------------------------------------------
// 1. splitStableVolatile
// ---------------------------------------------------------------------------

console.log('splitStableVolatile')

test('有召回：易变尾部从「■ 快照统计…」标题行开始，包含统计与召回条目', () => {
  const text = renderSnapshotText(makeSnapshot(), makeRecall(NOW), NOW)
  const split = splitStableVolatile(text)
  assert.equal(split.splitAt, text.indexOf('■ 快照统计'))
  assert.equal(split.stable + split.volatile, text)
  assert.equal(split.splitAt, split.stable.length)
  assert.ok(split.stable.includes('■ 连续性状态'))
  assert.ok(split.stable.includes('■ 活跃记忆'))
  assert.ok(!split.stable.includes(STATS_SECTION_NAME))
  assert.ok(!split.stable.includes(RECALL_SECTION_NAME))
  assert.ok(split.volatile.startsWith('■ 快照统计（v1｜'), '易变尾部应从快照统计开始')
  assert.ok(split.volatile.includes('■ 本线索召回（状态 matched，线索「蓝莓」）'))
  assert.ok(split.volatile.includes('- [h1] 合成活跃记忆'))
  assert.equal(split.volatile.endsWith('- [h1] 合成活跃记忆：蓝莓盆栽（主题 生活｜热度 0.50｜匹配 0.90）'), true)
  assert.equal(text.includes('lexical_fallback'), false, '正常卡片召回不应被标成降级')
})

test('无召回：统计段与「本轮无召回」提示仍属于易变尾部，stable 不含统计标题', () => {
  const text = renderSnapshotText(makeSnapshot(), null, NOW)
  const split = splitStableVolatile(text)
  assert.equal(split.splitAt, text.indexOf('■ 快照统计'))
  assert.equal(split.stable + split.volatile, text)
  assert.ok(split.stable.includes('■ 活跃记忆'))
  assert.ok(!split.stable.includes(STATS_SECTION_NAME))
  // 尾部统计之后是 sectionBlock('本线索召回', [])：标题行 →「（空）」→ 无召回提示。
  assert.ok(split.volatile.startsWith('■ 快照统计（v1｜'))
  assert.ok(split.volatile.includes('■ 本线索召回\n（空）\n（本轮无召回'))
  assert.equal(split.stable, text.slice(0, split.splitAt))
})

test('没有召回标题时 volatile 为空、stable 为全文、splitAt 为文末', () => {
  const text = '纯合成文本\n没有任何召回标题行'
  const split = splitStableVolatile(text)
  assert.deepEqual(split, { stable: text, volatile: '', splitAt: text.length })
})

test('空串 / null / undefined 安全', () => {
  assert.deepEqual(splitStableVolatile(''), { stable: '', volatile: '', splitAt: 0 })
  assert.deepEqual(splitStableVolatile(null), { stable: '', volatile: '', splitAt: 0 })
  assert.deepEqual(splitStableVolatile(undefined), { stable: '', volatile: '', splitAt: 0 })
})

test('支持「【本线索召回…】」标题前缀、前导空白与 CRLF 换行', () => {
  const bracket = ['【陪伴记忆快照】合成标题', '【连续性状态】', '（合成）', '【本线索召回（状态 matched，线索「蓝莓」）】', '- [h1] 合成召回'].join('\n')
  const bracketSplit = splitStableVolatile(bracket)
  assert.equal(bracketSplit.splitAt, bracket.indexOf('【本线索召回'))
  assert.equal(bracketSplit.stable + bracketSplit.volatile, bracket)
  assert.ok(bracketSplit.volatile.startsWith('【本线索召回'))

  const indented = '稳定行\n   ■ 本线索召回（480 tokens 上限）\n（本轮无召回）'
  const indentedSplit = splitStableVolatile(indented)
  assert.equal(indentedSplit.splitAt, indented.indexOf('   ■ 本线索召回'))
  assert.equal(indentedSplit.stable, '稳定行\n')
  assert.ok(indentedSplit.volatile.startsWith('   ■ 本线索召回'))

  const crlf = '【陪伴记忆快照】合成标题\r\n■ 固定事实（0 条，0/160 tokens）\r\n（空）\r\n■ 本线索召回（480 tokens 上限）\r\n（本轮无召回）\r\n'
  const crlfSplit = splitStableVolatile(crlf)
  assert.equal(crlfSplit.splitAt, crlf.indexOf('■ 本线索召回'))
  assert.equal(crlfSplit.stable + crlfSplit.volatile, crlf)
  assert.ok(crlfSplit.stable.endsWith('\r\n'))
  assert.ok(crlfSplit.volatile.startsWith('■ 本线索召回'))
})

// ---------------------------------------------------------------------------
// 2. splitSnapshotSections
// ---------------------------------------------------------------------------

console.log('splitSnapshotSections')

test('解析真实 renderSnapshotText 输出（有召回）：段名、label、偏移与原文覆盖', () => {
  const text = renderSnapshotText(makeSnapshot(), makeRecall(NOW), NOW)
  const sections = splitSnapshotSections(text)
  assert.deepEqual(
    sections.map((section) => section.name),
    ['陪伴记忆快照', '连续性状态', '固定事实', '活跃记忆', '快照统计', '本线索召回'],
  )
  assert.equal(sections[0].start, 0)
  assert.equal(sections[0].label, '陪伴记忆快照')
  assert.ok(sections[0].text.startsWith('【陪伴记忆快照】估算预算 1600 tokens（estimated）'))
  assert.equal(sections[1].name, '连续性状态')
  assert.equal(sections[1].label, '连续性状态（不参加事件排序）')
  assert.equal(sections[2].label, '固定事实')
  assert.equal(sections[3].label, '活跃记忆')
  assert.equal(
    sections[4].label,
    '快照统计（v1｜连续性 16/960 tokens｜固定 1 条、20/160 tokens｜活跃 1 条、40/960 tokens｜召回 1 条、20/480 tokens｜合计 80/1600 tokens｜estimated）',
  )
  assert.equal(sections[4].start, text.indexOf('■ 快照统计'))
  assert.equal(sections[5].name, '本线索召回')
  assert.equal(sections[5].label, '本线索召回（状态 matched，线索「蓝莓」）')
  assert.equal(sections[5].start, text.indexOf('■ 本线索召回'))
  assert.equal(sections[5].end, text.length)
  assert.equal(sections.map((section) => section.text).join(''), text)
  for (let index = 0; index < sections.length; index += 1) {
    assert.equal(sections[index].text, text.slice(sections[index].start, sections[index].end))
    if (index + 1 < sections.length) assert.equal(sections[index].end, sections[index + 1].start)
  }
  assert.equal(sections.slice(4).map((section) => section.text).join(''), splitStableVolatile(text).volatile)
})

test('解析无召回输出：「本线索召回」段含空状态与提示行，统计段紧随其前', () => {
  const text = renderSnapshotText(makeSnapshot(), null, NOW)
  const sections = splitSnapshotSections(text)
  assert.deepEqual(
    sections.map((section) => section.name),
    ['陪伴记忆快照', '连续性状态', '固定事实', '活跃记忆', '快照统计', '本线索召回'],
  )
  assert.ok(sections[4].label.startsWith('快照统计（v1｜'))
  assert.ok(sections[4].label.includes('召回 0 条、0/480 tokens'))
  assert.equal(sections[5].label, '本线索召回')
  assert.ok(sections[5].text.endsWith('（本轮无召回。冷库未打开：只有用户给出线索时才调用 memory_recall。）'))
  assert.equal(sections.slice(4).map((section) => section.text).join(''), splitStableVolatile(text).volatile)
})

test('降级标签仅在真实降级时出现；缺失 degraded 字段也安全', () => {
  const clean = renderSnapshotText(makeSnapshot(), makeRecall(NOW), NOW)
  assert.equal(clean.includes('lexical_fallback'), false)
  assert.equal(clean.includes('降级'), false)

  const degraded = renderSnapshotText(makeSnapshot(), makeRecall(NOW, { degraded: 'archive_index_max_entries' }), NOW)
  assert.ok(degraded.includes('｜降级 archive_index_max_entries）'))

  const legacy = makeRecall(NOW)
  delete legacy.degraded
  const legacyText = renderSnapshotText(makeSnapshot(), legacy, NOW)
  assert.ok(legacyText.includes('■ 本线索召回（状态 matched，线索「蓝莓」）'))
  assert.equal(legacyText.includes('undefined'), false)
  assert.equal(legacyText.includes('降级'), false)
})

test('支持「【...】」标题风格、括号内标题与省略号归一化', () => {
  const text = [
    '【陪伴记忆快照】合成标题',
    '【连续性状态（不参加事件排序）】',
    '基础人格：合成',
    '【固定事实】',
    '- [p1] 合成',
    '【活跃记忆】',
    '（空）',
    '【本线索召回（状态 matched，线索「蓝莓」）】',
    '- [h1] 合成召回',
    '【本线索召回…】',
    '（补充）',
  ].join('\n')
  const sections = splitSnapshotSections(text)
  assert.deepEqual(
    sections.map((section) => section.name),
    ['陪伴记忆快照', '连续性状态', '固定事实', '活跃记忆', '本线索召回', '本线索召回'],
  )
  assert.equal(sections[1].label, '连续性状态（不参加事件排序）')
  assert.equal(sections.length, 6)
  assert.equal(sections[5].label, '本线索召回…')
  assert.equal(sections.map((section) => section.text).join(''), text)
  assert.equal(sections[4].start, text.indexOf('【本线索召回（状态'))
})

test('首标题前的正文与无标题文本作为「前言」段，空输入返回 []', () => {
  const preamble = '第一行正文\n■ 固定事实（0 条，0/160 tokens）\n（空）'
  const sections = splitSnapshotSections(preamble)
  assert.deepEqual(sections.map((section) => section.name), ['前言', '固定事实'])
  assert.equal(sections[0].text, '第一行正文\n')
  assert.equal(sections[0].start, 0)
  assert.equal(sections[0].end, '第一行正文\n'.length)
  assert.equal(sections.map((section) => section.text).join(''), preamble)

  const plain = '没有任何标题的合成文本'
  assert.deepEqual(splitSnapshotSections(plain), [
    { name: '前言', label: '前言', text: plain, start: 0, end: plain.length },
  ])
  assert.deepEqual(splitSnapshotSections(''), [])
  assert.deepEqual(splitSnapshotSections(null), [])
})

test('CRLF 行：标题内容不含 \\r，段文本拼接仍等于原文', () => {
  const text = '【陪伴记忆快照】标题\r\n■ 固定事实（0 条，0/160 tokens）\r\n（空）\r\n■ 本线索召回（480 tokens 上限）\r\n（本轮无召回）\r\n'
  const sections = splitSnapshotSections(text)
  assert.deepEqual(sections.map((section) => section.name), ['陪伴记忆快照', '固定事实', '本线索召回'])
  assert.equal(sections[1].label, '固定事实（0 条，0/160 tokens）')
  assert.equal(sections[2].start, text.indexOf('■ 本线索召回'))
  assert.equal(sections[2].text, '■ 本线索召回（480 tokens 上限）\r\n（本轮无召回）\r\n')
  assert.equal(sections.map((section) => section.text).join(''), text)
})

// ---------------------------------------------------------------------------
// 3. fingerprint
// ---------------------------------------------------------------------------

console.log('fingerprint')

test('确定性、区分不同文本、固定 FNV-1a 32-bit 向量、别名一致', () => {
  assert.equal(fingerprint('陪伴记忆'), fingerprint('陪伴记忆'))
  assert.notEqual(fingerprint('陪伴记忆'), fingerprint('陪伴记忆！'))
  assert.match(fingerprint('合成文本'), /^[0-9a-f]{8}$/)
  assert.equal(fingerprint(''), '811c9dc5')
  assert.equal(fingerprint('abc'), '1a47e90b')
  assert.equal(fingerprint('hello'), '4f9f2cab')
  assert.equal(snapshotFingerprint('abc'), fingerprint('abc'))
  assert.equal(snapshotFingerprint('合成'), fingerprint('合成'))
})

test('空值与类型收口：null / undefined / 数字不抛错', () => {
  assert.equal(fingerprint(null), fingerprint(''))
  assert.equal(fingerprint(undefined), fingerprint(''))
  assert.equal(fingerprint(123), fingerprint('123'))
  assert.equal(fingerprint(0), fingerprint('0'))
})

// ---------------------------------------------------------------------------
// 4. longestCommonPrefix / commonPrefixStats
// ---------------------------------------------------------------------------

console.log('longestCommonPrefix / commonPrefixStats')

test('两个字符串的公共前缀：全同 / 部分 / 无公共 / 空输入 / 代理对不截断', () => {
  assert.equal(longestCommonPrefix('陪伴记忆快照', '陪伴记忆快照！'), '陪伴记忆快照')
  assert.equal(longestCommonPrefix('abc', 'abd'), 'ab')
  assert.equal(longestCommonPrefix('abc', 'xyz'), '')
  assert.equal(longestCommonPrefix('', 'abc'), '')
  assert.equal(longestCommonPrefix(null, undefined), '')
  assert.equal(longestCommonPrefix('a😀b', 'a😀c'), 'a😀')
})

test('commonPrefixStats：全部相同', () => {
  const stats = commonPrefixStats(['同一段文本', '同一段文本'])
  assert.equal(stats.ok, true)
  assert.equal(stats.count, 2)
  assert.equal(stats.commonPrefix, '同一段文本')
  assert.equal(stats.commonPrefixChars, 5)
  assert.equal(stats.commonPrefixTokens, estimateInjectionTokens('同一段文本'))
  assert.equal(stats.shortestChars, 5)
  assert.equal(stats.longestChars, 5)
  assert.equal(stats.avgChars, 5)
  assert.equal(stats.commonPrefixRatio, 1)
  assert.equal(stats.allIdentical, true)
})

test('commonPrefixStats：部分公共与无公共，支持 {label,text} 与自定义估算器', () => {
  const partial = commonPrefixStats([
    { label: 'a', text: '■ 固定事实\n（空）' },
    { label: 'b', text: '■ 固定事实\n- [p1] 合成' },
  ])
  assert.equal(partial.commonPrefix, '■ 固定事实\n')
  assert.equal(partial.commonPrefixChars, '■ 固定事实\n'.length)
  assert.equal(partial.commonPrefixTokens, estimateInjectionTokens('■ 固定事实\n'))
  assert.equal(partial.shortestChars, '■ 固定事实\n（空）'.length)
  assert.equal(partial.longestChars, '■ 固定事实\n- [p1] 合成'.length)
  assert.ok(partial.commonPrefixRatio > 0 && partial.commonPrefixRatio < 1)
  assert.equal(partial.allIdentical, false)

  const none = commonPrefixStats(['ABC', 'abc'])
  assert.equal(none.commonPrefix, '')
  assert.equal(none.commonPrefixChars, 0)
  assert.equal(none.commonPrefixTokens, 0)
  assert.equal(none.commonPrefixRatio, 0)
  assert.equal(none.allIdentical, false)

  const custom = commonPrefixStats(['abcd', 'abef'], { estimateTokens: (text) => text.length })
  assert.equal(custom.commonPrefix, 'ab')
  assert.equal(custom.commonPrefixTokens, 2)
})

test('commonPrefixStats：空数组 / 单样本 / 空串样本安全', () => {
  const empty = commonPrefixStats([])
  assert.equal(empty.ok, false)
  assert.equal(empty.count, 0)
  assert.equal(empty.commonPrefix, '')
  assert.equal(empty.commonPrefixChars, 0)
  assert.equal(empty.commonPrefixTokens, 0)
  assert.equal(empty.commonPrefixRatio, 0)
  assert.equal(empty.allIdentical, false)

  const single = commonPrefixStats(['abc'])
  assert.equal(single.ok, true)
  assert.equal(single.count, 1)
  assert.equal(single.commonPrefix, 'abc')
  assert.equal(single.commonPrefixRatio, 1)
  assert.equal(single.allIdentical, true)

  const blank = commonPrefixStats(['', ''])
  assert.equal(blank.ok, true)
  assert.equal(blank.commonPrefixChars, 0)
  assert.equal(blank.commonPrefixRatio, 0)
  assert.equal(blank.allIdentical, true)

  assert.equal(commonPrefixStats(null).ok, false)
})

// ---------------------------------------------------------------------------
// 5. auditInjectionCache：两样本全同
// ---------------------------------------------------------------------------

console.log('auditInjectionCache')

test('两个完全相同的无召回样本：全文即公共前缀，稳定前缀一致，易变段在尾部', () => {
  const text = renderSnapshotText(makeSnapshot(), null, NOW)
  const result = auditInjectionCache([
    { label: 't0', text },
    { label: 't1', text },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.reason, null)
  assert.equal(result.count, 2)
  assert.equal(result.commonPrefix, text)
  assert.equal(result.commonPrefixChars, text.length)
  assert.equal(result.commonPrefixTokens, estimateInjectionTokens(text))
  assert.equal(result.commonPrefixRatio, 1)
  assert.equal(result.stablePrefixIntact, true)
  assert.equal(result.volatileAtEnd, true)
  assert.equal(result.stableFingerprint, fingerprint(splitStableVolatile(text).stable))
  assert.equal(result.samples.length, 2)

  const first = result.samples[0]
  assert.equal(first.label, 't0')
  assert.equal(first.chars, text.length)
  assert.equal(first.tokens, engineEstimateTokens(text))
  assert.equal(first.stableChars + first.volatileChars, text.length)
  assert.equal(first.stableChars, splitStableVolatile(text).splitAt)
  assert.equal(first.stableTokens, engineEstimateTokens(splitStableVolatile(text).stable))
  assert.equal(first.volatileTokens, engineEstimateTokens(splitStableVolatile(text).volatile))
  assert.equal(first.stableRatio, first.stableChars / first.chars)
  assert.equal(first.fingerprint, fingerprint(text))
  assert.equal(first.stableFingerprint, fingerprint(splitStableVolatile(text).stable))
  assert.equal(first.volatileFingerprint, fingerprint(splitStableVolatile(text).volatile))
  assert.equal(first.volatileAtEnd, true)
  assert.equal(first.hasRecallSection, true)
  assert.ok(first.stableRatio > 0 && first.stableRatio < 1)

  const codes = FULL_CODES(result)
  assert.ok(codes.includes('common-prefix'))
  assert.ok(codes.includes('stable-prefix-intact'))
  assert.ok(codes.includes('volatile-at-end'))
  assert.ok(codes.includes('identical-samples'))
  assert.ok(result.suggestions.length > 0)
  assert.equal(result.samples[1].fingerprint, result.samples[0].fingerprint)
})

// ---------------------------------------------------------------------------
// 6. auditInjectionCache：稳定段变化（连续性更新）
// ---------------------------------------------------------------------------

console.log('auditInjectionCache 稳定段漂移')

test('连续性正文变化：稳定前缀在连续性正文处漂移，不再被版本号提前截断', () => {
  const before = renderSnapshotText(makeSnapshot(), null, NOW)
  const changed = makeSnapshot({
    continuity: {
      ...makeSnapshot().continuity,
      current_state: '合成当前状态：用户改去整理书架（已更新）',
      state_version: 2,
    },
  })
  const after = renderSnapshotText(changed, null, NOW)
  const result = auditInjectionCache([
    { label: 'before', text: before },
    { label: 'after', text: after },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.stablePrefixIntact, false)
  assert.equal(result.volatileAtEnd, true)
  assert.equal(result.stableFingerprint, null)
  assert.equal(result.commonPrefix, longestCommonPrefix(before, after))
  assert.equal(result.commonPrefixChars, result.commonPrefix.length)
  assert.equal(result.commonPrefixTokens, estimateInjectionTokens(result.commonPrefix))
  // 版本号已移出内容区，公共前缀穿过连续性标题与基础人格，直到当前相处状态正文的变化处。
  assert.ok(result.commonPrefix.includes('■ 连续性状态（不参加事件排序）\n基础人格：合成基础人格：简短温和\n当前相处状态：合成当前状态：用户'))
  assert.ok(!result.commonPrefix.includes('■ 固定事实'))
  assert.ok(!result.commonPrefix.includes('■ 快照统计'))
  assert.ok(result.commonPrefixChars > before.indexOf('■ 连续性状态'))
  assert.ok(result.commonPrefixChars > before.indexOf('当前相处状态：'))
  assert.ok(result.commonPrefixChars < before.indexOf('■ 快照统计'))
  assert.ok(result.commonPrefixChars < result.samples[0].stableChars)
  assert.ok(result.samples[0].stableFingerprint !== result.samples[1].stableFingerprint)

  const codes = FULL_CODES(result)
  assert.ok(codes.includes('stable-prefix-drift'))
  assert.ok(codes.includes('stable-section-drift'))
  assert.ok(!codes.includes('stable-section-layout-drift'))
  assert.ok(codes.includes('volatile-at-end'))
  const sectionFinding = result.findings.find((finding) => finding.code === 'stable-section-drift')
  assert.ok(sectionFinding.message.includes('连续性状态'))
  assert.ok(result.suggestions.some((suggestion) => suggestion.includes('连续性状态')))
  assert.ok(result.suggestions.some((suggestion) => suggestion.includes('state_version')))
})

test('仅版本号 / 统计数字变化：内容区稳定前缀保持一致，公共前缀只止于统计段', () => {
  const base = makeSnapshot()
  const changed = makeSnapshot({
    continuity: { ...base.continuity, state_version: 2 },
    tokens: { ...base.tokens, hot: 44, pinned: 22 },
  })
  const before = renderSnapshotText(base, null, NOW)
  const after = renderSnapshotText(changed, null, NOW)
  const result = auditInjectionCache([
    { label: 'before', text: before },
    { label: 'after', text: after },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.stablePrefixIntact, true)
  assert.equal(result.volatileAtEnd, true)
  const split = splitStableVolatile(before)
  assert.equal(splitStableVolatile(after).stable, split.stable)
  assert.equal(result.stableFingerprint, fingerprint(split.stable))
  // 公共前缀在内容区之后继续进入「快照统计」，在第一个变化字符（v1 / v2）处停止。
  assert.equal(result.commonPrefix, `${split.stable}■ 快照统计（v`)
  assert.equal(result.commonPrefixChars, split.stable.length + '■ 快照统计（v'.length)
  assert.ok(!result.commonPrefix.includes('■ 本线索召回'))
  assert.notEqual(result.samples[0].fingerprint, result.samples[1].fingerprint)
  assert.notEqual(result.samples[0].volatileFingerprint, result.samples[1].volatileFingerprint)
  const codes = FULL_CODES(result)
  assert.ok(codes.includes('stable-prefix-intact'))
  assert.ok(codes.includes('volatile-at-end'))
  assert.ok(!codes.includes('stable-prefix-drift'))
})

test('召回内容变化不影响稳定前缀：带召回与不带召回样本的稳定段一致', () => {
  const withoutRecall = renderSnapshotText(makeSnapshot(), null, NOW)
  const withRecall = renderSnapshotText(makeSnapshot(), makeRecall(NOW), NOW)
  const result = auditInjectionCache([
    { label: 'no-recall', text: withoutRecall },
    { label: 'recall', text: withRecall },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.stablePrefixIntact, true)
  assert.equal(result.volatileAtEnd, true)
  const split = splitStableVolatile(withoutRecall)
  assert.equal(split.stable, splitStableVolatile(withRecall).stable)
  // 字符级公共前缀 = 稳定前缀 + 统计段中两条样本共享的前缀，到召回条数（0 / 1）处首次分叉。
  assert.equal(
    result.commonPrefix,
    `${split.stable}■ 快照统计（v1｜连续性 16/960 tokens｜固定 1 条、20/160 tokens｜活跃 1 条、40/960 tokens｜召回 `,
  )
  assert.ok(result.commonPrefix.startsWith(split.stable))
  assert.ok(result.commonPrefix.endsWith('■ 快照统计（v1｜连续性 16/960 tokens｜固定 1 条、20/160 tokens｜活跃 1 条、40/960 tokens｜召回 '))
  assert.ok(withoutRecall.slice(result.commonPrefixChars).startsWith('0 条、0/480 tokens'))
  assert.ok(withRecall.slice(result.commonPrefixChars).startsWith('1 条、20/480 tokens'))
  assert.equal(result.samples[0].stableFingerprint, result.samples[1].stableFingerprint)
  assert.notEqual(result.samples[0].volatileFingerprint, result.samples[1].volatileFingerprint)
  assert.notEqual(result.samples[0].fingerprint, result.samples[1].fingerprint)
  assert.ok(result.samples[0].volatileChars > 0)
  assert.ok(result.samples[1].volatileChars > 0)
  assert.ok(result.commonPrefixRatio < 1)
  const codes = FULL_CODES(result)
  assert.ok(codes.includes('stable-prefix-intact'))
  assert.ok(codes.includes('volatile-at-end'))
  assert.ok(!codes.includes('identical-samples'))
  assert.ok(!codes.includes('stable-prefix-drift'))
})

// ---------------------------------------------------------------------------
// 7. auditInjectionCache：易变段位置
// ---------------------------------------------------------------------------

console.log('auditInjectionCache 易变段位置')

test('召回段不在末尾（后面还有活跃记忆）：volatileAtEnd=false 且给出建议', () => {
  const misplaced = [
    '【陪伴记忆快照】合成标题',
    '■ 连续性状态（不参加事件排序）（v1，8/960 tokens）',
    '基础人格：合成',
    '■ 本线索召回（状态 matched，线索「蓝莓」）（1 条，20/480 tokens，lexical_fallback）',
    '- [h1] 合成召回行',
    '■ 活跃记忆（1 条，20/960 tokens）',
    '- [h1] 合成活跃记忆',
  ].join('\n')
  assert.deepEqual(
    splitSnapshotSections(misplaced).map((section) => section.name),
    ['陪伴记忆快照', '连续性状态', '本线索召回', '活跃记忆'],
  )
  const split = splitStableVolatile(misplaced)
  assert.equal(split.splitAt, misplaced.indexOf('■ 本线索召回'))
  assert.equal(split.stable + split.volatile, misplaced)

  const result = auditInjectionCache([
    { label: 'bad-1', text: misplaced },
    { label: 'bad-2', text: misplaced },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.volatileAtEnd, false)
  assert.equal(result.stablePrefixIntact, true)
  assert.equal(result.samples[0].volatileAtEnd, false)
  assert.ok(FULL_CODES(result).includes('volatile-not-at-end'))
  assert.ok(result.suggestions.some((suggestion) => suggestion.includes('最后一段')))
})

test('出现两个召回段：volatileAtEnd=false', () => {
  const twice = [
    '■ 固定事实（0 条，0/160 tokens）',
    '（空）',
    '■ 本线索召回（480 tokens 上限）',
    '（本轮无召回）',
    '■ 本线索召回（480 tokens 上限）',
    '（本轮无召回）',
  ].join('\n')
  const result = auditInjectionCache([twice, twice])
  assert.equal(result.ok, true)
  assert.equal(result.volatileAtEnd, false)
  assert.ok(FULL_CODES(result).includes('volatile-not-at-end'))
})

test('召回段在第一行（没有稳定前缀）：stable 为空，给出 empty-stable-prefix', () => {
  const leading = '■ 本线索召回（状态 matched，线索「蓝莓」）（1 条，20/480 tokens，lexical_fallback）\n- [h1] 合成召回行'
  const result = auditInjectionCache([leading, leading])
  assert.equal(result.ok, true)
  assert.equal(result.stablePrefixIntact, false)
  assert.equal(result.samples[0].stableChars, 0)
  assert.equal(result.samples[0].stableRatio, 0)
  assert.equal(result.stableFingerprint, null)
  assert.ok(FULL_CODES(result).includes('empty-stable-prefix'))
  assert.ok(result.suggestions.some((suggestion) => suggestion.includes('放在最前面')))
})

test('一部分样本没有召回标题：给出 recall-section-missing 警告但结论仍可用', () => {
  const text = renderSnapshotText(makeSnapshot(), null, NOW)
  const result = auditInjectionCache([{ label: 'full', text }, { label: 'plain', text: '纯合成文本' }])
  assert.equal(result.ok, true)
  assert.equal(result.stablePrefixIntact, false)
  assert.ok(FULL_CODES(result).includes('recall-section-missing'))
  assert.ok(FULL_CODES(result).includes('stable-prefix-drift'))
  assert.ok(result.findings.some((finding) => finding.code === 'recall-section-missing' && finding.message.includes('plain')))
})

test('全部样本都是普通文本（无召回标题）：公共前缀为全文但不被当作稳定快照', () => {
  const result = auditInjectionCache(['hello', 'hello'])
  assert.equal(result.ok, true)
  assert.equal(result.commonPrefix, 'hello')
  assert.equal(result.commonPrefixChars, 5)
  assert.equal(result.stablePrefixIntact, true)
  assert.equal(result.samples[0].volatileChars, 0)
  assert.ok(FULL_CODES(result).includes('recall-section-missing'))
  assert.ok(FULL_CODES(result).includes('identical-samples'))
})

// ---------------------------------------------------------------------------
// 8. 样本不足 / 空输入安全
// ---------------------------------------------------------------------------

console.log('样本不足与空输入')

test('少于 2 个样本或非数组输入：ok=false、reason=insufficient-samples，不抛错', () => {
  const inputs = [undefined, null, [], 'only-one', 42, {}, [{ label: 'solo', text: '只有一个样本' }]]
  for (const input of inputs) {
    const result = auditInjectionCache(input)
    assert.equal(typeof result, 'object')
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'insufficient-samples')
    assert.ok(Array.isArray(result.samples))
    assert.ok(Array.isArray(result.findings))
    assert.ok(Array.isArray(result.suggestions))
    assert.equal(result.commonPrefix, '')
    assert.equal(result.commonPrefixChars, 0)
    assert.equal(result.commonPrefixTokens, 0)
    assert.equal(result.commonPrefixRatio, 0)
    assert.equal(result.stablePrefixIntact, false)
    assert.equal(result.volatileAtEnd, false)
    assert.equal(result.findings[0].code, 'insufficient-samples')
    assert.ok(result.suggestions.length > 0)
  }
  const one = auditInjectionCache([{ label: 'solo', text: '只有一个样本' }])
  assert.equal(one.count, 1)
  assert.equal(one.samples.length, 1)
  assert.equal(one.samples[0].label, 'solo')
  assert.equal(one.samples[0].chars, '只有一个样本'.length)
})

test('两个空文本样本：ok=false、reason=empty-samples；null 样本项也安全', () => {
  for (const input of [
    [
      { label: 'a', text: '' },
      { label: 'b', text: '' },
    ],
    ['', ''],
    [null, undefined],
    [{}, {}],
  ]) {
    const result = auditInjectionCache(input)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'empty-samples')
    assert.equal(result.count, 2)
    assert.equal(result.samples.length, 2)
    assert.equal(result.stablePrefixIntact, false)
    assert.equal(result.volatileAtEnd, false)
    assert.equal(result.commonPrefixChars, 0)
    assert.ok(result.findings.some((finding) => finding.code === 'empty-samples'))
    assert.ok(result.suggestions.length > 0)
  }
})

test('一个空一个非空：稳定前缀缺失，但审计仍可运行', () => {
  const result = auditInjectionCache(['abc', ''])
  assert.equal(result.ok, true)
  assert.equal(result.count, 2)
  assert.equal(result.stablePrefixIntact, false)
  assert.equal(result.commonPrefixChars, 0)
  assert.equal(result.samples[1].stableRatio, 0)
  assert.ok(FULL_CODES(result).includes('stable-prefix-missing'))
})

test('非对象参数 / 非法 options 安全', () => {
  const text = renderSnapshotText(makeSnapshot(), null, NOW)
  const result = auditInjectionCache([text, text], null)
  assert.equal(result.ok, true)
  const withBadOption = auditInjectionCache([text, text], { estimateTokens: 'not-a-function' })
  assert.equal(withBadOption.ok, true)
  assert.equal(withBadOption.samples[0].tokens, estimateInjectionTokens(text))
  assert.equal(commonPrefixStats(['ab', 'ab'], null).commonPrefixTokens, estimateInjectionTokens('ab'))
})

// ---------------------------------------------------------------------------
// 9. token 估算
// ---------------------------------------------------------------------------

console.log('token 估算')

test('estimateInjectionTokens 与 lib/engine.js 的 estimateTokens 一致，空值返回 0', () => {
  const samples = [
    '',
    '中文abc123',
    '陪伴记忆快照（estimated）：固定 160 / 活跃 960 / 召回 480',
    '■ 【】⚠ 中文，。！\n\t- [id] 合成文本',
    'emoji 😀 与全角ＡＢＣ１２３',
    renderSnapshotText(makeSnapshot(), makeRecall(NOW), NOW),
  ]
  for (const text of samples) {
    assert.equal(estimateInjectionTokens(text), engineEstimateTokens(text))
  }
  assert.equal(estimateInjectionTokens(''), 0)
  assert.equal(estimateInjectionTokens(null), 0)
  assert.equal(estimateInjectionTokens(undefined), 0)
  assert.equal(estimateInjectionTokens(0), 0)
})

test('审计摘要里的 tokens 字段与估算器一致，options.estimateTokens 可覆盖', () => {
  const text = renderSnapshotText(makeSnapshot(), makeRecall(NOW), NOW)
  const result = auditInjectionCache([text, text])
  const split = splitStableVolatile(text)
  assert.equal(result.samples[0].tokens, engineEstimateTokens(text))
  assert.equal(result.samples[0].stableTokens, engineEstimateTokens(split.stable))
  assert.equal(result.samples[0].volatileTokens, engineEstimateTokens(split.volatile))
  assert.equal(result.commonPrefixTokens, engineEstimateTokens(text))
  assert.equal(result.commonPrefixChars, text.length)

  const custom = auditInjectionCache([{ label: 'a', text: 'abcd' }, { label: 'b', text: 'abcd' }], {
    estimateTokens: (value) => value.length,
  })
  assert.equal(custom.ok, true)
  assert.equal(custom.samples[0].tokens, 4)
  assert.equal(custom.samples[0].stableTokens, 4)
  assert.equal(custom.commonPrefixTokens, 4)
})

// ---------------------------------------------------------------------------
// 10. 不修改入参
// ---------------------------------------------------------------------------

console.log('不修改入参')

test('冻结 samples 与 options 后调用全部公开函数不抛错，输入保持原样', () => {
  const samples = deepFreeze([
    { label: 'a', text: renderSnapshotText(makeSnapshot(), null, NOW) },
    { label: 'b', text: renderSnapshotText(makeSnapshot(), makeRecall(NOW), NOW) },
  ])
  const before = JSON.stringify(samples)
  const options = deepFreeze({ estimateTokens: (value) => value.length })

  assert.equal(splitStableVolatile(samples[0].text).splitAt > 0, true)
  assert.ok(splitSnapshotSections(samples[0].text).length >= 5)
  assert.equal(typeof longestCommonPrefix(samples[0].text, samples[1].text), 'string')
  assert.equal(typeof fingerprint(samples[0].text), 'string')
  assert.equal(commonPrefixStats(samples, options).ok, true)
  const result = auditInjectionCache(samples, options)
  assert.equal(result.ok, true)
  assert.equal(result.count, 2)
  assert.equal(result.commonPrefixChars, commonPrefixStats(samples, options).commonPrefixChars)

  assert.equal(JSON.stringify(samples), before)
  assert.ok(!Object.is(result.samples, samples))
  assert.ok(!Object.is(result.samples[0], samples[0]))
  assert.ok(Array.isArray(result.findings))
  assert.ok(Array.isArray(result.suggestions))
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log('')
console.log(`injection-cache：${passed} 组通过，${failed} 组失败`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
  process.exitCode = 1
}
