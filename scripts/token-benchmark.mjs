/**
 * Token 开销基准（合成数据，可复现）。
 *
 * 运行：node scripts/token-benchmark.mjs
 *
 * 只使用系统临时目录 + 合成记忆卡/连续性/归档文本；绝不读取真实数据目录。
 * 目的：量化「每轮常驻注入（策略段 + 记忆快照）」随记忆卡数量增长如何被封顶，
 *       以及一次 memory_recall 命中 3 条时会增加多少快照文本。
 *
 * 口径：全部使用 lib/engine.js 的 estimateTokens（中文 1 字≈1 token，
 *       拉丁/数字/其他约 4 字符≈1 token），是插件自身的保守估算，不是厂商 tokenizer 计费值；
 *       「快照内容」= buildSnapshot 的 pinned + hot（含连续性）估算；
 *       「快照全文」= renderSnapshotText 实际渲染文本的估算（含标题、统计行）；
 *       「每轮常驻」= 策略段 policyText + 无召回时快照全文，未计厂商前缀缓存。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

import { buildSnapshot, estimateTokens, renderRecordLine, resolveConfig } from '../lib/engine.js'
import { policyText, renderSnapshotText } from '../lib/render.js'
import { MemoryStore } from '../lib/store.js'

const NOW = Date.parse('2026-12-27T12:00:00.000Z')
const CONFIG = resolveConfig({})
const POLICY_TOKENS = estimateTokens(policyText())

function syntheticCard(id, index, pinned) {
  const citedAt = new Date(NOW - 20 * 60000).toISOString()
  const summary = pinned
    ? '合成固定事实：用户希望助手称呼其为测试昵称，不再使用旧称呼。'
    : `2026-12-27，用户处理合成任务第 ${index} 项：整理了示例资料，并记录下处理步骤。`
  return {
    id,
    owner_id: 'synthetic-user',
    scope_id: 'companion',
    fact_key: pinned ? `synthetic.fact.${index}` : null,
    topic_id: `synthetic-topic-${index}`,
    summary,
    source_refs: [{ event_id: `synthetic-event-${index}`, excerpt: summary }],
    created_at: new Date(NOW - 24 * 60 * 60000).toISOString(),
    last_user_mention_at: citedAt,
    mention_events: [],
    ongoing_until: null,
    pinned,
    recall_only: false,
    tier: pinned ? 'pinned' : 'hot',
    stage: 'detail',
    status: 'valid',
    supersedes: null,
    keywords: ['合成', '示例'],
    links: [],
    heat: pinned ? 0.42 : 0.55,
    heat_at: citedAt,
    facets: {
      types: ['fact'],
      occurred_time: { start: '2026-12-27', end: '2026-12-27', precision: 'day' },
      places: [],
      people: [],
      objects: [],
      topics: ['合成'],
    },
  }
}

async function buildScenario(pinnedCount, hotCount) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-token-bench-'))
  try {
    const store = new MemoryStore(dir)
    await store.load()
    for (let i = 0; i < pinnedCount; i += 1) await store.put(syntheticCard(`syn-pin-${i + 1}`, i + 1, true))
    for (let i = 0; i < hotCount; i += 1) await store.put(syntheticCard(`syn-hot-${i + 1}`, i + 1, false))
    store.state.entity = {
      base_persona: '合成基础人格：说话简短温和，喜欢用「助手」自称，遇到不确定的事情会先说明。',
      current_state: '合成当前状态：用户最近在整理书房与阳台，把旧书装箱准备捐赠，周末打算做一次大扫除。',
      state_version: 1,
      updated_at: new Date(NOW).toISOString(),
    }
    await store.saveState()
    const snapshot = buildSnapshot(store, CONFIG, NOW)
    const text = renderSnapshotText(snapshot, null, NOW)
    return {
      dir,
      store,
      snapshot,
      renderedTokens: estimateTokens(text),
      contentTokens: snapshot.tokens.pinned + snapshot.tokens.hot,
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

function pct(part, whole) {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '0.0%'
}

const scenarios = [
  { label: '0 张卡（只有连续性）', pinned: 0, hot: 0 },
  { label: '4 张卡（1 固定 + 3 活跃）', pinned: 1, hot: 3 },
  { label: '20 张卡（4 固定 + 16 活跃）', pinned: 4, hot: 16 },
  { label: '100 张卡（4 固定 + 96 活跃）', pinned: 4, hot: 96 },
]

const rows = []
let recallStats = null
try {
  for (const scenario of scenarios) {
    const built = await buildScenario(scenario.pinned, scenario.hot)
    rows.push({
      label: scenario.label,
      totalCards: scenario.pinned + scenario.hot,
      pinned: built.snapshot.pinned.length,
      hot: built.snapshot.hot.length,
      contentTokens: built.contentTokens,
      renderedTokens: built.renderedTokens,
      alwaysOnTokens: POLICY_TOKENS + built.renderedTokens,
    })
    // 保留 20 张卡场景用于召回增量测量
    if (scenario.hot === 16) {
      const validHot = built.store.list().filter((record) => record.status === 'valid' && !record.pinned).slice(0, 3)
      const items = validHot.map((record) => {
        const line = renderRecordLine(record, NOW, 0.9)
        return { record, line, strong: true, cost: estimateTokens(line) + 8, id: record.id }
      })
      const recallTokens = items.reduce((sum, item) => sum + item.cost, 0)
      const recall = { at: NOW, cue: '合成线索：任务资料整理', status: 'matched', tokens: recallTokens, degraded: null, items }
      const withRecall = renderSnapshotText(built.snapshot, recall, NOW)
      recallStats = {
        baseRendered: built.renderedTokens,
        withRecallRendered: estimateTokens(withRecall),
        delta: estimateTokens(withRecall) - built.renderedTokens,
        recallContentTokens: recallTokens,
        items: items.length,
      }
    }
    await rm(built.dir, { recursive: true, force: true })
  }
} catch (error) {
  console.error('token-benchmark 失败：', error)
  process.exitCode = 1
}

// 归档规模参照：合成 1000 轮对话（2000 条消息）的原文估算。
// 仅用来展示「全量塞入提示词」与「预算快照」的量级差异，不代表插件会注入归档原文。
let archiveEntries = 0
let archiveTokens = 0
for (let round = 1; round <= 1000; round += 1) {
  const userText = `第 ${round} 轮：我今天整理了书房第 ${round} 格书架，顺手把旧杂志装箱，准备周末送去回收。`
  const assistantText = `收到，第 ${round} 轮整理已完成；建议先按日期分类，再装箱并标记清单。`
  archiveTokens += estimateTokens(userText) + estimateTokens(assistantText)
  archiveEntries += 2
}

console.log('=== Token 开销基准（合成数据；估算器为插件内置保守估算）===')
console.log(
  `快照预算：固定 ${CONFIG.budgets.pinnedTokens} / 活跃（含连续性）${CONFIG.budgets.hotTokens} / 召回 ${CONFIG.budgets.recalledTokens} tokens；策略段 ${POLICY_TOKENS} tokens；estimated。`,
)
console.log('')
console.log('| 记忆卡总数 | 实际注入（固定+活跃） | 快照内容 tokens（预算口径） | 快照全文 tokens（渲染） | 每轮常驻合计（策略+快照） |')
console.log('| ---: | ---: | ---: | ---: | ---: |')
for (const row of rows) {
  console.log(
    `| ${row.totalCards} | ${row.pinned} + ${row.hot} | ${row.contentTokens} | ${row.renderedTokens} | ${row.alwaysOnTokens} |`,
  )
}
const four = rows.find((row) => row.totalCards === 4)
const full = rows.find((row) => row.totalCards === 100)
if (four && full) {
  console.log('')
  console.log(
    `从 4 张卡增到 100 张卡，每轮常驻注入从 ${four.alwaysOnTokens} 增到 ${full.alwaysOnTokens} tokens（+${full.alwaysOnTokens - four.alwaysOnTokens}）；` +
      '超过固定/活跃条数与预算后不再线性增长。',
  )
}
if (recallStats) {
  console.log('')
  console.log('=== 召回增量（20 张卡场景，3 条命中）===')
  console.log('| 快照（无召回）tokens | 快照（含召回）tokens | 增加 tokens | 召回内容 tokens（条目成本） | 命中的条目数 |')
  console.log('| ---: | ---: | ---: | ---: | ---: |')
  console.log(
    `| ${recallStats.baseRendered} | ${recallStats.withRecallRendered} | +${recallStats.delta} | ${recallStats.recallContentTokens} | ${recallStats.items} |`,
  )
}
console.log('')
console.log('=== 归档规模参照（合成 1000 轮 / 2000 条消息）===')
console.log(`把全部合成归档原文都塞进提示词约需 ${archiveTokens} tokens（${archiveEntries} 条）；插件默认不会注入归档原文，只在需要时用 memory_recall 取回 ≤3 条 / ≤480 tokens。`)
if (four) {
  console.log(
    `对照：4 张卡时每轮常驻合计 ${four.alwaysOnTokens} tokens（策略 ${POLICY_TOKENS} + 快照全文 ${four.renderedTokens}），固定注入约为全量归档的 ${pct(four.alwaysOnTokens, archiveTokens)}。`,
  )
}
console.log('')
console.log(
  '注：以上均为插件估算器的 token 数，非具体厂商 tokenizer 的计费值；未计服务商前缀缓存的折扣。growthRecap 默认关闭，不计入常驻；开启后到期才额外注入 ≤400 字。',
)

// 回归不变量：快照有界、召回有界、常驻注入远小于全量归档。
assert.ok(POLICY_TOKENS > 0)
for (const row of rows) {
  assert.ok(row.pinned <= CONFIG.selection.maxPinnedItems, `${row.label}: pinned 超上限`)
  assert.ok(row.hot <= CONFIG.selection.maxHotItemsPerRequest, `${row.label}: hot 超上限`)
  assert.ok(row.contentTokens <= CONFIG.budgets.memorySnapshotTokens, `${row.label}: 快照内容超总预算`)
}
if (full && four) assert.equal(full.alwaysOnTokens, rows.find((row) => row.totalCards === 20).alwaysOnTokens)
if (recallStats) {
  assert.ok(recallStats.items <= CONFIG.selection.maxRecalledItemsPerRequest)
  assert.ok(recallStats.recallContentTokens <= CONFIG.budgets.recalledTokens)
  assert.ok(recallStats.delta > 0)
}
assert.ok(four && four.alwaysOnTokens * 20 < archiveTokens)
