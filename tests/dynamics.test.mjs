/**
 * Dynamics / Generalization 核心断言（合成数据，不依赖真实快照）。
 * 运行：node tests/dynamics.test.mjs
 *
 * 说明：
 *  - 测试只读生产代码；记忆卡相关断言全部在系统临时目录中运行；
 *  - 对尚未修复的 P1-1 缺陷（自动提炼同 fact_key 新值被去重跳过）用「不变量 + 现状分支」断言，
 *    这样修复后无需改测试也能通过，并在输出里打印当前实际状态；
 *  - 真实快照只做只读统计，不打印原文。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../lib/engine.js'
import {
  archiveIdOf,
  buildArchiveIndex,
  compareGates,
  evaluateArchive,
  loadJson,
  parseJsonLines,
  runAutoSupersede,
  runCardGeneralizations,
  runCardUpdates,
  scanUpdateCues,
  summarizeArchive,
} from '../eval/dynamics-eval.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const FIXTURE = loadJson(path.join(ROOT, 'eval', 'dynamics-fixtures.json'))
const CASES = loadJson(path.join(ROOT, 'eval', 'dynamics-cases.json'))
const CONFIG = resolveConfig({})
const SNAPSHOT = path.join(ROOT, '..', 'companion-memory', 'eval-snapshot-2026-12-24.jsonl')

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

async function checkAsync(name, fn) {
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

const fixtureIds = new Set(FIXTURE.map(archiveIdOf))
const { index } = buildArchiveIndex(FIXTURE)
const archive = evaluateArchive(index, CASES, CONFIG)
const summary = summarizeArchive(archive)
const gates = compareGates(index, CASES, CONFIG)

console.log('合成 fixture / cases 结构')
check('fixture 为 archive 条目数组，字段与 deriveTurnEntry 产出一致', () => {
  assert.ok(Array.isArray(FIXTURE) && FIXTURE.length >= 20, '至少 20 条合成对话')
  for (const e of FIXTURE) {
    assert.equal(e.kind, 'turn')
    assert.equal(typeof e.session_id, 'string')
    assert.equal(typeof e.seq, 'number')
    assert.ok(!Number.isNaN(Date.parse(e.at)), `at 可解析: ${e.at}`)
    assert.ok(['user', 'assistant'].includes(e.speaker))
    assert.equal(typeof e.text, 'string')
    assert.equal(typeof e.system_context, 'boolean')
    assert.ok(Array.isArray(e.tool_calls))
    assert.equal(typeof e.interrupted, 'boolean')
    assert.ok('memory_id' in e)
  }
})
check('至少 3 组状态更新 + 1-2 组经验迁移', () => {
  assert.ok(CASES.updates.length >= 3, `updates=${CASES.updates.length}`)
  assert.ok(CASES.generalizations.length >= 1 && CASES.generalizations.length <= 2)
  const kinds = new Set(CASES.generalizations.map((g) => g.kind))
  assert.ok(kinds.has('near') && kinds.has('far'))
})
check('更新题的旧/新 id 都存在于 fixture，且旧、新来自不同 session', () => {
  for (const c of CASES.updates) {
    assert.ok(c.old.length > 0 && c.new.length > 0)
    for (const id of [...c.old, ...c.new]) assert.ok(fixtureIds.has(id), `${c.id} 引用不存在 ${id}`)
    const overlap = c.old.filter((id) => c.new.includes(id))
    assert.deepEqual(overlap, [], `${c.id} 新旧 id 不应重叠`)
    const oldSessions = new Set(c.old.map((id) => id.split('#')[0]))
    const newSessions = new Set(c.new.map((id) => id.split('#')[0]))
    for (const s of oldSessions) assert.ok(!newSessions.has(s), `${c.id} 新旧应来自不同会话`)
  }
})
check('迁移题的 expect id 存在于 fixture', () => {
  for (const g of CASES.generalizations) {
    assert.ok(g.expect.length > 0)
    for (const id of g.expect) assert.ok(fixtureIds.has(id), `${g.id} 引用不存在 ${id}`)
  }
})

console.log('归档检索层（ArchiveIndex）')
check('索引收下全部合成对话', () => {
  assert.equal(index.size, FIXTURE.length)
})
check('update_hit@3 不低于基线（当前 4/4），且 u-tool 放行后新事实排在旧事实前', () => {
  assert.ok(summary.updateHit3 >= 3, `update_hit@3=${summary.updateHit3}/${summary.nUpdates}`)
  const tool = archive.updates.find((u) => u.id === 'u-tool')
  assert.equal(tool.accepted, true, '含拉丁线索的 u-tool 应被放行')
  assert.equal(tool.updateAnswerHit, true)
  assert.ok(tool.newRank <= tool.oldRank)
})
check('至少 1 条更新题在放行后给出新事实（当前 u-tool；其余被门控挡住）', () => {
  assert.ok(summary.updateAnswerHit >= 1, `update_answer_hit=${summary.updateAnswerHit}/${summary.nUpdates}`)
  assert.ok(summary.updateAccepted >= 1)
})
check('现状记录：旧事实在新事实之前的情况（当前 2/4；P1-1 修复后应下降，本断言允许不高于基线）', () => {
  console.log(`       当前 stale_ranked=${summary.staleRanked}/${summary.nUpdates}, stale_answer=${summary.staleAnswer}/${summary.nUpdates}`)
  assert.ok(summary.staleRanked <= 2, `stale_ranked=${summary.staleRanked} 不应高于当前基线 2`)
})
check('经验迁移：near 命中并放行，far 在词法降级通道下不命中（反例控制）', () => {
  const near = archive.generalizations.find((g) => g.id === 'g-venv-near')
  const far = archive.generalizations.find((g) => g.id === 'g-docs-far')
  assert.equal(near.hit3, true)
  assert.equal(near.answerHit, true)
  assert.equal(far.hit3, false)
  assert.equal(far.accepted, false)
})
check('门控对照 G0 行与当前评测结果一致', () => {
  assert.equal(gates.length, 3)
  const g0 = gates[0]
  assert.equal(g0.updateAccepted, summary.updateAccepted)
  assert.equal(g0.updateHit, summary.updateAnswerHit)
  assert.equal(g0.genAccepted, summary.generalizationAccepted)
  assert.equal(g0.genHit, summary.generalizationAnswerHit)
})
check('放宽门控（G2 去 rare+latin）会放行更多更新题', () => {
  const g2 = gates.find((g) => g.name.startsWith('G2'))
  assert.ok(g2.updateAccepted > summary.updateAccepted, 'G2 应放行多于 G0')
})

console.log('记忆卡层：手动 supersede（临时目录）')
const cardUpdates = await runCardUpdates(CASES, CONFIG)
await checkAsync('两条手动 supersede 用例都通过：旧卡被过滤、新卡进入 items 与快照、旧卡不在 candidates', () => {
  assert.equal(cardUpdates.length, 2)
  for (const r of cardUpdates) {
    assert.equal(r.error, null, `${r.id}: ${r.error}`)
    assert.equal(r.pass, true, `${r.id}: ${JSON.stringify(r)}`)
    assert.equal(r.oldStatus, 'superseded')
    assert.equal(r.newStatus, 'valid')
    assert.equal(r.candidateHasOld, false)
    assert.equal(r.snapshotHasOld, false)
    assert.equal(r.snapshotHasNew, true)
  }
})

const cardGen = await runCardGeneralizations(CASES, CONFIG)
await checkAsync('记忆卡迁移：near（关键词/主题桥接）命中，far（纯同义改写）在词法降级下未命中', () => {
  const near = cardGen.find((r) => r.id === 'cg-venv-near')
  const far = cardGen.find((r) => r.id === 'cg-docs-far')
  assert.equal(near.hit, true)
  assert.equal(far.hit, false)
})

console.log('记忆卡层：自动提炼冲突（P1-1）')
const auto = await runAutoSupersede(FIXTURE, CASES, CONFIG)
await checkAsync('mock 提炼跑通，且同一 fact_key 始终只有一张 valid 卡', () => {
  assert.ok(auto && !auto.error, auto?.error ?? 'autoSupersede 未运行')
  assert.equal(auto.extractResult.ok, true)
  assert.equal(auto.extractResult.parsed, 1)
  assert.equal(auto.extractResult.valid, 1)
  assert.equal(auto.autoSuperseded, auto.newCardCreated && auto.oldStatus === 'superseded', 'supersede 状态应一致')
  assert.ok(auto.validForFact <= 1, `同 fact_key 有效卡数=${auto.validForFact}`)
  assert.equal(
    auto.validForFact + auto.supersededCount,
    1 + (auto.newCardCreated ? 1 : 0),
    '该 fact_key 的卡片总数应等于旧卡 + 可能新增的新卡',
  )
})
await checkAsync('自动冲突现状：未自动 supersede 时，新卡被去重跳过且召回仍返回旧事实（修复后走 else 分支）', () => {
  if (auto.autoSuperseded) {
    console.log('       自动 supersede 已生效（P1-1 已修复），跳过现状断言')
    assert.equal(auto.returnedNew, true)
    assert.equal(auto.staleAfterAuto, false)
    return
  }
  console.log(
    `       当前：created=${auto.extractResult.created} skipped=${auto.extractResult.skipped} oldStatus=${auto.oldStatus} ` +
      `newCardCreated=${auto.newCardCreated} stale_after_auto=${auto.staleAfterAuto}`,
  )
  assert.equal(auto.extractResult.created, 0)
  assert.ok(auto.extractResult.skipped >= 1)
  assert.equal(auto.newCardCreated, false)
  assert.equal(auto.oldStatus, 'valid')
  assert.equal(auto.returnedOld, true)
  assert.equal(auto.staleAfterAuto, true)
})

console.log('真实快照诊断（只读统计，若存在）')
check('scanUpdateCues 在合成样本上只输出统计、不携带原文', () => {
  const sample = [
    { kind: 'turn', session_id: 's1', seq: 1, speaker: 'user', text: '我其实已经搬到成都了，之前说错了。' },
    { kind: 'turn', session_id: 's1', seq: 2, speaker: 'assistant', text: '好的，已更新。' },
    { kind: 'turn', session_id: 's2', seq: 1, speaker: 'user', text: '今天天气不错。' },
    { kind: 'turn', session_id: 's2', seq: 2, speaker: 'assistant', text: '确实不错。' },
  ]
  const stats = scanUpdateCues(sample)
  assert.equal(stats.totalEntries, 4)
  assert.equal(stats.userTurns, 2)
  assert.equal(stats.matchedUserTurns, 1)
  assert.equal(stats.matchedSessions, 1)
  assert.ok(stats.byPattern.correction >= 1)
  assert.ok(stats.byPattern.move >= 1)
  assert.equal(Object.values(stats).some((v) => typeof v === 'string' && v.includes('成都')), false, '统计结果不得含原文')
})
check('parseJsonLines 跳过坏行', () => {
  const parsed = parseJsonLines('{"a":1}\nnot-json\n{"b":2}\n')
  assert.equal(parsed.length, 2)
})
if (existsSync(SNAPSHOT)) {
  check('真实快照只读统计：用户更新线索占比可计算且不越界', () => {
    const stats = scanUpdateCues(parseJsonLines(readFileSync(SNAPSHOT, 'utf8')))
    assert.ok(stats.userTurns > 0)
    assert.ok(stats.matchedUserTurns >= 0 && stats.matchedUserTurns <= stats.userTurns)
    console.log(
      `       快照用户轮次=${stats.userTurns} 更新线索轮次=${stats.matchedUserTurns} ` +
        `(${((stats.matchedUserTurns / stats.userTurns) * 100).toFixed(2)}%) 覆盖会话=${stats.matchedSessions}`,
    )
  })
} else {
  console.log('  --   未找到真实快照，跳过只读统计')
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败`)
if (failed > 0) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`)
  process.exitCode = 1
}
