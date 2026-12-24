/**
 * 会话摘要层测试：只用合成的假对话数据，不读取真实归档或用户数据。
 * 运行：node tests/session-summaries.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  SUMMARY_DEFAULTS,
  ROUTE_DEFAULTS,
  RECALL_DEFAULTS,
  SUMMARY_STOP_TOKENS,
  isDialogueEntry,
  groupBySession,
  buildSessionSummary,
  buildSessionSummaries,
  buildWindowSummaries,
  scoreSessionSummary,
  routeSessions,
  recallViaSessions,
  saveSessionSummaries,
  loadSessionSummaries,
} from '../lib/session-summaries.js'

// ---------------------------------------------------------------------------
// 合成数据与断言组运行器
// ---------------------------------------------------------------------------

const AT = (minute) => new Date(Date.UTC(2026, 0, 10, 8, minute, 0)).toISOString()
const turn = (session_id, seq, minute, speaker, text, extra = {}) => ({
  kind: 'turn',
  session_id,
  seq,
  at: AT(minute),
  speaker,
  text,
  ...extra,
})

// 会话 A：星图观测（原始归档形状，含重复、注入上下文、记忆卡、系统消息、空正文、空 session）
const arkEntries = [
  turn('s-ark', 3, 5, 'user', 'Click 偶尔会失效，截图确认一下坐标换算，图坐标乘 1.4815。'),
  turn('s-ark', 1, 0, 'user', '我想把星图观测的排程整理一下，顺便看看望远镜页面。'),
  turn('s-ark', 4, 6, 'assistant', '要注意主界面布局会漂，不要硬编码坐标。'),
  turn('s-ark', 2, 1, 'assistant', '好的，先打开排程界面，再核对望远镜列表。'),
  turn('s-ark', 1, 0, 'user', '我想把星图观测的排程整理一下，顺便看看望远镜页面。'),
  turn('s-ark', 99, 7, 'user', 'Current runtime context. Time sampled while preparing turn 1.'),
  { kind: 'turn', session_id: 's-ark', seq: 98, at: AT(7), speaker: 'user', text: '【陪伴记忆快照】估算预算 1600 tokens', system_context: true },
  { kind: 'memory', session_id: 's-ark', seq: 100, at: AT(7), speaker: 'user', text: '偏好：喜欢米饭' },
  { kind: 'turn', session_id: 's-ark', seq: 101, at: AT(8), speaker: 'system', text: '系统提示' },
  { kind: 'turn', session_id: 's-ark', seq: 102, at: AT(8), speaker: 'user', text: '   ' },
  { kind: 'turn', session_id: null, seq: 1, at: AT(0), speaker: 'user', text: '没有会话标识' },
]

// 会话 B：npm 插件（ArchiveIndex.entries 形状：没有 kind 字段，按普通对话处理）
const npmEntries = [
  { idx: 0, id: 's-npm#1', session_id: 's-npm', seq: 1, at: AT(30), speaker: 'user', text: 'npm 安装 dsh-companion-memory 插件失败，报错 EPERM 权限问题。', len: 12, tf: new Map() },
  { idx: 1, id: 's-npm#2', session_id: 's-npm', seq: 2, at: AT(31), speaker: 'assistant', text: '先检查 npm 版本和缓存目录权限，再重试安装。' },
  { idx: 2, id: 's-npm#3', session_id: 's-npm', seq: 3, at: AT(33), speaker: 'user', text: 'npm cache clean 之后安装成功了。' },
]

// 会话 C：周末天气
const weatherEntries = [
  turn('s-weather', 1, 60, 'user', '周末想去公园野餐，查一下天气和带的东西。'),
  turn('s-weather', 2, 61, 'assistant', '周末天气晴，适合野餐。带好水和防晒。'),
]

const allEntries = [...arkEntries, ...npmEntries, ...weatherEntries]

// 长综合会话：120 条日常闲聊（助手/用户/dsh/npm/插件 高频）+ 20 条超市小票话题 + 20 条星图观测话题。
// 不切窗时全局词频被日常词占据；按 20 条切窗后，话题窗口（index 6=超市小票、index 7=星图观测）各自独立。
const longGenericTexts = [
  ['user', '用户今天让助手装 dsh 插件，npm 安装一直报错。'],
  ['assistant', '助手先看 npm 日志，dsh 插件依赖没装好。'],
  ['user', '插件 10 20 true false end_if __ my_var 1.4815 再试一次。'],
  ['assistant', '用户别急，助手把 npm 缓存清掉再装插件。'],
  ['user', 'dsh 插件还是要用 npm 安装，助手再跑一遍。'],
  ['assistant', 'npm 安装完了，dsh 插件可以加载了。'],
  ['user', '用户检查一下 dsh 插件状态。'],
  ['assistant', '助手看过插件状态，dsh 加载正常。'],
  ['user', 'npm 和 dsh 插件先这样。'],
  ['assistant', '助手记下了，dsh 插件靠 npm 安装。'],
  ['user', '用户还有别的插件要装吗？'],
  ['assistant', '助手随时可以帮用户装 dsh 插件。'],
]
const longInvoiceTexts = [
  ['user', '上次那家超市的订单要开小票，抬头和税号我发你了。'],
  ['assistant', '好的，超市小票按购物费开，记账需要订单号和支付凭证。'],
  ['user', '超市小票金额是 1280 元，记账单怎么填？'],
  ['assistant', '记账单填购物费，附上超市小票和订单截图就行。'],
  ['user', '小票抬头写公司名，税号 1234567890 别写错。'],
  ['assistant', '已核对超市小票抬头和税号，记账材料齐了。'],
  ['user', '超市订单打印出来，和小票一起交给会计。'],
  ['assistant', '记账流程是先提交超市小票，再等会计审核。'],
  ['user', '会计说超市小票备注要写购物日期。'],
  ['assistant', '补上购物日期后重新提交记账。'],
  ['user', '记账通过了吗？超市小票别再出问题。'],
  ['assistant', '记账通过了，超市小票已经归档。'],
]
const longArkTexts = [
  ['user', '星图观测的望远镜排程要重新整理，先看排程界面。'],
  ['assistant', '望远镜列表里先把排程换好，再看目标。'],
  ['user', '星图观测这个目标排程怎么配？'],
  ['assistant', '排程带两个近卫望远镜，目标会好打很多。'],
  ['user', '望远镜练度不够，排程要不要换人？'],
  ['assistant', '先练望远镜等级，再调整星图观测排程。'],
  ['user', '排程保存好了，星图观测目标再试一次。'],
  ['assistant', '这次排程望远镜站位靠后，目标稳一点。'],
  ['user', '望远镜技能等级也要练，排程才强。'],
  ['assistant', '星图观测排程和望远镜练度一起提升。'],
  ['user', '今天就到这里，排程明天再打目标。'],
  ['assistant', '好的用户，星图观测排程已经记下。'],
]
const fillRows = (rows, count) => Array.from({ length: count }, (_, i) => rows[i % rows.length])
const longEntries = []
{
  let seq = 1
  let minute = 0
  for (const [speaker, text] of fillRows(longGenericTexts, 120)) longEntries.push(turn('s-main', seq++, minute++, speaker, text))
  for (const [speaker, text] of fillRows(longInvoiceTexts, 20)) longEntries.push(turn('s-main', seq++, minute++, speaker, text))
  for (const [speaker, text] of fillRows(longArkTexts, 20)) longEntries.push(turn('s-main', seq++, minute++, speaker, text))
}
const otherTopicEntries = [
  turn('s-other', 1, -50, 'user', '超市的小票要开公司抬头，记账需要税号。'),
  turn('s-other', 2, -49, 'assistant', '超市小票开好以后，记账单附上订单截图。'),
  turn('s-other', 3, -48, 'user', '超市记账多久到账？小票记得留好。'),
  turn('s-other', 4, -47, 'assistant', '会计审核完超市小票，记账一般三天到账。'),
]

// 合成摘要对象（用于屏蔽具体分词差异的匹配/路由测试）
const siliconSummary = {
  session_id: 's-silicon',
  summary: '讨论星云平台的 api 插件配置和报错处理。',
  keys: ['星云', '平台', 'api', '插件', '配置'],
  first_at: AT(9),
  last_at: AT(10),
  turn_count: 4,
  source_ids: ['s-silicon#1', 's-silicon#2', 's-silicon#3', 's-silicon#4'],
}
const weatherSummary = {
  session_id: 's-weather',
  summary: '周末去公园野餐，查一下天气。',
  keys: ['周末', '野餐', '天气', '公园'],
  first_at: AT(60),
  last_at: AT(61),
  turn_count: 2,
  source_ids: ['s-weather#1', 's-weather#2'],
}

let groupIndex = 0
const failures = []

async function group(name, fn) {
  groupIndex += 1
  try {
    await fn()
    console.log(`ok ${groupIndex} - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`not ok ${groupIndex} - ${name}`)
    console.error(error && error.stack ? error.stack : String(error))
  }
}

// ---------------------------------------------------------------------------
// 断言组
// ---------------------------------------------------------------------------

await group('默认参数与停用词表是只读常量', () => {
  assert.equal(SUMMARY_DEFAULTS.summaryMaxChars, 200)
  assert.ok(SUMMARY_DEFAULTS.minKeys >= 1 && SUMMARY_DEFAULTS.maxKeys >= SUMMARY_DEFAULTS.minKeys)
  assert.equal(SUMMARY_DEFAULTS.maxKeys, 8)
  assert.equal(ROUTE_DEFAULTS.limit, 3)
  assert.ok(ROUTE_DEFAULTS.minScore > 0 && ROUTE_DEFAULTS.minScore < 1)
  assert.equal(RECALL_DEFAULTS.maxItemChars > 0, true)
  for (const constant of [SUMMARY_DEFAULTS, ROUTE_DEFAULTS, RECALL_DEFAULTS]) {
    assert.equal(Object.isFrozen(constant), true)
  }
  assert.ok(SUMMARY_STOP_TOKENS instanceof Set && SUMMARY_STOP_TOKENS.size > 0)
  assert.equal(SUMMARY_STOP_TOKENS.has('什么'), true)
  assert.equal(SUMMARY_STOP_TOKENS.has('api'), false)
})

await group('groupBySession：分组、过滤非对话条目、去重并保持时间/seq 顺序', () => {
  assert.equal(isDialogueEntry(null), false)
  assert.equal(isDialogueEntry(turn('s-x', 1, 0, 'user', 'hi')), true)
  // 缺少 kind 的 ArchiveIndex 条目按普通对话处理
  assert.equal(isDialogueEntry(npmEntries[0]), true)
  // 缺少标记但以注入上下文开头的正文也要排除
  assert.equal(isDialogueEntry({ session_id: 's-x', seq: 1, speaker: 'user', text: '【陪伴记忆快照】x' }), false)
  assert.equal(isDialogueEntry({ kind: 'memory', session_id: 's-x', seq: 1, speaker: 'user', text: '记忆卡' }), false)
  assert.equal(isDialogueEntry({ session_id: 's-x', seq: 1, speaker: 'user', text: '   ' }), false)

  const groups = groupBySession(allEntries)
  assert.ok(groups instanceof Map)
  assert.deepEqual([...groups.keys()].sort(), ['s-ark', 's-npm', 's-weather'])
  assert.equal(groups.get('s-ark').length, 4)
  assert.deepEqual(groups.get('s-ark').map((entry) => entry.seq), [1, 2, 3, 4])
  // 输入被打乱过，组内仍按时间升序
  assert.deepEqual(groups.get('s-npm').map((entry) => entry.seq), [1, 2, 3])
  assert.deepEqual(groups.get('s-weather').map((entry) => entry.seq), [1, 2])
  // 注入上下文、记忆卡、系统消息、空正文、空 session 都不进入分组
  const flattened = [...groups.values()].flat()
  assert.equal(flattened.some((entry) => /Current runtime context|陪伴记忆快照|喜欢米饭|系统提示|没有会话标识/.test(entry.text)), false)
  // 没有 kind 的条目进入分组
  assert.equal(groups.get('s-npm').every((entry) => entry.kind === undefined), true)
  // 输入非数组不抛错
  assert.equal(groupBySession(null).size, 0)
})

await group('buildSessionSummary：摘要、关键词、时间、来源与注入内容排除', () => {
  const summary = buildSessionSummary('s-ark', arkEntries)
  assert.equal(summary.session_id, 's-ark')
  assert.equal(summary.turn_count, 4)
  assert.deepEqual(summary.source_ids, ['s-ark#1', 's-ark#2', 's-ark#3', 's-ark#4'])
  assert.equal(summary.first_at, AT(0))
  assert.equal(summary.last_at, AT(6))
  assert.ok(summary.summary.length > 0 && summary.summary.length <= SUMMARY_DEFAULTS.summaryMaxChars)
  assert.ok(summary.summary.includes('星图观测'))
  assert.ok(summary.summary.includes('排程'))
  assert.ok(summary.summary.includes('助手：'))
  assert.ok(summary.keys.length >= 3 && summary.keys.length <= SUMMARY_DEFAULTS.maxKeys)
  assert.ok(summary.keys.some((key) => key.includes('排程')), `keys=${summary.keys}`)
  assert.ok(summary.keys.some((key) => key.includes('坐标')), `keys=${summary.keys}`)
  for (const key of summary.keys) {
    assert.equal(typeof key, 'string')
    assert.equal(key, key.toLowerCase())
    assert.ok(key.length >= 2 && key.length <= SUMMARY_DEFAULTS.maxKeyChars)
    assert.equal(SUMMARY_STOP_TOKENS.has(key), false)
  }
  const visible = [summary.summary, ...summary.keys].join(' ')
  for (const forbidden of ['Current runtime context', '陪伴记忆快照', '喜欢米饭', '系统提示']) {
    assert.equal(visible.includes(forbidden), false)
  }

  // 缺少 kind 的条目同样能被摘要
  const npmSummary = buildSessionSummary('s-npm', npmEntries)
  assert.equal(npmSummary.turn_count, 3)
  assert.deepEqual(npmSummary.source_ids, ['s-npm#1', 's-npm#2', 's-npm#3'])
  assert.ok(npmSummary.keys.some((key) => key.includes('npm')), `keys=${npmSummary.keys}`)
  assert.ok(npmSummary.keys.length >= 3 && npmSummary.keys.length <= SUMMARY_DEFAULTS.maxKeys)
  // 传入不属于该会话的条目会被忽略
  assert.equal(buildSessionSummary('s-npm', [...npmEntries, ...weatherEntries]).turn_count, 3)
})

await group('buildSessionSummary：确定性、选项裁剪与长文本上限', () => {
  const first = buildSessionSummary('s-ark', arkEntries)
  const again = buildSessionSummary('s-ark', arkEntries)
  const reversed = buildSessionSummary('s-ark', [...arkEntries].reverse())
  assert.deepEqual(first, again)
  assert.deepEqual(first, reversed)

  const capped = buildSessionSummary('s-ark', arkEntries, { maxKeys: 3 })
  assert.ok(capped.keys.length >= 1 && capped.keys.length <= 3)
  const twoKeys = buildSessionSummary('s-ark', arkEntries, { minKeys: 2, maxKeys: 2 })
  assert.equal(twoKeys.keys.length, 2)
  const shortKeys = buildSessionSummary('s-ark', arkEntries, { maxKeyChars: 3 })
  assert.ok(shortKeys.keys.length >= 1)
  assert.ok(shortKeys.keys.every((key) => key.length <= 3), `keys=${shortKeys.keys}`)

  const noAssistant = buildSessionSummary('s-ark', arkEntries, { includeAssistant: false, maxSummaryClauses: 1 })
  assert.equal(noAssistant.summary, '我想把星图观测的排程整理一下，顺便看看望远镜页面')

  const longEntries = [
    turn('s-long', 1, 0, 'user', '长'.repeat(120)),
    turn('s-long', 2, 1, 'user', '另'.repeat(120)),
    turn('s-long', 3, 2, 'assistant', '答'.repeat(120)),
  ]
  const limited = buildSessionSummary('s-long', longEntries, { summaryMaxChars: 50 })
  assert.ok(limited.summary.length > 0 && limited.summary.length <= 50)
  assert.ok(limited.summary.endsWith('…'))
  const defaultLimited = buildSessionSummary('s-long', longEntries)
  assert.ok(defaultLimited.summary.length <= SUMMARY_DEFAULTS.summaryMaxChars)
  const tiny = buildSessionSummary('s-long', longEntries, { summaryMaxChars: 3 })
  assert.ok(tiny.summary.length <= 16)
})

await group('buildSessionSummary：无条目、只有注入/非对话条目时的空摘要', () => {
  const empty = buildSessionSummary('s-empty', [])
  assert.deepEqual(empty, {
    session_id: 's-empty',
    summary: '',
    keys: [],
    first_at: null,
    last_at: null,
    turn_count: 0,
    source_ids: [],
  })
  const onlyNoise = [
    turn('s-noise', 1, 0, 'user', 'Current runtime context. Time sampled while preparing turn 1.'),
    { kind: 'turn', session_id: 's-noise', seq: 2, at: AT(1), speaker: 'user', text: '【陪伴记忆快照】估算预算', system_context: true },
    { kind: 'memory', session_id: 's-noise', seq: 3, at: AT(2), speaker: 'user', text: '偏好：喜欢米饭' },
  ]
  assert.deepEqual(buildSessionSummary('s-noise', onlyNoise), {
    session_id: 's-noise',
    summary: '',
    keys: [],
    first_at: null,
    last_at: null,
    turn_count: 0,
    source_ids: [],
  })
  assert.deepEqual(buildSessionSummaries([]), [])
  assert.deepEqual(buildSessionSummaries(onlyNoise), [])
  assert.deepEqual(buildSessionSummaries(null), [])
  assert.equal(buildSessionSummary('s-x', undefined).turn_count, 0)
})

await group('buildSessionSummaries：按 last_at 降序、maxSessions、不修改输入', () => {
  const snapshot = JSON.stringify(allEntries)
  const list = buildSessionSummaries(allEntries)
  assert.equal(JSON.stringify(allEntries), snapshot)
  assert.deepEqual(list.map((item) => item.session_id), ['s-weather', 's-npm', 's-ark'])
  for (const item of list) {
    for (const field of ['session_id', 'summary', 'keys', 'first_at', 'last_at', 'turn_count', 'source_ids']) {
      assert.ok(field in item, `missing ${field}`)
    }
    assert.ok(Array.isArray(item.keys))
    assert.ok(Array.isArray(item.source_ids))
    assert.ok(item.summary.length <= SUMMARY_DEFAULTS.summaryMaxChars)
  }
  const topTwo = buildSessionSummaries(allEntries, { maxSessions: 2 })
  assert.deepEqual(topTwo.map((item) => item.session_id), ['s-weather', 's-npm'])
  // 没有 kind 字段的 ArchiveIndex 条目能独立成摘要
  const npmOnly = buildSessionSummaries(npmEntries)
  assert.equal(npmOnly.length, 1)
  assert.equal(npmOnly[0].session_id, 's-npm')
  // 只有标点的会话不输出摘要
  assert.deepEqual(buildSessionSummaries([turn('s-punct', 1, 0, 'user', '。。。！！！')]), [])
})

await group('scoreSessionSummary：中文按词、拉丁按整词、弱命中不 strong', () => {
  // 中文关键词整词命中：高精度证据
  const chinese = scoreSessionSummary(siliconSummary, '星云平台')
  assert.ok(chinese.score >= 0.6 && chinese.score <= 1)
  assert.equal(chinese.phraseHit, true)
  assert.equal(chinese.strong, true)
  assert.deepEqual([...chinese.matchedKeys].sort(), ['平台', '星云'])
  assert.ok(chinese.keyCoverage > 0.5)
  assert.ok(chinese.cueTokens.includes('星云') && chinese.cueTokens.includes('平台'))

  // 自然中文长句里的关键词仍能被识别
  const natural = scoreSessionSummary(siliconSummary, '你还记得上次那个星云平台的 api 配置吗')
  assert.equal(natural.strong, true)
  assert.equal(natural.phraseHit, true)
  assert.ok(natural.score >= 0.6)
  assert.ok(natural.matchedKeys.includes('api'))
  assert.ok(natural.matchedKeys.includes('配置'))
  // 停用词不进入 cueTokens
  for (const stop of ['你', '还', '记得', '上次', '那个', '吗']) {
    assert.equal(natural.cueTokens.includes(stop), false, `stop token leaked: ${stop}`)
  }

  // 只命中摘要正文、没命中关键词：弱匹配，只能当候选
  const weak = scoreSessionSummary(siliconSummary, '处理流程')
  assert.equal(weak.matchedKeys.length, 0)
  assert.equal(weak.phraseHit, false)
  assert.equal(weak.strong, false)
  assert.ok(weak.score > 0 && weak.score < 0.5, `weak score=${weak.score}`)

  // 无关线索与纯停用词线索
  assert.equal(scoreSessionSummary(siliconSummary, '量子物理和天文观测').score, 0)
  assert.deepEqual(scoreSessionSummary(siliconSummary, '量子物理和天文观测').matchedKeys, [])
  assert.equal(scoreSessionSummary(siliconSummary, '').score, 0)
  assert.equal(scoreSessionSummary(siliconSummary, '那个什么').score, 0)
  assert.equal(scoreSessionSummary(null, '星云平台').score, 0)

  // 拉丁按整词：api 命中，但不会因为 rapid 里含 api 就命中
  const latin = scoreSessionSummary(siliconSummary, '看看 API 配置')
  assert.ok(latin.matchedKeys.includes('api'))
  assert.equal(latin.strong, true)
  const latinSubstring = scoreSessionSummary(siliconSummary, 'rapid 的数据')
  assert.equal(latinSubstring.matchedKeys.includes('api'), false)
  assert.equal(latinSubstring.score, 0)

  // 纯函数：不修改传入的摘要对象
  const before = JSON.stringify(siliconSummary)
  scoreSessionSummary(siliconSummary, '星云平台 api')
  assert.equal(JSON.stringify(siliconSummary), before)
})

await group('routeSessions：强匹配放行、弱匹配只进 candidates、空线索门控', () => {
  const summaries = [siliconSummary, weatherSummary]
  const before = JSON.stringify(summaries)

  const hit = routeSessions(summaries, '星云平台')
  assert.equal(hit.accepted, true)
  assert.equal(hit.acceptedBy, 'session_summary')
  assert.equal(hit.reason, null)
  assert.equal(hit.matched.length, 1)
  assert.equal(hit.matched[0].session_id, 's-silicon')
  assert.ok(hit.matched[0].score >= 0.6)
  assert.ok(hit.matched[0].matchedKeys.includes('星云'))
  assert.deepEqual(hit.matched[0].source_ids, siliconSummary.source_ids)
  assert.equal(hit.candidates[0].session_id, 's-silicon')
  assert.equal('source_ids' in hit.candidates[0], false)
  assert.equal(hit.candidates[0].strong, true)
  assert.ok(hit.cueTokens.includes('星云'))

  const weak = routeSessions(summaries, '处理流程')
  assert.equal(weak.accepted, false)
  assert.equal(weak.acceptedBy, null)
  assert.equal(weak.reason, 'weak_only')
  assert.deepEqual(weak.matched, [])
  assert.equal(weak.candidates.length, 1)
  assert.equal(weak.candidates[0].session_id, 's-silicon')
  assert.equal(weak.candidates[0].strong, false)
  assert.ok(weak.candidates[0].score > 0 && weak.candidates[0].score < ROUTE_DEFAULTS.minScore)

  const none = routeSessions(summaries, '量子物理和天文观测')
  assert.equal(none.accepted, false)
  assert.equal(none.reason, 'no_match')
  assert.deepEqual(none.matched, [])
  assert.deepEqual(none.candidates, [])
  assert.equal(none.bestScore, 0)

  const stopOnly = routeSessions(summaries, '那个什么')
  assert.equal(stopOnly.accepted, false)
  assert.equal(stopOnly.reason, 'no_cue_tokens')
  assert.deepEqual(stopOnly.cueTokens, [])
  assert.deepEqual(stopOnly.candidates, [])

  assert.equal(routeSessions(summaries, '').reason, 'empty_cue')
  assert.equal(routeSessions(summaries, '   ').reason, 'empty_cue')
  assert.equal(routeSessions([], '星云平台').reason, 'no_summaries')
  assert.equal(routeSessions(null, '星云平台').accepted, false)

  // 纯函数：不修改摘要数组
  assert.equal(JSON.stringify(summaries), before)
})

await group('routeSessions：limit、排序并列打破、maxCandidates 与 minScore 阈值', () => {
  const tied = [
    { session_id: 's-b', summary: '插件配置讨论', keys: ['插件', '配置'], last_at: AT(5) },
    { session_id: 's-a', summary: '插件安装记录', keys: ['插件', '安装'], last_at: AT(5) },
    { session_id: 's-c', summary: '插件报错排查', keys: ['插件', '报错'], last_at: AT(9) },
    { session_id: 's-d', summary: '插件权限问题', keys: ['插件', '权限'], last_at: AT(1) },
  ]
  const routed = routeSessions(tied, '插件', { limit: 2 })
  assert.equal(routed.accepted, true)
  assert.deepEqual(routed.matched.map((row) => row.session_id), ['s-c', 's-a'])
  assert.equal(routed.candidates.length, 4)
  assert.ok(routed.matched.every((row) => row.score === 1))
  assert.equal(routed.bestScore, 1)

  const onlyOne = routeSessions(tied, '插件', { limit: 1 })
  assert.equal(onlyOne.accepted, true)
  assert.deepEqual(onlyOne.matched.map((row) => row.session_id), ['s-c'])
  assert.equal(onlyOne.candidates.length, 4)

  const zeroLimit = routeSessions(tied, '插件', { limit: 0 })
  assert.equal(zeroLimit.accepted, true)
  assert.deepEqual(zeroLimit.matched, [])
  assert.equal(zeroLimit.candidates.length, 4)

  const twoCandidates = routeSessions(tied, '插件', { maxCandidates: 2 })
  assert.equal(twoCandidates.candidates.length, 2)
  assert.equal(twoCandidates.matched.length, 3)

  // 分数够高但低于自定义 minScore 时只进 candidates
  const strict = routeSessions([siliconSummary], '今天的星云数据', { minScore: 0.9 })
  assert.equal(strict.accepted, false)
  assert.equal(strict.reason, 'weak_only')
  assert.deepEqual(strict.matched, [])
  assert.equal(strict.candidates.length, 1)
  assert.ok(strict.candidates[0].score >= 0.6)
  // 默认阈值下，同一线索因关键词原文出现而放行（中文同词歧义，见文件头集成建议）
  const loose = routeSessions([siliconSummary], '今天的星云数据')
  assert.equal(loose.accepted, true)
})

await group('recallViaSessions：只返回命中会话的原文，并排除注入与非对话条目', () => {
  const before = JSON.stringify(allEntries)
  const rec = recallViaSessions(allEntries, 'npm 安装失败 EPERM', { limit: 2 })
  assert.equal(rec.accepted, true)
  assert.equal(rec.reason, null)
  assert.equal(rec.cue, 'npm 安装失败 EPERM')
  assert.equal(rec.matched[0].session_id, 's-npm')
  assert.ok(rec.items.length >= 1 && rec.items.length <= RECALL_DEFAULTS.maxItemsPerSession)
  assert.ok(rec.items.every((item) => item.session_id === 's-npm'))
  for (const item of rec.items) {
    assert.equal(typeof item.id, 'string')
    assert.ok(item.id.startsWith('s-npm#'))
    assert.equal(typeof item.seq, 'number')
    assert.equal(typeof item.speaker, 'string')
    assert.ok(typeof item.score === 'number' && item.score >= 0 && item.score <= 1)
    assert.ok(typeof item.session_score === 'number' && item.session_score >= 0 && item.session_score <= 1)
    assert.equal(typeof item.text, 'string')
    assert.equal(typeof item.text_truncated, 'boolean')
  }
  assert.ok(rec.items.some((item) => item.text.includes('npm')))

  // 星图观测会话：注入上下文、记忆卡、系统提示、重复条目都不应出现在 items
  const ark = recallViaSessions(allEntries, '星图观测 排程 坐标', { limit: 1 })
  assert.equal(ark.accepted, true)
  assert.equal(ark.matched[0].session_id, 's-ark')
  assert.equal(ark.matched[0].turn_count, 4)
  assert.ok(ark.items.length >= 1)
  assert.ok(ark.items.every((item) => item.session_id === 's-ark'))
  assert.ok(ark.items.every((item) => ['s-ark#1', 's-ark#2', 's-ark#3', 's-ark#4'].includes(item.id)))
  const visible = ark.items.map((item) => item.text).join('\n')
  for (const forbidden of ['Current runtime context', '陪伴记忆快照', '喜欢米饭', '系统提示']) {
    assert.equal(visible.includes(forbidden), false)
  }
  // items 按条目相关性降序
  for (let i = 1; i < ark.items.length; i += 1) {
    assert.ok(ark.items[i - 1].score >= ark.items[i].score)
  }

  // 弱匹配线索：不返回原文
  const weakEntries = [
    turn(
      's-weak',
      1,
      0,
      'user',
      '讨论星云平台的 api 插件配置，顺便记录一下报错处理，还有权限、缓存、目录、版本、安装、重试。',
    ),
  ]
  const weakRoute = routeSessions(buildSessionSummaries(weakEntries), '处理流程')
  assert.equal(weakRoute.accepted, false)
  const weakRec = recallViaSessions(weakEntries, '处理流程')
  assert.equal(weakRec.accepted, false)
  assert.deepEqual(weakRec.items, [])
  assert.deepEqual(weakRec.matched, [])
  assert.equal(weakRec.reason, 'weak_only')

  // 纯函数：不修改原始条目
  assert.equal(JSON.stringify(allEntries), before)
})

await group('recallViaSessions：maxItemsPerSession / maxItems / maxItemChars / summaries 复用', () => {
  // 单会话条目上限
  const perSession = recallViaSessions(allEntries, 'npm 安装', { limit: 1, maxItemsPerSession: 1 })
  assert.equal(perSession.accepted, true)
  assert.equal(perSession.items.length, 1)
  assert.equal(perSession.truncated, true)
  assert.equal(perSession.items[0].session_id, 's-npm')

  // 多会话命中时的全局条目上限
  const multi = recallViaSessions(allEntries, '安装 排程 天气', { limit: 3, maxItemsPerSession: 1, maxItems: 2 })
  assert.equal(multi.accepted, true)
  assert.equal(multi.matched.length, 3)
  assert.equal(multi.items.length, 2)
  assert.equal(multi.truncated, true)
  assert.deepEqual(multi.matched.map((row) => row.session_id), ['s-weather', 's-npm', 's-ark'])

  // 单条字数截断
  const clipped = recallViaSessions(allEntries, 'npm 安装', { limit: 1, maxItemChars: 12 })
  assert.ok(clipped.items.length >= 1)
  for (const item of clipped.items) {
    assert.ok(item.text.length <= 12, `text too long: ${item.text}`)
    assert.equal(item.text_truncated, true)
    assert.ok(item.text.endsWith('…'))
  }
  // maxItemChars=0 返回完整原文
  const full = recallViaSessions(allEntries, 'npm 安装', { limit: 1, maxItemChars: 0 })
  assert.equal(full.items[0].text, npmEntries[0].text)
  assert.equal(full.items[0].text_truncated, false)

  // maxItems=0 不返回条目，不把空结果当成命中
  const noItems = recallViaSessions(allEntries, 'npm 安装', { limit: 1, maxItems: 0 })
  assert.equal(noItems.accepted, false)
  assert.deepEqual(noItems.items, [])
  assert.equal(noItems.reason, 'items_limited')

  // 传入已建好的摘要结果一致
  const summaries = buildSessionSummaries(allEntries)
  const direct = recallViaSessions(allEntries, '星图观测 排程', { limit: 2 })
  const reused = recallViaSessions(allEntries, '星图观测 排程', { limit: 2, summaries })
  assert.deepEqual(reused, direct)

  // entries 不是数组也不抛错
  const emptyRec = recallViaSessions(null, 'npm 安装')
  assert.equal(emptyRec.accepted, false)
  assert.deepEqual(emptyRec.items, [])
})

await group('持久化：保存/读取 roundtrip、缺失与损坏文件、旧格式与非法条目', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-summaries-'))
  try {
    const file = path.join(root, 'nested', 'summaries.json')
    const summaries = buildSessionSummaries(allEntries)

    const written = await saveSessionSummaries(file, summaries)
    assert.equal(written, summaries.length)
    assert.deepEqual(await loadSessionSummaries(file), summaries)

    // 原子写：只留下目标文件，没有 .tmp 残留
    assert.deepEqual(await fs.readdir(path.dirname(file)), ['summaries.json'])
    const doc = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.equal(doc.version, 1)
    assert.equal(typeof doc.updated_at, 'string')
    assert.equal(doc.summaries.length, summaries.length)

    // 缺失文件 → []
    assert.deepEqual(await loadSessionSummaries(path.join(root, 'missing.json')), [])
    // 损坏 JSON → []
    const corrupt = path.join(root, 'corrupt.json')
    await fs.writeFile(corrupt, '{ not json', 'utf8')
    assert.deepEqual(await loadSessionSummaries(corrupt), [])
    // 直接存数组的旧格式也能读
    const legacy = path.join(root, 'legacy.json')
    await fs.writeFile(legacy, JSON.stringify(summaries), 'utf8')
    assert.deepEqual(await loadSessionSummaries(legacy), summaries)
    // 非数组文档 → []
    const wrong = path.join(root, 'wrong.json')
    await fs.writeFile(wrong, JSON.stringify({ summaries: 'nope' }), 'utf8')
    assert.deepEqual(await loadSessionSummaries(wrong), [])
    // 非法条目被过滤，合法条目原样保留
    const mixed = path.join(root, 'mixed.json')
    await fs.writeFile(
      mixed,
      JSON.stringify({ summaries: [{ session_id: '' }, { session_id: 'ok', summary: 'x', extra: 1 }, null, 'nope', { session_id: 3 }] }),
      'utf8',
    )
    assert.deepEqual(await loadSessionSummaries(mixed), [{ session_id: 'ok', summary: 'x', extra: 1 }])

    // 参数校验
    await assert.rejects(() => saveSessionSummaries('', []), TypeError)
    await assert.rejects(() => saveSessionSummaries(file, { summaries: [] }), TypeError)
    await assert.rejects(() => loadSessionSummaries(''), TypeError)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

await group('持久化：并发保存串行落盘、空数组 roundtrip', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-summaries-'))
  try {
    const file = path.join(root, 'summaries.json')
    const a = [{ session_id: 'a', summary: 'A', keys: ['a1'], first_at: null, last_at: null, turn_count: 1, source_ids: [] }]
    const b = [{ session_id: 'b', summary: 'B', keys: ['b1'], first_at: null, last_at: null, turn_count: 1, source_ids: [] }]
    await Promise.all([saveSessionSummaries(file, a), saveSessionSummaries(file, b)])
    // 同一路径的写入按调用顺序串行，最后落盘的是 b
    assert.deepEqual(await loadSessionSummaries(file), b)
    assert.deepEqual(await fs.readdir(root), ['summaries.json'])

    await saveSessionSummaries(file, [])
    assert.deepEqual(await loadSessionSummaries(file), [])
    const doc = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.deepEqual(doc.summaries, [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

await group('数字/代码噪声过滤：纯数字、布尔/代码词、下划线标识符不进 keys 也不稀释线索', () => {
  const noise = buildSessionSummaries([
    turn('s-noise', 1, 0, 'user', '10 20 30 1.4815 2026-01-10 true false null undefined end_if my_var __ ___ 超市 小票 记账'),
  ])
  assert.equal(noise.length, 1)
  assert.deepEqual(noise[0].keys, ['超市', '小票', '记账'])
  for (const key of noise[0].keys) {
    assert.equal(/^\d/.test(key), false, `numeric key: ${key}`)
    assert.equal(key.includes('_'), false, `code key: ${key}`)
    assert.equal(['true', 'false', 'null', 'undefined', 'end_if'].includes(key), false)
  }

  // 纯噪声线索没有内容 token，直接 no_cue_tokens，不退回候选
  const stopRoute = routeSessions(noise, '10 20 true end_if my_var __')
  assert.equal(stopRoute.accepted, false)
  assert.equal(stopRoute.reason, 'no_cue_tokens')
  assert.deepEqual(stopRoute.cueTokens, [])
  assert.deepEqual(stopRoute.candidates, [])

  // 噪声混在真实线索里不降低命中
  const mixedRoute = routeSessions(noise, '10 20 true 超市 小票 记账')
  assert.equal(mixedRoute.accepted, true)
  assert.equal(mixedRoute.matched[0].session_id, 's-noise')
  assert.ok(mixedRoute.matched[0].matchedKeys.includes('超市'))
  assert.ok(mixedRoute.matched[0].matchedKeys.includes('小票'))
  assert.ok(mixedRoute.matched[0].matchedKeys.includes('记账'))
})

await group('长会话切窗：buildWindowSummaries 划分、窗口内 keys 与噪声过滤', () => {
  assert.equal(SUMMARY_DEFAULTS.maxEntriesPerWindow, 0)
  const windows = buildWindowSummaries(longEntries, { maxEntriesPerWindow: 20 })
  assert.equal(windows.length, 8)
  assert.ok(windows.every((item) => item.session_id === 's-main'))
  assert.ok(windows.every((item) => item.window_count === 8))
  // 输出按 last_at 降序 → window_index 7..0
  assert.deepEqual(windows.map((item) => item.window_index), [7, 6, 5, 4, 3, 2, 1, 0])
  for (const item of windows) {
    assert.deepEqual(item.entry_ids, item.source_ids)
    assert.equal(item.entry_ids.length, 20)
    assert.equal(item.turn_count, 20)
    assert.ok(item.entry_ids.every((id) => /^s-main#\d+$/.test(id)), `bad ids: ${item.entry_ids[0]}`)
    for (const key of item.keys) {
      assert.equal(/^\d/.test(key), false, `numeric key: ${key}`)
      assert.equal(key.includes('_'), false, `code key: ${key}`)
      assert.equal(['true', 'false', 'null', 'undefined', 'end_if'].includes(key), false)
    }
  }
  const byIndex = new Map(windows.map((item) => [item.window_index, item]))
  const invoice = byIndex.get(6)
  const ark = byIndex.get(7)
  assert.equal(invoice.entry_ids[0], 's-main#121')
  assert.equal(invoice.entry_ids[19], 's-main#140')
  assert.equal(invoice.first_at, AT(120))
  assert.equal(invoice.last_at, AT(139))
  assert.equal(ark.entry_ids[0], 's-main#141')
  assert.equal(ark.entry_ids[19], 's-main#160')
  // 具体话题进入各自窗口的 keys
  for (const key of ['超市', '小票', '记账']) assert.ok(invoice.keys.includes(key), `invoice keys=${invoice.keys}`)
  for (const key of ['星图', '观测', '望远镜', '排程', '目标']) assert.ok(ark.keys.includes(key), `ark keys=${ark.keys}`)
  // 话题窗口不被日常高频词霸占
  for (const noiseKey of ['dsh', 'npm', '插件', '助手', '用户']) {
    assert.equal(invoice.keys.includes(noiseKey), false, `invoice window polluted by ${noiseKey}`)
    assert.equal(ark.keys.includes(noiseKey), false, `ark window polluted by ${noiseKey}`)
  }
  // 全部窗口按 seq 拼起来正好覆盖原始 160 条
  const allIds = windows
    .flatMap((item) => item.entry_ids)
    .map((id) => Number(id.split('#')[1]))
    .sort((a, b) => a - b)
  assert.deepEqual(allIds, Array.from({ length: 160 }, (_, i) => i + 1))

  // buildSessionSummaries 传入同一个 maxEntriesPerWindow 等价于 buildWindowSummaries
  assert.deepEqual(buildSessionSummaries(longEntries, { maxEntriesPerWindow: 20 }), windows)
  // buildWindowSummaries 默认 maxEntriesPerWindow=0：每会话一个窗口，仍带窗口字段
  const single = buildWindowSummaries(longEntries)
  assert.equal(single.length, 1)
  assert.equal(single[0].session_id, 's-main')
  assert.equal(single[0].window_index, 0)
  assert.equal(single[0].window_count, 1)
  assert.equal(single[0].entry_ids.length, 160)
  assert.deepEqual(single[0].entry_ids, single[0].source_ids)
})

await group('长会话不切窗（默认）行为不变，切窗后才解决话题被淹没', () => {
  const plain = buildSessionSummaries(longEntries)
  assert.equal(plain.length, 1)
  assert.equal(plain[0].session_id, 's-main')
  assert.equal('window_index' in plain[0], false)
  assert.equal('window_count' in plain[0], false)
  assert.equal('entry_ids' in plain[0], false)
  assert.deepEqual(Object.keys(plain[0]), ['session_id', 'summary', 'keys', 'first_at', 'last_at', 'turn_count', 'source_ids'])
  assert.deepEqual(buildSessionSummaries(longEntries, { maxEntriesPerWindow: 0 }), plain)
  // 与旧行为一致：整段摘要被日常词占据，全局 keys 没有具体话题
  assert.ok(plain[0].keys.includes('dsh') && plain[0].keys.includes('npm') && plain[0].keys.includes('插件'))
  assert.equal(plain[0].keys.includes('超市'), false)
  assert.equal(plain[0].keys.includes('小票'), false)
  // 不切窗时具体话题被淹没
  const plainRoute = routeSessions(plain, '超市 小票 记账')
  assert.equal(plainRoute.accepted, false)
  assert.deepEqual(plainRoute.candidates, [])
  const plainRecall = recallViaSessions(longEntries, '超市 小票 记账')
  assert.equal(plainRecall.accepted, false)
  assert.deepEqual(plainRecall.items, [])
  // 传入 summaries=plain 时仍是旧行为
  assert.equal(recallViaSessions(longEntries, '超市 小票 记账', { summaries: plain }).accepted, false)
  // 切窗后话题窗口命中
  const windows = buildWindowSummaries(longEntries, { maxEntriesPerWindow: 20 })
  const windowRoute = routeSessions(windows, '超市 小票 记账')
  assert.equal(windowRoute.accepted, true)
  assert.equal(windowRoute.matched[0].window_index, 6)
  assert.ok(windowRoute.matched[0].entry_ids.includes('s-main#121'))
})

await group('切窗后 routeSessions 对同会话多窗口去重，limit 按会话计数', () => {
  const mixedEntries = [...longEntries, ...otherTopicEntries]
  const windows = buildWindowSummaries(mixedEntries, { maxEntriesPerWindow: 20 })
  const mainWindows = windows.filter((item) => item.session_id === 's-main')
  const otherWindows = windows.filter((item) => item.session_id === 's-other')
  assert.equal(mainWindows.length, 8)
  assert.equal(otherWindows.length, 1)

  const routed = routeSessions(windows, '超市 小票 记账', { limit: 3 })
  assert.equal(routed.accepted, true)
  assert.equal(routed.matched.length, 2)
  assert.deepEqual(routed.matched.map((row) => row.session_id), ['s-main', 's-other'])
  assert.equal(new Set(routed.matched.map((row) => row.session_id)).size, routed.matched.length)
  const mainHit = routed.matched[0]
  assert.equal(mainHit.window_index, 6)
  assert.equal(mainHit.window_count, 8)
  assert.deepEqual(mainHit.entry_ids, mainHit.source_ids)
  assert.equal(mainHit.entry_ids[0], 's-main#121')
  assert.equal(mainHit.entry_ids.length, 20)
  const otherHit = routed.matched[1]
  assert.equal(otherHit.window_index, 0)
  assert.equal(otherHit.window_count, 1)
  assert.equal(otherHit.source_ids.length, 4)
  // candidates 同样按 session 去重（不重复列出同会话的其他窗口）
  assert.equal(routed.candidates.length, 2)
  assert.deepEqual(routed.candidates.map((row) => row.session_id), ['s-main', 's-other'])
  assert.equal(routed.candidates[0].window_index, 6)
  assert.equal('source_ids' in routed.candidates[0], false)
  assert.equal('entry_ids' in routed.candidates[0], false)

  // limit 按会话计数
  const one = routeSessions(windows, '超市 小票 记账', { limit: 1 })
  assert.equal(one.accepted, true)
  assert.deepEqual(one.matched.map((row) => row.session_id), ['s-main'])
  assert.equal(one.candidates.length, 2)
  const zero = routeSessions(windows, '超市 小票 记账', { limit: 0 })
  assert.equal(zero.accepted, true)
  assert.deepEqual(zero.matched, [])
  assert.equal(zero.candidates.length, 2)

  // 只匹配一个会话的多个窗口时也只出一条
  const ark = routeSessions(mainWindows, '星图观测 望远镜 排程 目标', { limit: 5 })
  assert.equal(ark.accepted, true)
  assert.equal(ark.matched.length, 1)
  assert.equal(ark.matched[0].window_index, 7)
  assert.equal(ark.matched[0].entry_ids[0], 's-main#141')
  assert.equal(ark.candidates.length, 1)

  // maxCandidates 在去重后截断
  assert.equal(routeSessions(windows, '超市 小票 记账', { maxCandidates: 1 }).candidates.length, 1)
  // 非窗口摘要路由时输出不带窗口字段（旧形状不变）
  const plain = buildSessionSummaries(mixedEntries)
  const plainRoute = routeSessions(plain, '超市 小票 记账')
  assert.ok(plainRoute.candidates.length >= 1)
  for (const row of [...plain, ...plainRoute.candidates]) {
    assert.equal('window_index' in row, false)
    assert.equal('window_count' in row, false)
    assert.equal('entry_ids' in row, false)
  }
})

await group('切窗后 recallViaSessions 只从命中窗口取原文，id 保持 session_id#seq 并与 ArchiveIndex.byId 对齐', () => {
  const archiveIndex = new Map(longEntries.map((entry) => [`${entry.session_id}#${entry.seq}`, entry]))
  assert.equal(archiveIndex.size, 160)

  const rec = recallViaSessions(longEntries, '超市 小票 记账', { maxEntriesPerWindow: 20, limit: 2, maxItemsPerSession: 6 })
  assert.equal(rec.accepted, true)
  assert.equal(rec.matched.length, 1)
  const row = rec.matched[0]
  assert.equal(row.session_id, 's-main')
  assert.equal(row.window_index, 6)
  assert.equal(row.entry_ids[0], 's-main#121')
  assert.equal(row.entry_ids[19], 's-main#140')
  assert.ok(rec.items.length >= 1 && rec.items.length <= 6)
  for (const item of rec.items) {
    assert.equal(item.session_id, 's-main')
    assert.equal(item.id, `s-main#${item.seq}`)
    assert.ok(row.entry_ids.includes(item.id), `item outside window: ${item.id}`)
    assert.ok(item.seq >= 121 && item.seq <= 140, `item seq outside invoice window: ${item.seq}`)
    const original = archiveIndex.get(item.id)
    assert.ok(original, `id not in ArchiveIndex.byId-like map: ${item.id}`)
    assert.equal(original.text, item.text)
    assert.equal(original.at, item.at)
  }
  assert.ok(rec.items.some((item) => item.text.includes('超市') || item.text.includes('小票')))

  // 另一个话题窗口同理：只返回星图观测窗口（#141..#160）的原文
  const arkRec = recallViaSessions(longEntries, '星图观测 望远镜 排程 目标', { maxEntriesPerWindow: 20, limit: 2 })
  assert.equal(arkRec.accepted, true)
  assert.equal(arkRec.matched[0].window_index, 7)
  assert.ok(arkRec.items.length >= 1)
  assert.ok(arkRec.items.every((item) => item.seq >= 141 && item.seq <= 160))
  assert.ok(arkRec.items.every((item) => arkRec.matched[0].entry_ids.includes(item.id)))

  // 预建窗口摘要传入 summaries 选项，结果与内部切窗一致
  const windows = buildWindowSummaries(longEntries, { maxEntriesPerWindow: 20 })
  const viaSummaries = recallViaSessions(longEntries, '超市 小票 记账', { summaries: windows, limit: 2, maxItemsPerSession: 6 })
  assert.deepEqual(viaSummaries, rec)

  // 多会话命中：每个会话只返回各自命中窗口里的条目
  const mixedEntries = [...longEntries, ...otherTopicEntries]
  const both = recallViaSessions(mixedEntries, '超市 小票 记账', { maxEntriesPerWindow: 20, limit: 3 })
  assert.equal(both.accepted, true)
  assert.deepEqual(both.matched.map((item) => item.session_id), ['s-main', 's-other'])
  assert.ok(both.items.length >= 2)
  for (const item of both.items) {
    const matchedRow = both.matched.find((candidate) => candidate.session_id === item.session_id)
    assert.ok(matchedRow, `unexpected session in items: ${item.session_id}`)
    assert.ok(matchedRow.entry_ids.includes(item.id), `item outside its window: ${item.id}`)
  }
  assert.ok(both.items.some((item) => item.session_id === 's-main'))
  assert.ok(both.items.some((item) => item.session_id === 's-other'))
  assert.ok(
    both.items
      .filter((item) => item.session_id === 's-main')
      .every((item) => item.seq >= 121 && item.seq <= 140),
  )
  assert.ok(
    both.items
      .filter((item) => item.session_id === 's-other')
      .every((item) => item.id.startsWith('s-other#')),
  )

  // limit=1 只返回最高分会话窗口的条目
  const oneSession = recallViaSessions(mixedEntries, '超市 小票 记账', { maxEntriesPerWindow: 20, limit: 1 })
  assert.ok(oneSession.items.length >= 1)
  assert.ok(oneSession.items.every((item) => item.session_id === 's-main' && item.seq >= 121 && item.seq <= 140))
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

if (failures.length > 0) {
  console.error(`\n${failures.length} group(s) failed: ${failures.map((item) => item.name).join('; ')}`)
  process.exitCode = 1
} else {
  console.log(`\n全部通过：${groupIndex} 组断言`)
}
