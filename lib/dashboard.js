/**
 * 只读管理看板：一次汇总记忆卡、预算、归档索引/向量、表达风格画像、反馈统计与体检结论。
 *
 * 纯只读：不写盘、不改记录、不调用模型；`memory_dashboard` 工具与外部脚本共用这一份聚合逻辑。
 * 输出结构尽量紧凑：Top 卡片只带必要字段与摘要（本地工具结果，方便直接展示）。
 */
import { formatCheckup, runCheckup } from './checkup.js'
import { buildSnapshot } from './engine.js'
import { readAudit } from './audit.js'

function pct(n, total) {
  return total > 0 ? Number((n / total).toFixed(2)) : 0
}

export async function buildDashboard({ store, config, archiveIndex, vectorIndex, style, now = Date.now() } = {}) {
  const generatedAt = new Date(now).toISOString()
  const records = Array.isArray(store?.list?.()) ? store.list().filter((record) => record && typeof record === 'object') : []
  const valid = records.filter((record) => record.status === 'valid')
  const isPinned = (record) => record.pinned === true || record.tier === 'pinned'
  const pinned = valid.filter(isPinned)
  const hot = valid.filter((record) => !isPinned(record) && record.tier === 'hot')
  const cold = valid.filter((record) => !isPinned(record) && record.tier === 'cold')
  const other = valid.length - pinned.length - hot.length - cold.length
  const byType = {}
  for (const record of valid) {
    const type = typeof record.memory_type === 'string' && record.memory_type ? record.memory_type : 'semantic'
    byType[type] = (byType[type] ?? 0) + 1
  }
  const confidencePresent = valid.filter((record) => typeof record.confidence === 'number').length
  const importancePresent = valid.filter((record) => typeof record.importance === 'number').length
  const feedbackTotals = { recordsWithFeedback: 0, total: 0, ok: 0, wrong: 0, forgot: 0 }
  for (const record of records) {
    const stats = record?.extensions?.feedback
    if (!stats || typeof stats !== 'object') continue
    feedbackTotals.recordsWithFeedback += 1
    for (const key of ['ok', 'wrong', 'forgot']) {
      const n = Number(stats[key]) || 0
      feedbackTotals[key] += n
      feedbackTotals.total += n
    }
  }
  const top = [...valid]
    .sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0) || String(b.last_user_mention_at ?? '').localeCompare(String(a.last_user_mention_at ?? '')))
    .slice(0, 8)
    .map((record) => ({
      id: record.id,
      summary: record.summary ?? '',
      tier: isPinned(record) ? 'pinned' : record.tier ?? 'hot',
      memoryType: record.memory_type ?? null,
      topic: record.topic_id ?? null,
      heat: typeof record.heat === 'number' ? record.heat : null,
      ...(typeof record.confidence === 'number' ? { confidence: record.confidence } : {}),
      ...(typeof record.importance === 'number' ? { importance: record.importance } : {}),
      lastMention: record.last_user_mention_at ?? null,
    }))

  let budget = null
  try {
    const snapshot = buildSnapshot(store, config, now)
    budget = {
      snapshotTokens: snapshot.tokens.pinned + snapshot.tokens.hot,
      snapshotBudget: snapshot.tokens.budgets.snapshot,
      pinnedTokens: snapshot.tokens.pinned,
      pinnedBudget: snapshot.tokens.budgets.pinned,
      hotTokens: snapshot.tokens.hot,
      hotBudget: snapshot.tokens.budgets.hot,
      continuityTokens: snapshot.tokens.continuity,
      recalledBudget: snapshot.tokens.budgets.recalled,
      pinnedUsed: snapshot.pinned.length,
      hotUsed: snapshot.hot.length,
      maxPinnedItems: config?.selection?.maxPinnedItems ?? null,
      maxHotItemsPerRequest: config?.selection?.maxHotItemsPerRequest ?? null,
    }
  } catch {
    budget = null
  }

  const cards = {
    total: records.length,
    valid: valid.length,
    pinned: pinned.length,
    hot: hot.length,
    cold: cold.length,
    other,
    superseded: records.filter((record) => record.status === 'superseded').length,
    byType,
    scores: {
      confidence: { present: confidencePresent, coverage: pct(confidencePresent, valid.length) },
      importance: { present: importancePresent, coverage: pct(importancePresent, valid.length) },
    },
    feedback: feedbackTotals,
    top,
  }

  let file = null
  try {
    const stats = await store.archiveStats()
    file = {
      entries: stats.entries,
      turns: stats.turns,
      memoryCards: stats.memoryCards,
      sessions: stats.sessions,
      bytes: stats.bytes,
      first: stats.first,
      last: stats.last,
    }
  } catch {
    file = null
  }
  let index = null
  if (archiveIndex && typeof archiveIndex.stats === 'function') {
    try {
      if (typeof archiveIndex.ensureFresh === 'function') await archiveIndex.ensureFresh(store)
      index = archiveIndex.stats()
    } catch {
      index = null
    }
  }
  let vector = null
  if (vectorIndex) {
    try {
      if (typeof vectorIndex.load === 'function') await vectorIndex.load()
      vector = typeof vectorIndex.stats === 'function' ? vectorIndex.stats() : null
    } catch {
      vector = null
    }
  }
  const archive = { file, index, ...(vector ? { vector } : {}) }

  let styleProfile = null
  if (style && typeof style.show === 'function') {
    try {
      const view = style.show()
      const profile = view.profile ?? null
      const feedback = Array.isArray(profile?.feedback) ? profile.feedback : []
      styleProfile = {
        enabled: view.enabled === true,
        sectionTokens: view.sectionTokens ?? 0,
        samples: profile?.samples ?? null,
        preferences: profile?.preferences ?? null,
        fewShots: Array.isArray(profile?.fewShots) ? profile.fewShots.length : 0,
        feedbackCount: feedback.length,
        lastFeedback: feedback.length > 0 ? feedback[feedback.length - 1] : null,
        updatedAt: profile?.updatedAt ?? null,
        minSamples: view.config?.minSamples ?? null,
        maxTokens: view.config?.maxTokens ?? null,
      }
    } catch {
      styleProfile = null
    }
  }

  let health = null
  try {
    const report = runCheckup(store, config, { now })
    health = {
      healthy: report?.healthy === true,
      issueCount: Number(report?.issueCount ?? report?.issues?.length ?? 0),
      issueCounts: report?.issueCounts ?? null,
      summary: report?.ok === true ? formatCheckup(report) : '',
    }
  } catch {
    health = null
  }

  let audit = null
  if (store && typeof store.dir === 'string' && store.dir.trim()) {
    try {
      const log = await readAudit(store.dir, { limit: 5, key: store.encryptionKey || null })
      audit = { total: log.total, recent: log.entries }
    } catch {
      audit = null
    }
  }

  const lines = []
  lines.push(`记忆看板（${generatedAt}）`)
  lines.push(
    `卡片：有效 ${cards.valid}（固定 ${cards.pinned} / 活跃 ${cards.hot} / 冷 ${cards.cold}）；类型 ${Object.entries(byType).map(([k, v]) => `${k} ${v}`).join(' / ') || '无'}；confidence 覆盖 ${Math.round(cards.scores.confidence.coverage * 100)}%、importance ${Math.round(cards.scores.importance.coverage * 100)}%`,
  )
  if (budget) {
    lines.push(
      `快照预算：${budget.snapshotTokens}/${budget.snapshotBudget} tokens（固定 ${budget.pinnedUsed}/${budget.maxPinnedItems} 条 ${budget.pinnedTokens}/${budget.pinnedBudget}；活跃 ${budget.hotUsed}/${budget.maxHotItemsPerRequest} 条 ${budget.hotTokens}/${budget.hotBudget}，含连续性 ${budget.continuityTokens}；临时召回预算 ${budget.recalledBudget}）`,
    )
  }
  const indexPart = index ? `索引 ${index.entries} 消息 / ${index.chunks} 块 / ${index.rounds} 轮` : '索引不可用'
  const vectorPart = archive.vector ? `向量 ${archive.vector.vectors} 条` : '向量未启用或未加载'
  lines.push(`归档：${file ? file.entries : '—'} 条；${indexPart}；${vectorPart}`)
  if (styleProfile) {
    const prefs = styleProfile.preferences
    const prefText = prefs
      ? `lists=${prefs.lists}/headings=${prefs.headings}/bold=${prefs.bold}/emoji=${prefs.emoji}/colloquial=${prefs.colloquial}/scene=${prefs.sceneMode ?? 'auto'}`
      : '无'
    lines.push(
      `表达风格：${styleProfile.enabled ? '已启用' : '未启用'}；段 ${styleProfile.sectionTokens} tokens；偏好 ${prefText}；示例 ${styleProfile.fewShots}；风格反馈 ${styleProfile.feedbackCount}`,
    )
  }
  lines.push(
    `反馈：卡片反馈 ${feedbackTotals.total} 条（ok ${feedbackTotals.ok} / wrong ${feedbackTotals.wrong} / forgot ${feedbackTotals.forgot}，覆盖 ${feedbackTotals.recordsWithFeedback} 张卡）`,
  )
  if (health) lines.push(`体检：${health.healthy ? 'healthy' : '需关注'}（问题 ${health.issueCount}）`)
  if (audit) {
    const last = audit.recent.length > 0 ? audit.recent[audit.recent.length - 1] : null
    lines.push(`审计：${audit.total} 条${last ? `（最近 ${last.action} @ ${last.at}）` : ''}`)
  }

  const out = { ok: true, generatedAt, cards, archive, summary: lines.join('\n') }
  if (budget) out.budget = budget
  if (styleProfile) out.style = styleProfile
  if (health) out.health = health
  if (audit) out.audit = audit
  return out
}
