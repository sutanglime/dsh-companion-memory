/**
 * 注入前缀缓存友好性基准脚本（合成数据）。
 *
 * 运行：node scripts/cache-audit.mjs
 *
 * 只使用系统临时目录（mkdtemp）+ 合成记忆卡 + 合成连续性状态；绝不读取真实数据目录、不读 git/环境里的记忆数据。
 * 流程：MemoryStore 写合成卡 → 同一 store 按时间推进调用 buildSnapshot + renderSnapshotText 生成 8 个轮次样本
 *       （无召回 / 无召回 / 召回「蓝莓」/ 无召回 / 召回「书架」/ 仅版本号变化 / 连续性更新后无召回 / 连续性更新后召回），
 *       分别审计「状态不变」「仅版本号变化」「连续性更新后」样本 → 打印报告 → 删除临时目录。
 * 退出码：正常为 0；异常为 1（错误打印到 stderr）。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { buildSnapshot, estimateTokens, renderRecordLine, resolveConfig } from '../lib/engine.js'
import { auditInjectionCache } from '../lib/injection-cache.js'
import { renderSnapshotText } from '../lib/render.js'
import { MemoryStore } from '../lib/store.js'

const NOW = Date.parse('2026-12-25T12:00:00.000Z')
const MINUTE = 60 * 1000

/** 合成记忆卡：字段对齐 tests 里 MemoryStore 的用法；内容全部是虚构的，与真实用户无关。 */
function syntheticCard(id, summary, overrides = {}) {
  const citedAt = new Date(NOW - 2 * 60 * MINUTE).toISOString()
  return {
    id,
    owner_id: 'synthetic-user',
    scope_id: 'companion',
    fact_key: null,
    topic_id: 'synthetic-topic',
    summary,
    source_refs: [{ event_id: 'synthetic-event', excerpt: summary }],
    created_at: new Date(NOW - 24 * 60 * MINUTE).toISOString(),
    last_user_mention_at: citedAt,
    mention_events: [],
    ongoing_until: null,
    pinned: false,
    recall_only: false,
    tier: 'hot',
    stage: 'detail',
    status: 'valid',
    supersedes: null,
    keywords: ['合成'],
    links: [],
    heat: 0.6,
    heat_at: citedAt,
    facets: {
      types: ['fact'],
      occurred_time: { start: null, end: null, precision: 'unknown' },
      places: [],
      people: [],
      objects: [],
      topics: [],
    },
    ...overrides,
  }
}

/** 构造一次「刚发生」的召回状态：字段对齐 index.js 的 recallState 与 tools.js 的 merged item。 */
function syntheticRecall(card, cue, now) {
  const line = renderRecordLine(card, now, 0.91)
  const cost = estimateTokens(line) + 8
  return {
    at: now,
    cue,
    status: 'matched',
    tokens: cost,
    degraded: null,
    items: [{ source: 'card', record: card, line, strong: true, cost, id: card.id }],
  }
}

function percent(value) {
  return `${(value * 100).toFixed(1)}%`
}

function clip(text, max) {
  const source = String(text ?? '')
  return source.length > max ? `${source.slice(0, max)}…` : source
}

function printAudit(title, result, sampleTexts) {
  console.log(`\n=== ${title} ===`)
  console.log(
    `ok=${result.ok}  样本数=${result.count}  稳定前缀跨轮一致=${result.stablePrefixIntact}  易变段都在末尾=${result.volatileAtEnd}`,
  )
  if (result.stableFingerprint) console.log(`稳定前缀指纹：${result.stableFingerprint}`)
  console.log('样本：')
  for (const sample of result.samples) {
    console.log(
      `  · ${sample.label}\n` +
        `      字符 ${sample.chars} / 约 ${sample.tokens} tokens；稳定 ${sample.stableChars} 字符（${percent(sample.stableRatio)}）` +
        ` / 易变 ${sample.volatileChars} 字符；全文指纹 ${sample.fingerprint}；召回段在末尾=${sample.volatileAtEnd}`,
    )
  }
  console.log(
    `跨轮次公共前缀：${result.commonPrefixChars} 字符（约 ${result.commonPrefixTokens} tokens），` +
      `占最短样本 ${percent(result.commonPrefixRatio)}，平均稳定占比 ${percent(result.avgStableRatio)}`,
  )
  if (result.commonPrefix) {
    const prefixLines = result.commonPrefix.split('\n')
    const lastLine = (prefixLines[prefixLines.length - 1] ?? '').trim()
    const firstText = sampleTexts[0] ?? ''
    const restOfLine = (firstText.slice(result.commonPrefixChars).split('\n')[0] ?? '').trim()
    console.log(`  公共前缀末行：…${clip(lastLine, 70)}`)
    console.log(`  首个分叉处（样本 1，⟂ 处）：…${clip(`${lastLine.slice(-60)}⟂${restOfLine}`, 120)}`)
  }
  console.log('发现：')
  for (const finding of result.findings) console.log(`  [${finding.level}] ${finding.code} — ${finding.message}`)
  console.log('建议：')
  for (const suggestion of result.suggestions) console.log(`  - ${suggestion}`)
}

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-cache-audit-'))
  try {
    console.log('陪伴记忆快照 · 注入前缀缓存友好性审计（合成数据基准）')
    console.log(`临时目录：${dir}（只写入合成记忆，结束后删除）`)

    const store = new MemoryStore(dir)
    await store.load()

    // 少量合成卡：2 条固定事实 + 3 条活跃记忆（主题互不相同，避免触发每主题 2 条上限）。
    const cards = [
      syntheticCard('syn-pin-1', '合成固定事实：用户不吃香菜，点外卖默认不要香菜。', {
        pinned: true,
        tier: 'pinned',
        topic_id: '饮食',
      }),
      syntheticCard('syn-pin-2', '合成固定事实：用户把橘猫叫作「团子」。', {
        pinned: true,
        tier: 'pinned',
        topic_id: '宠物',
      }),
      syntheticCard('syn-hot-1', '合成活跃记忆：用户最近在阳台种蓝莓，每周浇两次水。', {
        topic_id: '阳台',
        keywords: ['蓝莓', '阳台'],
      }),
      syntheticCard('syn-hot-2', '合成活跃记忆：用户周末想整理书架，把旧杂志装箱。', {
        topic_id: '书房',
        keywords: ['书架', '杂志'],
      }),
      syntheticCard('syn-hot-3', '合成活跃记忆：用户在学做番茄炒蛋，下次要少放盐。', {
        topic_id: '厨房',
        keywords: ['番茄炒蛋', '做饭'],
      }),
    ]
    for (const card of cards) await store.put(card)

    store.state.entity = {
      base_persona: '合成基础人格：说话简短温和，喜欢用「助手」自称。',
      current_state: '合成当前状态：用户这周在阳台种蓝莓，周末打算整理书架。',
      state_version: 1,
      updated_at: new Date(NOW).toISOString(),
    }
    await store.saveState()

    const config = resolveConfig({})
    const samples = []
    const addRound = (label, now, recall) => {
      const snapshot = buildSnapshot(store, config, now)
      const text = renderSnapshotText(snapshot, recall, now)
      samples.push({ label, text })
    }

    // 同一个 store，状态不变，按时间推进：无召回 → 无召回 → 召回「蓝莓」→ 无召回 → 召回「书架」。
    addRound('T0 无召回（now）', NOW, null)
    addRound('T1 无召回（now+60s）', NOW + MINUTE, null)
    addRound('T2 召回「蓝莓」', NOW + 2 * MINUTE, syntheticRecall(store.get('syn-hot-1'), '蓝莓', NOW + 2 * MINUTE))
    addRound('T3 无召回（now+180s）', NOW + 3 * MINUTE, null)
    addRound('T4 召回「书架」', NOW + 4 * MINUTE, syntheticRecall(store.get('syn-hot-2'), '书架', NOW + 4 * MINUTE))

    // 仅版本号变化、内容不变：新格式下内容区稳定前缀不应被截断。
    store.state.entity = {
      ...store.state.entity,
      state_version: 2,
      updated_at: new Date(NOW + 5 * MINUTE).toISOString(),
    }
    await store.saveState()
    addRound('T4v 仅版本号变化（内容不变）', NOW + 5 * MINUTE, null)

    // 模拟一次连续性更新（state_version 递增、当前相处状态改写），再看后续轮次。
    store.state.entity = {
      ...store.state.entity,
      current_state: '合成当前状态：用户已经整理完书架，开始准备给蓝莓换盆。',
      state_version: 3,
      updated_at: new Date(NOW + 6 * MINUTE).toISOString(),
    }
    await store.saveState()
    addRound('T5 无召回（连续性更新后）', NOW + 6 * MINUTE, null)
    addRound(
      'T6 召回「蓝莓」（连续性更新后）',
      NOW + 7 * MINUTE,
      syntheticRecall(store.get('syn-hot-1'), '蓝莓', NOW + 7 * MINUTE),
    )

    const stableTexts = samples.slice(0, 5).map((sample) => sample.text)
    const allTexts = samples.map((sample) => sample.text)
    const reportStable = auditInjectionCache(samples.slice(0, 5), { estimateTokens })
    const reportVersionOnly = auditInjectionCache([samples[0], samples[5]], { estimateTokens })
    const reportAll = auditInjectionCache(samples, { estimateTokens })

    console.log(
      `\n预算：pinned=${config.budgets.pinnedTokens} / hot=${config.budgets.hotTokens} / ` +
        `recalled=${config.budgets.recalledTokens} / snapshot=${config.budgets.memorySnapshotTokens} tokens（estimated）`,
    )

    printAudit('报告 A：同一 store 状态不变（T0–T4：无召回 / 无召回 / 召回「蓝莓」/ 无召回 / 召回「书架」）', reportStable, stableTexts)
    printAudit('报告 B：仅版本号变化、内容不变（T0 与 T4v）', reportVersionOnly, [samples[0].text, samples[5].text])
    printAudit('报告 C：连续性更新后，全部 8 个轮次（T0–T6）', reportAll, allTexts)

    const stableRatios = reportStable.samples.map((sample) => sample.stableRatio)
    const minStableRatio = Math.min(...stableRatios)
    const maxStableRatio = Math.max(...stableRatios)
    const stableChars = reportStable.samples[0].stableChars
    const sharedHeading = reportStable.commonPrefix.slice(stableChars)
    const shrinking = reportStable.commonPrefixChars - reportAll.commonPrefixChars
    const driftFinding = reportAll.findings.find((finding) => finding.code === 'stable-section-drift')

    console.log('\n=== 结论 ===')
    console.log(
      `1) 状态不变（T0–T4）：稳定前缀 ${stableChars} 字符（约 ${reportStable.samples[0].stableTokens} tokens）跨轮一致；` +
        `字符级公共前缀 ${reportStable.commonPrefixChars} 字符 / 约 ${reportStable.commonPrefixTokens} tokens，占最短样本 ${percent(reportStable.commonPrefixRatio)}。` +
        `公共前缀比稳定前缀多出 ${sharedHeading.length} 字符（「${sharedHeading}」——「快照统计」段内共享的开头；其后的召回条数 / 用量随即分叉）。` +
        `稳定段占单个样本 ${percent(minStableRatio)}–${percent(maxStableRatio)}；易变段都在末尾=${reportStable.volatileAtEnd}。`,
    )
    console.log(
      `2) 仅版本号变化、内容不变（T0 与 T4v）：内容区稳定前缀一致=${reportVersionOnly.stablePrefixIntact}，` +
        `公共前缀 ${reportVersionOnly.commonPrefixChars} 字符 / 约 ${reportVersionOnly.commonPrefixTokens} tokens（延伸到「快照统计」段内）；` +
        `说明版本号不再提前截断内容区前缀。`,
    )
    console.log(
      `3) 连续性正文更新后（T0–T6）：公共前缀缩到 ${reportAll.commonPrefixChars} 字符 / 约 ${reportAll.commonPrefixTokens} tokens` +
        `（比状态不变时少 ${shrinking} 字符），在连续性内容的变化处开始分叉；稳定前缀一致=${reportAll.stablePrefixIntact}，易变段仍在末尾=${reportAll.volatileAtEnd}。`,
    )
    console.log(`4) 稳定性漂移定位：${driftFinding ? driftFinding.message : '未定位到具体稳定段'}`)
    console.log(
      '5) 解读：版本号 / 条数 / 预算用量已移入尾部「快照统计」段（紧邻召回之前）；数字变化只影响统计段，' +
        '内容区前缀保持稳定，召回段仍唯一且位于文本末尾。',
    )
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    console.log(`\n临时目录已清理：${dir}`)
  }
}

main().catch((error) => {
  console.error('cache-audit 失败：', error)
  process.exitCode = 1
})
