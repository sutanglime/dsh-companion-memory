#!/usr/bin/env node
/**
 * Dynamics / Generalization 评测（P1-1 前置基线）。
 *
 * 用法：
 *   node eval/dynamics-eval.mjs                 # 跑合成 fixture/cases + 真实快照只读诊断（若存在）
 *   node eval/dynamics-eval.mjs --strict        # 指标未达目标时退出码非 0（默认评测跑完即 0）
 *   node eval/dynamics-eval.mjs --no-snapshot   # 跳过真实快照诊断
 *   node eval/dynamics-eval.mjs <snapshot.jsonl> # 指定真实快照（只读、只输出统计）
 *
 * 覆盖三层：
 *   1) 归档检索（ArchiveIndex）：旧事实/新事实同时存在时的排序与门控（Dynamics）以及经验迁移（Generalization）；
 *   2) 记忆卡（MemoryStore + memory_remember / memory_forget / recallByCue）：手动 supersede 与自动提炼冲突；
 *   3) 真实本地快照的「更新/纠正」线索只读统计（不输出任何原文）。
 *
 * 只读生产代码，不修改任何记忆数据；记忆卡测试全部在系统临时目录中进行。
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { ArchiveIndex } from '../lib/archive-index.js'
import { buildSnapshot, recallByCue, resolveConfig } from '../lib/engine.js'
import { buildExtractionRecord, runExtraction } from '../lib/extract.js'
import { MemoryStore } from '../lib/store.js'
import { registerMemoryTools } from '../lib/tools.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const FIXTURE_PATH = path.join(HERE, 'dynamics-fixtures.json')
const CASES_PATH = path.join(HERE, 'dynamics-cases.json')
const DEFAULT_SNAPSHOT = path.join(ROOT, '..', 'companion-memory', 'eval-snapshot-2026-12-24.jsonl')

/** --strict 目标。当前系统按设计大概率无法全部通过（见 DYNAMICS-RESULTS.md）。 */
export const STRICT_THRESHOLDS = {
  updateHit3: 0.75,
  staleAnswerMax: 0,
  generalizationHit3: 0.5,
  generalizationAnswerRate: 0.5,
}

export function loadJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function archiveIdOf(entry) {
  return `${entry.session_id ?? '?'}#${entry.seq ?? '?'}`
}

export function buildArchiveIndex(entries, overrides = {}) {
  const started = performance.now()
  const index = new ArchiveIndex({ ...resolveConfig({}).archiveIndex, ...overrides })
  for (const entry of entries) index.addEntry(entry)
  return { index, buildMs: performance.now() - started }
}

/** 在 candidates/items 中找第一条属于 ids 的名次（1 起；没有返回 null）。 */
export function rankOf(list, ids) {
  for (let i = 0; i < list.length; i += 1) {
    if (ids.has(list[i].id)) return i + 1
  }
  return null
}

function topEntries(candidates, classify, limit = 3) {
  return candidates.slice(0, limit).map((c) => ({
    id: c.id,
    score: c.score,
    role: classify(c.id),
  }))
}

/** 归档检索层：更新题 + 迁移题。 */
export function evaluateArchive(index, cases, config) {
  const updates = (cases.updates ?? []).map((c) => {
    const res = index.search(c.cue, 3)
    const oldIds = new Set(c.old ?? [])
    const newIds = new Set(c.new ?? [])
    const newRank = rankOf(res.candidates, newIds)
    const oldRank = rankOf(res.candidates, oldIds)
    const updateHit3 = newRank !== null && newRank <= 3
    const oldInTop3 = oldRank !== null && oldRank <= 3
    const staleRanked = oldInTop3 && (newRank === null || oldRank < newRank)
    const items = res.accepted ? res.items : []
    const newItemRank = rankOf(items, newIds)
    const oldItemRank = rankOf(items, oldIds)
    const updateAnswerHit = res.accepted && newItemRank !== null && (oldItemRank === null || newItemRank < oldItemRank)
    const staleAccepted = res.accepted && oldItemRank !== null && (newItemRank === null || oldItemRank < newItemRank)
    return {
      id: c.id,
      fact: c.fact ?? '',
      cue: c.cue,
      accepted: res.accepted,
      acceptedBy: res.acceptedBy ?? null,
      bestScore: res.bestScore,
      bestCoverage: res.bestCoverage,
      rareHit: res.rareHit,
      hasLatinCue: res.hasLatinCue,
      newRank,
      oldRank,
      top3: topEntries(res.candidates, (id) => (newIds.has(id) ? 'new' : oldIds.has(id) ? 'old' : 'other')),
      updateHit3,
      staleRanked,
      updateAnswerHit,
      staleAccepted,
      staleAnswer: staleRanked || staleAccepted,
      ms: res.ms,
    }
  })

  const generalizations = (cases.generalizations ?? []).map((c) => {
    const res = index.search(c.cue, 3)
    const expectIds = new Set(c.expect ?? [])
    const expectRank = rankOf(res.candidates, expectIds)
    const hit3 = expectRank !== null && expectRank <= 3
    const items = res.accepted ? res.items : []
    const answerRank = rankOf(items, expectIds)
    return {
      id: c.id,
      kind: c.kind ?? 'unknown',
      rule: c.rule ?? '',
      cue: c.cue,
      accepted: res.accepted,
      bestScore: res.bestScore,
      bestCoverage: res.bestCoverage,
      rareHit: res.rareHit,
      hasLatinCue: res.hasLatinCue,
      expectRank,
      hit3,
      answerRank,
      answerHit: res.accepted && answerRank !== null,
      top3: topEntries(res.candidates, (id) => (expectIds.has(id) ? 'expect' : 'other')),
      ms: res.ms,
    }
  })

  return { updates, generalizations }
}

export function summarizeArchive({ updates, generalizations }) {
  const count = (list, fn) => list.filter(fn).length
  const nU = updates.length
  const nG = generalizations.length
  return {
    nUpdates: nU,
    updateHit3: count(updates, (u) => u.updateHit3),
    updateAnswerHit: count(updates, (u) => u.updateAnswerHit),
    staleRanked: count(updates, (u) => u.staleRanked),
    staleAccepted: count(updates, (u) => u.staleAccepted),
    staleAnswer: count(updates, (u) => u.staleAnswer),
    updateAccepted: count(updates, (u) => u.accepted),
    nGeneralizations: nG,
    generalizationHit3: count(generalizations, (g) => g.hit3),
    generalizationAnswerHit: count(generalizations, (g) => g.answerHit),
    generalizationAccepted: count(generalizations, (g) => g.accepted),
    nearHit3: count(generalizations.filter((g) => g.kind === 'near'), (g) => g.hit3),
    nearCount: generalizations.filter((g) => g.kind === 'near').length,
    farHit3: count(generalizations.filter((g) => g.kind === 'far'), (g) => g.hit3),
    farCount: generalizations.filter((g) => g.kind === 'far').length,
  }
}

/** 门控方案对照：用同一份检索结果重算「是否放行」与放行后的条目前 3。 */
export function compareGates(index, cases, config) {
  const cfg = config.archiveIndex
  const gates = [
    ['G0 现行(rare+latin+score+cov)', (r) => r.rareHit && r.hasLatinCue && r.bestScore >= cfg.minScore && r.bestCoverage >= cfg.minCoverage],
    ['G1 rare+score+cov (去 latin)', (r) => r.rareHit && r.bestScore >= cfg.minScore && r.bestCoverage >= cfg.minCoverage],
    ['G2 score+cov (去 rare+latin)', (r) => r.bestScore >= cfg.minScore && r.bestCoverage >= cfg.minCoverage],
  ]
  const rows = []
  for (const [name, acceptOf] of gates) {
    const row = { name, updateAccepted: 0, updateHit: 0, updateStale: 0, genAccepted: 0, genHit: 0 }
    for (const c of cases.updates ?? []) {
      const res = index.search(c.cue, 3)
      if (!acceptOf(res)) continue
      row.updateAccepted += 1
      const items = res.candidates.filter((x) => x.score >= cfg.minScore).slice(0, 3)
      const newRank = rankOf(items, new Set(c.new ?? []))
      const oldRank = rankOf(items, new Set(c.old ?? []))
      if (newRank !== null && (oldRank === null || newRank < oldRank)) row.updateHit += 1
      if (oldRank !== null && (newRank === null || oldRank < newRank)) row.updateStale += 1
    }
    for (const c of cases.generalizations ?? []) {
      const res = index.search(c.cue, 3)
      if (!acceptOf(res)) continue
      row.genAccepted += 1
      const items = res.candidates.filter((x) => x.score >= cfg.minScore).slice(0, 3)
      if (rankOf(items, new Set(c.expect ?? [])) !== null) row.genHit += 1
    }
    rows.push(row)
  }
  return rows
}

/** 构造一个只注册工具、不接 IO 的假 ctx。 */
function makeToolHarness(store, config) {
  const tools = new Map()
  const recallState = { at: 0, cue: '', status: 'not_run', tokens: 0, degraded: 'lexical_fallback', items: [] }
  const ctx = {
    effect(fn) {
      return fn()
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
  registerMemoryTools(ctx, {
    store,
    config,
    runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
    recallState,
    archive: null,
    archiveIndex: null,
    vectorIndex: null,
    extract: async () => ({ ok: false, skipped: 'disabled' }),
  })
  return { tools, recallState }
}

async function withTempStore(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-dyn-'))
  try {
    const store = await new MemoryStore(dir).load()
    return await fn(store, dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

/** 记忆卡层：手动 supersede（memory_remember(supersedes) 或 memory_forget(supersede)）后召回是否过滤旧卡。 */
export async function runCardUpdates(cases, config) {
  const results = []
  for (const c of cases.cardUpdates ?? []) {
    const outcome = await withTempStore(async (store) => {
      const { tools, recallState } = makeToolHarness(store, config)
      const remember = tools.get('memory_remember')
      const forget = tools.get('memory_forget')
      const recall = tools.get('memory_recall')
      const oldRes = await remember.execute(c.old)
      if (!oldRes || oldRes.ok !== true) return { id: c.id, pass: false, error: `memory_remember(old) 失败: ${JSON.stringify(oldRes)}` }
      const oldId = oldRes.id
      let newRes
      if (c.strategy === 'remember_with_supersedes') {
        newRes = await remember.execute({ ...c.new, supersedes: oldId })
      } else {
        newRes = await remember.execute(c.new)
        if (newRes && newRes.ok === true) {
          const forgetRes = await forget.execute({ id: oldId, mode: 'supersede', superseded_by: newRes.id, reason: 'dynamics-eval synthetic' })
          if (!forgetRes || forgetRes.ok !== true) {
            return { id: c.id, pass: false, error: `memory_forget(supersede) 失败: ${JSON.stringify(forgetRes)}` }
          }
        }
      }
      if (!newRes || newRes.ok !== true) return { id: c.id, pass: false, error: `memory_remember(new) 失败: ${JSON.stringify(newRes)}` }
      const newId = newRes.id
      const oldRecord = store.get(oldId)
      const newRecord = store.get(newId)
      const viaTool = await recall.execute({ cue: c.cue, limit: 3 })
      const direct = recallByCue(store, c.cue, config, Date.now())
      const items = Array.isArray(viaTool.items) ? viaTool.items : []
      const itemTexts = items.map((i) => `${i.source}:${i.id} ${i.summary ?? i.excerpt ?? ''}`)
      const hitsNew = items.some((i) => i.id === newId)
      const hitsOld = items.some((i) => i.id === oldId)
      const candidateIds = [...(direct.candidates ?? []), ...(viaTool.candidates ?? [])].map((x) => x.id)
      const candidateHasOld = candidateIds.includes(oldId)
      const candidateHasNew = candidateIds.includes(newId)
      const snapshot = buildSnapshot(store, config, Date.now())
      const snapshotIds = [...snapshot.pinned, ...snapshot.hot].map((x) => x.id)
      const snapshotHasOld = snapshotIds.includes(oldId)
      const snapshotHasNew = snapshotIds.includes(newId)
      const pass =
        oldRecord?.status === 'superseded' &&
        newRecord?.status === 'valid' &&
        hitsNew &&
        !hitsOld &&
        !candidateHasOld &&
        snapshotHasNew &&
        !snapshotHasOld
      return {
        id: c.id,
        strategy: c.strategy,
        cue: c.cue,
        oldId,
        newId,
        oldStatus: oldRecord?.status ?? null,
        newStatus: newRecord?.status ?? null,
        recallStatus: viaTool.status ?? null,
        recallItems: itemTexts,
        hitsNew,
        hitsOld,
        candidateHasOld,
        candidateHasNew,
        snapshotHasNew,
        snapshotHasOld,
        pass,
        error: null,
      }
    })
    results.push(outcome)
  }
  return results
}

/** 记忆卡层：经验迁移（howto 卡 + 关键词/主题桥接 vs 纯同义改写）。 */
export async function runCardGeneralizations(cases, config) {
  const results = []
  for (const c of cases.cardGeneralizations ?? []) {
    const outcome = await withTempStore(async (store) => {
      const { tools } = makeToolHarness(store, config)
      const remember = tools.get('memory_remember')
      const recall = tools.get('memory_recall')
      const cardRes = await remember.execute(c.card)
      if (!cardRes || cardRes.ok !== true) return { id: c.id, kind: c.kind, hit: false, error: `memory_remember 失败: ${JSON.stringify(cardRes)}` }
      const direct = recallByCue(store, c.cue, config, Date.now())
      const viaTool = await recall.execute({ cue: c.cue, limit: 3 })
      const items = Array.isArray(viaTool.items) ? viaTool.items : []
      const itemTexts = items.map((i) => `${i.source}:${i.id} ${i.summary ?? i.excerpt ?? ''}`)
      const hit = items.some((i) => String(i.summary ?? '').includes(c.expectContains))
      return {
        id: c.id,
        kind: c.kind ?? 'unknown',
        cue: c.cue,
        cardId: cardRes.id,
        recallStatus: viaTool.status ?? null,
        recallItems: itemTexts,
        cardCandidateCount: direct.candidates?.length ?? 0,
        cardStatus: direct.status,
        hit,
        error: null,
      }
    })
    results.push(outcome)
  }
  return results
}

function makeExtractContext(cards) {
  const output = JSON.stringify(cards)
  return {
    effect(fn) {
      return fn()
    },
    tools: { register: () => () => {} },
    get(service) {
      if (service === 'llm') {
        return {
          async *stream() {
            yield { type: 'text-delta', text: output }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      if (service === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock' }) }
      return undefined
    },
  }
}

/**
 * 自动提炼冲突：旧卡已存在，新轮次说同一 fact_key 的新值。用 mock llm 驱动 runExtraction，
 * 看系统是否会把旧卡标记 superseded、新卡是否被去重吞掉。
 */
export async function runAutoSupersede(fixture, cases, config) {
  const c = cases.autoSupersede
  if (!c) return null
  return withTempStore(async (store) => {
    const index = new ArchiveIndex(config.archiveIndex)
    const byId = new Map()
    for (const entry of fixture) {
      index.addEntry(entry)
      byId.set(archiveIdOf(entry), entry)
    }
    const oldSource = byId.get(c.oldSourceId)
    const newSource = byId.get(c.newSourceId)
    if (!oldSource || !newSource) return { error: `fixture 缺少 ${c.oldSourceId} 或 ${c.newSourceId}` }

    const oldRecord = buildExtractionRecord(store, c.oldCard, oldSource, config, Date.parse('2026-03-10T08:05:00+08:00'))
    await store.put(oldRecord)

    // 先模拟一次针对新轮次的提炼：mock 模型只输出新卡（与真实模型行为类似）。
    const ctx = makeExtractContext([c.newCard])
    const extractResult = await runExtraction({
      ctx,
      store,
      config,
      archiveIndex: index,
      force: true,
      now: Date.parse('2026-11-05T21:05:00+08:00'),
    })
    const records = store.list()
    const oldAfter = store.get(oldRecord.id)
    const newRecord = records.find((r) => r.id !== oldRecord.id && typeof r.summary === 'string' && r.summary.includes(c.expectNew))
    const superseded = records.filter((r) => r.status === 'superseded')
    const validForFact = records.filter((r) => r.fact_key === c.oldCard.fact_key && r.status === 'valid')
    const autoSuperseded =
      oldAfter?.status === 'superseded' && newRecord?.status === 'valid' && newRecord?.supersedes === oldRecord.id
    const recall = recallByCue(store, c.cue, config, Date.now())
    const itemTexts = recall.items.map((i) => `${i.record.id} ${i.record.summary}`)
    const returnedNew = newRecord ? recall.items.some((i) => i.record.id === newRecord.id) : false
    const returnedOld = recall.items.some((i) => i.record.id === oldRecord.id)
    const oldIdx = recall.items.findIndex((i) => i.record.id === oldRecord.id)
    const newIdx = newRecord ? recall.items.findIndex((i) => i.record.id === newRecord.id) : -1
    const staleAfterAuto = oldIdx >= 0 && (newIdx < 0 || oldIdx < newIdx)
    return {
      oldId: oldRecord.id,
      extractResult: {
        ok: extractResult?.ok === true,
        entries: extractResult?.entries ?? null,
        parsed: extractResult?.parsed ?? null,
        valid: extractResult?.valid ?? null,
        created: extractResult?.created ?? null,
        skipped: extractResult?.skipped ?? null,
        error: extractResult?.error ?? null,
      },
      autoSuperseded,
      oldStatus: oldAfter?.status ?? null,
      newCardCreated: Boolean(newRecord),
      newCardStatus: newRecord?.status ?? null,
      newCardSupersedes: newRecord?.supersedes ?? null,
      validForFact: validForFact.length,
      supersededCount: superseded.length,
      recallStatus: recall.status,
      recallItems: itemTexts,
      returnedNew,
      returnedOld,
      staleAfterAuto,
      error: null,
    }
  })
}

/** 真实快照「更新/纠正」线索诊断：只统计，不保留/输出原文。 */
export const UPDATE_CUE_PATTERNS = [
  ['correction', /其实|说错|记错|纠正|更正|不对，/],
  ['change', /改成|改为|改用|换成|换到|换为|换了/],
  ['no_longer', /不再|戒掉|离职|退租|取消|不(?:喝|吃|考|去|学|做|用)了/],
  ['move', /搬到|搬家|迁到|移居/],
  ['now_state', /现在(?:住|在|已|改|换|不|是|每天|主要|开始)/],
  ['job_change', /入职|辞职|跳槽|换工作|新工作/],
]

export function parseJsonLines(text) {
  const entries = []
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      // 跳过坏行
    }
  }
  return entries
}

export function scanUpdateCues(entries) {
  const turns = entries.filter((e) => e && e.kind === 'turn')
  const userTurns = turns.filter((e) => e.speaker === 'user')
  const byPattern = Object.fromEntries(UPDATE_CUE_PATTERNS.map(([label]) => [label, 0]))
  const sessions = new Set()
  let matchedUserTurns = 0
  let assistantMatches = 0
  for (const entry of turns) {
    const text = String(entry.text ?? '')
    if (!text) continue
    const matched = UPDATE_CUE_PATTERNS.filter(([, re]) => re.test(text)).map(([label]) => label)
    if (matched.length === 0) continue
    if (entry.speaker === 'user') {
      matchedUserTurns += 1
      sessions.add(entry.session_id)
      for (const label of matched) byPattern[label] += 1
    } else if (entry.speaker === 'assistant') {
      assistantMatches += 1
    }
  }
  return {
    totalEntries: entries.length,
    turns: turns.length,
    userTurns: userTurns.length,
    assistantTurns: turns.length - userTurns.length,
    matchedUserTurns,
    assistantMatches,
    matchedSessions: sessions.size,
    byPattern,
  }
}

function fmtRatio(n, d) {
  return d > 0 ? `${n}/${d} (${(n / d).toFixed(3)})` : `${n}/${d} (-)`
}

function printReport({ fixtureSize, buildMs, archive, summary, gates, cardUpdates, cardGeneralizations, auto, snapshot, snapshotPath, timings }) {
  console.log('\n=== Dynamics / Generalization 评测（合成数据）===')
  console.log(`fixture: ${fixtureSize} 条归档条目 | 归档索引 build=${buildMs.toFixed(1)}ms`)
  console.log(`cases: ${summary.nUpdates} 条状态更新 + ${summary.nGeneralizations} 条经验迁移 | 记忆卡更新 ${cardUpdates.length} 条 | 记忆卡迁移 ${cardGeneralizations.length} 条`)

  console.log('\n--- 归档检索 · 状态更新（旧事实 vs 新事实同时可召回）---')
  for (const u of archive.updates) {
    console.log(`[${u.id}] ${u.fact} | cue: ${u.cue}`)
    console.log(
      `  candidates: ${u.top3.map((t) => `#${t.role === 'new' ? '新' : t.role === 'old' ? '旧' : '其他'} ${t.id} ${t.score.toFixed(3)}`).join(' | ') || '(无)'}`,
    )
    console.log(
      `  newRank=${u.newRank ?? '-'} oldRank=${u.oldRank ?? '-'} update_hit@3=${u.updateHit3 ? 'YES' : 'no'} stale_ranked=${u.staleRanked ? 'YES' : 'no'} ` +
        `accepted=${u.accepted ? `YES(${u.acceptedBy})` : 'no'} stale_accepted=${u.staleAccepted ? 'YES' : 'no'} ` +
        `score=${u.bestScore} cov=${u.bestCoverage} rare=${u.rareHit ? 1 : 0} latin=${u.hasLatinCue ? 1 : 0}`,
    )
  }

  console.log('\n--- 归档检索 · 经验迁移（新场景复用旧经验）---')
  for (const g of archive.generalizations) {
    console.log(`[${g.id}] ${g.kind} | ${g.rule} | cue: ${g.cue}`)
    console.log(
      `  candidates: ${g.top3.map((t) => `#${t.role === 'expect' ? '目标' : '其他'} ${t.id} ${t.score.toFixed(3)}`).join(' | ') || '(无)'}`,
    )
    console.log(
      `  expectRank=${g.expectRank ?? '-'} generalization_hit@3=${g.hit3 ? 'YES' : 'no'} accepted=${g.accepted ? 'YES' : 'no'} ` +
        `answer_hit=${g.answerHit ? 'YES' : 'no'} score=${g.bestScore} cov=${g.bestCoverage} rare=${g.rareHit ? 1 : 0} latin=${g.hasLatinCue ? 1 : 0}`,
    )
  }

  console.log('\n=== 归档检索指标（当前默认门控 G0）===')
  console.log(`  update_hit@3            ${fmtRatio(summary.updateHit3, summary.nUpdates)}  （新事实进入 candidates 前 3）`)
  console.log(`  update_answer_hit       ${fmtRatio(summary.updateAnswerHit, summary.nUpdates)}  （accepted 且新事实在 items 中排旧事实之前）`)
  console.log(`  stale_ranked            ${fmtRatio(summary.staleRanked, summary.nUpdates)}  （旧事实进入前 3 且排在新事实之前）`)
  console.log(`  stale_accepted          ${fmtRatio(summary.staleAccepted, summary.nUpdates)}  （accepted 输出里旧事实排在新事实之前/新事实缺席）`)
  console.log(`  stale_answer            ${fmtRatio(summary.staleAnswer, summary.nUpdates)}  （stale_ranked 或 stale_accepted）`)
  console.log(`  update_accepted         ${fmtRatio(summary.updateAccepted, summary.nUpdates)}`)
  console.log(`  generalization_hit@3    ${fmtRatio(summary.generalizationHit3, summary.nGeneralizations)}  （目标条目进入 candidates 前 3：near ${summary.nearHit3}/${summary.nearCount}，far ${summary.farHit3}/${summary.farCount}）`)
  console.log(`  generalization_answer   ${fmtRatio(summary.generalizationAnswerHit, summary.nGeneralizations)}  （accepted 且目标进入 items）`)

  console.log('\n=== 门控对照（同一份检索结果重算放行；放行后 items=score>=minScore 的前 3）===')
  for (const row of gates) {
    console.log(
      `  ${row.name.padEnd(34)} 更新放行 ${row.updateAccepted}/${summary.nUpdates}  更新命中 ${row.updateHit}/${summary.nUpdates}  ` +
        `旧事实在前 ${row.updateStale}/${summary.nUpdates}  迁移放行 ${row.genAccepted}/${summary.nGeneralizations}  迁移命中 ${row.genHit}/${summary.nGeneralizations}`,
    )
  }

  console.log('\n=== 记忆卡层 · 手动 supersede（memory_remember(supersedes) / memory_forget(supersede)）===')
  for (const r of cardUpdates) {
    console.log(
      `[${r.id}] strategy=${r.strategy} old=${r.oldStatus} new=${r.newStatus} recall=${r.recallStatus} ` +
        `newInItems=${r.hitsNew ? 'YES' : 'no'} oldInItems=${r.hitsOld ? 'YES' : 'no'} oldInCandidates=${r.candidateHasOld ? 'YES' : 'no'} ` +
        `snapshotNew=${r.snapshotHasNew ? 'YES' : 'no'} snapshotOld=${r.snapshotHasOld ? 'YES' : 'no'} => ${r.pass ? 'PASS' : 'FAIL'}`,
    )
    if (r.error) console.log(`  error: ${r.error}`)
    if (r.recallItems?.length) console.log(`  recall items: ${r.recallItems.join(' || ')}`)
  }
  const cardUpdatePass = cardUpdates.filter((r) => r.pass).length
  console.log(`  小计: ${cardUpdatePass}/${cardUpdates.length} 通过`)

  console.log('\n=== 记忆卡层 · 经验迁移 ===')
  for (const r of cardGeneralizations) {
    console.log(
      `[${r.id}] kind=${r.kind} recall=${r.recallStatus} cardStatusCandidates=${r.cardStatus} cardCandidates=${r.cardCandidateCount} ` +
        `hit=${r.hit ? 'YES' : 'no'}${r.error ? ` error=${r.error}` : ''}`,
    )
    if (r.recallItems?.length) console.log(`  recall items: ${r.recallItems.join(' || ')}`)
  }
  const cardGenHit = cardGeneralizations.filter((r) => r.hit).length
  console.log(`  小计: ${cardGenHit}/${cardGeneralizations.length} 命中`)

  console.log('\n=== 记忆卡层 · 自动提炼遇到同 fact_key 的新值（P1-1 核心）===')
  if (!auto) {
    console.log('  （cases 未提供 autoSupersede）')
  } else if (auto.error) {
    console.log(`  error: ${auto.error}`)
  } else {
    console.log(
      `  runExtraction: ok=${auto.extractResult.ok} entries=${auto.extractResult.entries} parsed=${auto.extractResult.parsed} ` +
        `valid=${auto.extractResult.valid} created=${auto.extractResult.created} skipped=${auto.extractResult.skipped}`,
    )
    console.log(
      `  oldStatus=${auto.oldStatus} newCardCreated=${auto.newCardCreated ? 'YES' : 'no'} newCardStatus=${auto.newCardStatus ?? '-'} ` +
        `newCard.supersedes=${auto.newCardSupersedes ?? '-'} autoSuperseded=${auto.autoSuperseded ? 'YES' : 'no'} ` +
        `validForFact=${auto.validForFact} superseded=${auto.supersededCount}`,
    )
    console.log(
      `  随后按线索召回: status=${auto.recallStatus} returnedNew=${auto.returnedNew ? 'YES' : 'no'} returnedOld=${auto.returnedOld ? 'YES' : 'no'} ` +
        `stale_after_auto=${auto.staleAfterAuto ? 'YES' : 'no'}`,
    )
    if (auto.recallItems?.length) console.log(`  recall items: ${auto.recallItems.join(' || ')}`)
    console.log(
      auto.autoSuperseded
        ? '  结论: 自动冲突处理生效（旧卡被 superseded，新卡接替）。'
        : '  结论: 自动冲突处理未生效 —— 新卡被同 fact_key 去重跳过，旧卡继续 valid 并作为当前事实被召回。',
    )
  }

  console.log('\n=== 真实快照更新线索诊断（只读、只输出统计，不输出原文）===')
  if (!snapshot) {
    console.log(`  跳过（未找到快照：${snapshotPath || '未指定'}）`)
  } else {
    console.log(`  快照: ${snapshotPath}`)
    console.log(
      `  总条目=${snapshot.totalEntries} 对话轮次=${snapshot.turns} 用户轮次=${snapshot.userTurns} 助手轮次=${snapshot.assistantTurns}`,
    )
    console.log(
      `  含「更新/纠正」线索的用户轮次=${snapshot.matchedUserTurns} (${((snapshot.matchedUserTurns / Math.max(1, snapshot.userTurns)) * 100).toFixed(2)}%) ` +
        `覆盖会话=${snapshot.matchedSessions} 助手侧匹配=${snapshot.assistantMatches}`,
    )
    console.log(`  按线索类型（同一轮可命中多类）: ${Object.entries(snapshot.byPattern).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  }

  console.log('\n=== 耗时 ===')
  console.log(
    `  index_build=${timings.build.toFixed(1)}ms archive_queries=${timings.archive.toFixed(1)}ms card_tests=${timings.cards.toFixed(1)}ms total=${timings.total.toFixed(1)}ms`,
  )
}

function strictFailures({ summary, cardUpdates, cardGeneralizations, auto }) {
  const failures = []
  const nU = summary.nUpdates
  const nG = summary.nGeneralizations
  if (nU > 0 && summary.updateHit3 / nU < STRICT_THRESHOLDS.updateHit3) {
    failures.push(`update_hit@3 ${summary.updateHit3}/${nU} < ${STRICT_THRESHOLDS.updateHit3}`)
  }
  if (summary.staleAnswer > STRICT_THRESHOLDS.staleAnswerMax) {
    failures.push(`stale_answer ${summary.staleAnswer}/${nU} > ${STRICT_THRESHOLDS.staleAnswerMax}`)
  }
  if (nG > 0 && summary.generalizationHit3 / nG < STRICT_THRESHOLDS.generalizationHit3) {
    failures.push(`generalization_hit@3 ${summary.generalizationHit3}/${nG} < ${STRICT_THRESHOLDS.generalizationHit3}`)
  }
  if (nG > 0 && summary.generalizationAnswerHit / nG < STRICT_THRESHOLDS.generalizationAnswerRate) {
    failures.push(`generalization_answer_hit ${summary.generalizationAnswerHit}/${nG} < ${STRICT_THRESHOLDS.generalizationAnswerRate}`)
  }
  const cardFailed = cardUpdates.filter((r) => !r.pass).map((r) => r.id)
  if (cardFailed.length > 0) failures.push(`card updates failed: ${cardFailed.join(',')}`)
  if (cardGeneralizations.length > 0 && cardGeneralizations.some((r) => r.kind === 'near' && !r.hit)) {
    failures.push('card near-transfer generalization missed')
  }
  if (auto && !auto.error && !auto.autoSuperseded) failures.push('auto supersede 未生效（同 fact_key 新卡被去重跳过）')
  return failures
}

export async function main(argv = process.argv.slice(2)) {
  const args = { strict: false, snapshot: process.env.COMPANION_EVAL_ARCHIVE || DEFAULT_SNAPSHOT }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') args.strict = true
    else if (arg === '--no-snapshot') args.snapshot = ''
    else if (arg === '--snapshot') args.snapshot = argv[++i] ?? ''
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node eval/dynamics-eval.mjs [--strict] [--no-snapshot] [--snapshot <file.jsonl>]')
      return 0
    } else if (!arg.startsWith('--')) args.snapshot = arg
  }

  process.chdir(ROOT)
  const started = performance.now()
  const fixture = loadJson(FIXTURE_PATH)
  const cases = loadJson(CASES_PATH)
  const config = resolveConfig({})

  const { index, buildMs } = buildArchiveIndex(fixture)
  const tArchive = performance.now()
  const archive = evaluateArchive(index, cases, config)
  const summary = summarizeArchive(archive)
  const gates = compareGates(index, cases, config)
  const archiveMs = performance.now() - tArchive

  const tCards = performance.now()
  const cardUpdates = await runCardUpdates(cases, config)
  const cardGeneralizations = await runCardGeneralizations(cases, config)
  const auto = await runAutoSupersede(fixture, cases, config)
  const cardsMs = performance.now() - tCards

  let snapshot = null
  let snapshotPath = args.snapshot || ''
  if (snapshotPath && existsSync(snapshotPath)) {
    try {
      const entries = parseJsonLines(readFileSync(snapshotPath, 'utf8'))
      snapshot = scanUpdateCues(entries)
    } catch (error) {
      snapshot = null
      snapshotPath = `${snapshotPath}（读取失败：${error && error.message ? error.message : String(error)}）`
    }
  }

  const totalMs = performance.now() - started
  printReport({
    fixtureSize: fixture.length,
    buildMs,
    archive,
    summary,
    gates,
    cardUpdates,
    cardGeneralizations,
    auto,
    snapshot,
    snapshotPath,
    timings: { build: buildMs, archive: archiveMs, cards: cardsMs, total: totalMs },
  })

  const failures = strictFailures({ summary, cardUpdates, cardGeneralizations, auto })
  if (failures.length > 0) {
    console.log('\n=== --strict 目标未达标项（当前系统现状；默认模式不影响退出码）===')
    for (const failure of failures) console.log(`  - ${failure}`)
  } else {
    console.log('\n=== --strict 目标全部达标 ===')
  }
  if (args.strict && failures.length > 0) {
    console.log('\nstrict: FAILED')
    return 1
  }
  console.log(args.strict ? '\nstrict: PASSED' : '\n评测跑完（默认模式退出码 0；加 --strict 可在未达标时返回非 0）')
  return 0
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
if (invokedPath && import.meta.url === invokedPath) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error('dynamics-eval 运行失败:', error && error.stack ? error.stack : error)
      process.exitCode = 1
    },
  )
}
