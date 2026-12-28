/**
 * 表达风格适配（语感记忆）测试：全部合成数据，不读真实归档、不访问网络。
 * 覆盖：过滤与统计、偏好建议/校验、注入段渲染与预算、画像存储、service 语义。
 *
 * 运行：node tests/style-profile.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  analyze,
  applyStyleFeedback,
  buildProfileFromArchiveText,
  clearStyleProfile,
  collectFromArchiveText,
  collectFromEntries,
  constraintsForPreferences,
  createStyleProfileService,
  eightLegIndex,
  estimateStyleTokens,
  gapOf,
  loadStyleProfile,
  mergePreferences,
  normalizePreferences,
  normalizeProfile,
  renderStyleSection,
  saveStyleProfile,
  shouldRefreshStyleProfile,
  styleProfilePath,
  suggestPreferences,
} from '../lib/style-profile.js'

const ISO = '2026-12-27T10:00:00.000Z'
let seq = 0
let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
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

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'style-profile-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function turn(speaker, text, extra = {}) {
  seq += 1
  return {
    kind: 'turn',
    session_id: 's-synthetic',
    seq,
    at: ISO,
    speaker,
    text,
    system_context: false,
    interrupted: false,
    tool_calls: [],
    ...extra,
  }
}

const SYNTHETIC_USER = [
  '下雨了，今天不想出门，点个外卖吧',
  '这个报错又是那个路径的问题，烦死了，你帮我看一眼？',
  '嗯，还行，先这样吧',
  '晚上吃啥呢，外卖都吃腻了',
  '我试试看，不行再说',
  '别搞那么复杂，直接告诉我在哪改就行',
  '哦对了，记得先备份一下',
  '哈哈哈这也行',
]
const SYNTHETIC_ASSISTANT = [
  '首先，建议你检查一下环境变量配置。其次，确认版本是否满足要求。最后，如果问题仍然存在，可以尝试重新安装依赖。',
  '总结一下：这个问题通常由以下原因导致。1. 缓存损坏。2. 权限不足。3. 网络问题。希望以上内容对你有所帮助！',
  '当然可以！作为AI助手，我很乐意帮你处理这个问题。让我们一步步来分析……',
  '值得注意的是，在正式环境中，需要注意以下几点：\n- 第一点：检查日志\n- 第二点：确认配置\n- 第三点：验证结果\n\n综上所述，建议按上述步骤排查。',
]

function syntheticArchiveText() {
  const lines = []
  for (let i = 0; i < SYNTHETIC_USER.length; i += 1) {
    lines.push(JSON.stringify(turn('user', SYNTHETIC_USER[i])))
    lines.push(JSON.stringify(turn('assistant', SYNTHETIC_ASSISTANT[i % SYNTHETIC_ASSISTANT.length])))
  }
  // 应被过滤的条目
  lines.push(JSON.stringify(turn('user', '<system-reminder>系统注入', { system_context: true })))
  lines.push(JSON.stringify(turn('assistant', '```js\nconst a = 1\n```')))
  lines.push(JSON.stringify(turn('assistant', '', { tool_calls: ['read'] })))
  lines.push(JSON.stringify({ kind: 'memory_card', summary: '不该被统计' }))
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
console.log('过滤与统计')
// ---------------------------------------------------------------------------

await test('过滤：系统注入、代码块、超长用户消息、中断助手、空助手、非 turn 都不进入统计', async () => {
  const entries = [
    turn('user', '普通用户发言'),
    turn('user', '<system-reminder>系统注入', { system_context: true }),
    turn('user', '```js\nconst a = 1\n```'),
    turn('user', 'x'.repeat(2001)),
    turn('assistant', '好的', { interrupted: true }),
    turn('assistant', '', { tool_calls: ['read'] }),
    turn('assistant', '正常助手回复'),
    { kind: 'memory_card', summary: '不该被统计' },
  ]
  const collected = collectFromEntries(entries)
  assert.equal(collected.filters.user.kept, 1)
  assert.equal(collected.filters.user.excludedSystem, 1)
  assert.equal(collected.filters.user.excludedCode, 1)
  assert.equal(collected.filters.user.excludedLong, 1)
  assert.equal(collected.filters.assistant.kept, 1)
  assert.equal(collected.filters.assistant.excludedEmpty, 1)
  assert.equal(collected.filters.assistant.excludedInterrupted, 1)
  assert.equal(collected.filters.nonTurn, 1)
})

await test('统计：合成样例里用户更口语、助手更八股，指标方向正确', async () => {
  const user = analyze(SYNTHETIC_USER)
  const assistant = analyze(SYNTHETIC_ASSISTANT)
  assert.ok(user.avgChars < assistant.avgChars)
  assert.ok(user.listLineRate < assistant.listLineRate)
  assert.ok(assistant.per1000.cliche > user.per1000.cliche)
  assert.ok(eightLegIndex(assistant) > eightLegIndex(user))
  const gaps = gapOf(user, assistant)
  assert.ok(gaps.listLineGap > 0)
  assert.ok(gaps.clicheGap > 0)
  assert.equal(gaps.eightLegUser, eightLegIndex(user))
  assert.equal(analyze([]), null)
})

await test('坏行只计数不崩溃；空行跳过', async () => {
  const text = `{"kind":"turn","speaker":"user","text":"你好"}\nnot-json\n\n`
  const collected = collectFromArchiveText(text)
  assert.equal(collected.filters.badLines, 1)
  assert.equal(collected.userTexts.length, 1)
})

// ---------------------------------------------------------------------------
console.log('偏好旋钮')
// ---------------------------------------------------------------------------

await test('suggestPreferences：列表/标题/加粗/长度/套话/emoji/口语度的建议按阈值触发', async () => {
  const user = analyze(SYNTHETIC_USER)
  const assistant = analyze(SYNTHETIC_ASSISTANT)
  const patch = suggestPreferences(user, assistant)
  assert.equal(patch.lists, 'avoid')
  assert.equal(patch.emoji, 'low')
  assert.equal(patch.colloquial, 'high')
  assert.deepEqual(patch.bannedPhrases, ['首先', '其次', '总的来说', '综上', '希望以上'])

  const rich = {
    user: { listLineRate: 2, medianChars: 30, per1000: { emoji: 20, modal: 2, cliche: 0.1 }, msgRates: { hasHeading: 0, hasBold: 0 } },
    assistant: { listLineRate: 30, medianChars: 300, per1000: { cliche: 12 }, msgRates: { hasHeading: 20, hasBold: 30 } },
  }
  const p2 = suggestPreferences(rich.user, rich.assistant)
  assert.equal(p2.headings, 'avoid')
  assert.equal(p2.bold, 'avoid')
  assert.equal(p2.replyLength, 'short')
  assert.equal(p2.emoji, 'normal')
  assert.equal(p2.colloquial, undefined, '用户语气词少时不应自动建议 colloquial=low（以免压低人格表达）')
})

await test('mergePreferences：非法枚举与未知键被忽略，bannedPhrases 去重截断，notes 截断', async () => {
  const base = normalizePreferences({ lists: 'avoid', emoji: 'off' })
  const merged = mergePreferences(base, {
    lists: 'bogus',
    emoji: 'normal',
    unknownKey: 'x',
    bannedPhrases: ['  首先 ', '首先', '', 'x'.repeat(60)],
    notes: ' n '.repeat(400),
  })
  assert.equal(merged.lists, 'avoid', '非法枚举应保留旧值')
  assert.equal(merged.emoji, 'normal')
  assert.equal(Object.hasOwn(merged, 'unknownKey'), false)
  assert.deepEqual(merged.bannedPhrases, ['首先', 'x'.repeat(40)])
  assert.equal(merged.notes.length, 200)
  assert.deepEqual(normalizePreferences({}), {
    replyLength: 'auto',
    lists: 'neutral',
    headings: 'allow',
    bold: 'allow',
    emoji: 'low',
    colloquial: 'medium',
    sceneMode: 'auto',
    bannedPhrases: [],
    notes: '',
  })
})

await test('constraintsForPreferences：按偏好生成约束行', async () => {
  const lines = constraintsForPreferences({
    replyLength: 'short',
    lists: 'avoid',
    headings: 'avoid',
    bold: 'avoid',
    emoji: 'off',
    colloquial: 'high',
    bannedPhrases: ['首先'],
    notes: '别太啰嗦',
  })
  assert.ok(lines.some((l) => l.includes('先给结论')))
  assert.ok(lines.some((l) => l.includes('少用列表')))
  assert.ok(lines.some((l) => l.includes('少用小标题')))
  assert.ok(lines.some((l) => l.includes('少用加粗')))
  assert.ok(lines.some((l) => l.includes('不用 emoji')))
  assert.ok(lines.some((l) => l.includes('口语语气词')))
  assert.ok(lines.some((l) => l.includes('首先')))
  assert.ok(lines.some((l) => l.includes('别太啰嗦')))
})

// ---------------------------------------------------------------------------
console.log('注入段渲染与预算')
// ---------------------------------------------------------------------------

const READY_PROFILE = {
  samples: { userMessages: 10, assistantMessages: 10 },
  preferences: normalizePreferences({ lists: 'avoid', emoji: 'low', replyLength: 'short', bold: 'avoid' }),
}

await test('默认关闭时不渲染；样本不足不渲染；profile 为空不渲染', async () => {
  assert.equal(renderStyleSection(READY_PROFILE, {}).text, '')
  assert.equal(renderStyleSection(READY_PROFILE, { enabled: false }).text, '')
  assert.equal(renderStyleSection(READY_PROFILE, { enabled: true, minSamples: 50 }).text, '')
  assert.equal(renderStyleSection(null, { enabled: true, minSamples: 0 }).text, '')
  assert.equal(renderStyleSection({ samples: { userMessages: 1, assistantMessages: 1 }, preferences: {} }, { enabled: true, minSamples: 2 }).text, '')
})

await test('启用且样本达标时渲染风格段：含约束行与人格保护尾行，token 不超预算', async () => {
  const result = renderStyleSection(READY_PROFILE, { enabled: true, minSamples: 10, maxTokens: 240 })
  assert.ok(result.text.startsWith('【表达风格'))
  assert.ok(result.text.includes('少用列表'))
  assert.ok(result.text.includes('少用或不用 emoji'))
  assert.ok(result.text.includes('先给结论'))
  assert.ok(result.text.includes('少用加粗'))
  assert.ok(result.text.includes('场景规则'), '有格式约束时应带上技术/任务场景例外')
  assert.ok(result.text.includes('排错') && result.text.includes('步骤说明'))
  assert.ok(result.text.includes('称呼与人格保持现状'))
  assert.equal(result.tokens, estimateStyleTokens(result.text))
  assert.ok(result.tokens <= 240)
})

await test('预算截断：maxTokens 小时不超预算，至少保留标题与人格保护行', async () => {
  const heavy = {
    samples: { userMessages: 10, assistantMessages: 10 },
    preferences: normalizePreferences({
      replyLength: 'short',
      lists: 'avoid',
      headings: 'avoid',
      bold: 'avoid',
      emoji: 'off',
      colloquial: 'high',
      bannedPhrases: Array.from({ length: 20 }, (_, i) => `套话${i}号`),
      notes: '补充说明'.repeat(20),
    }),
  }
  const result = renderStyleSection(heavy, { enabled: true, minSamples: 10, maxTokens: 60 })
  assert.ok(result.tokens <= 60, `实际 ${result.tokens}`)
  assert.ok(result.text.includes('【表达风格'))
  assert.ok(result.text.includes('称呼与人格保持现状'))
  assert.ok(!result.text.includes('套话19号'), '放不下的约束行应被丢弃')
  assert.equal(renderStyleSection(heavy, { enabled: true, minSamples: 10, maxTokens: 60 }).text, result.text)
})

await test('场景规则：有格式约束时出现，偏好全 allow 时不出现', async () => {
  const constrained = {
    samples: { userMessages: 10, assistantMessages: 10 },
    preferences: normalizePreferences({ lists: 'avoid' }),
  }
  const withRule = renderStyleSection(constrained, { enabled: true, minSamples: 10 })
  assert.ok(withRule.text.includes('场景规则'))
  assert.ok(withRule.text.includes('技术/任务型内容'))

  const allowed = {
    samples: { userMessages: 10, assistantMessages: 10 },
    preferences: normalizePreferences({ lists: 'allow', headings: 'allow', bold: 'allow', emoji: 'normal', colloquial: 'medium' }),
  }
  const withoutRule = renderStyleSection(allowed, { enabled: true, minSamples: 10 })
  assert.equal(withoutRule.text.includes('场景规则'), false, '偏好已全部允许格式时不需要场景例外')
  assert.ok(withoutRule.tokens <= 240)
})

await test('显式场景覆盖：chat 强制闲聊少格式，task 放宽格式约束（其余偏好仍生效）', async () => {
  const samples = { userMessages: 10, assistantMessages: 10 }
  const chat = renderStyleSection(
    { samples, preferences: normalizePreferences({ lists: 'avoid', headings: 'avoid', bold: 'avoid', sceneMode: 'chat' }) },
    { enabled: true, minSamples: 10 },
  )
  assert.ok(chat.text.includes('当前按闲聊场景'))
  assert.ok(chat.text.includes('少用列表'))
  assert.ok(!chat.text.includes('技术/任务型内容'), 'chat 模式不提供技术场景的格式例外')

  const task = renderStyleSection(
    { samples, preferences: normalizePreferences({ lists: 'avoid', headings: 'avoid', bold: 'avoid', emoji: 'low', sceneMode: 'task' }) },
    { enabled: true, minSamples: 10 },
  )
  assert.ok(task.text.includes('当前按技术/任务场景'))
  assert.ok(!task.text.includes('少用列表'), 'task 模式放宽列表约束')
  assert.ok(!task.text.includes('少用加粗'), 'task 模式放宽加粗约束')
  assert.ok(task.text.includes('少用或不用 emoji'), '非格式偏好仍然生效')
  assert.ok(task.tokens <= 240)
})

await test('shouldRefreshStyleProfile：启用+已有画像，条数到阈值或画像过期才重算', async () => {
  const t0 = Date.parse(ISO)
  const fresh = { updatedAt: ISO, samples: { userMessages: 1, assistantMessages: 1 } }
  const cfg = { enabled: true, rebuildEveryTurns: 50, refreshIntervalHours: 24 }
  assert.equal(shouldRefreshStyleProfile(null, cfg, { turnsSinceRebuild: 100, now: t0 }), false, '无画像（如 clear 后）不自动重建')
  assert.equal(shouldRefreshStyleProfile(fresh, { ...cfg, enabled: false }, { turnsSinceRebuild: 100, now: t0 }), false)
  assert.equal(shouldRefreshStyleProfile(fresh, cfg, { turnsSinceRebuild: 49, now: t0 }), false)
  assert.equal(shouldRefreshStyleProfile(fresh, cfg, { turnsSinceRebuild: 50, now: t0 }), true)
  assert.equal(shouldRefreshStyleProfile(fresh, cfg, { turnsSinceRebuild: 0, now: t0 + 23 * 3600 * 1000 }), false)
  assert.equal(shouldRefreshStyleProfile(fresh, cfg, { turnsSinceRebuild: 0, now: t0 + 24 * 3600 * 1000 }), true)
  assert.equal(
    shouldRefreshStyleProfile(fresh, { ...cfg, rebuildEveryTurns: 0, refreshIntervalHours: 0 }, { turnsSinceRebuild: 999, now: t0 + 100 * 3600 * 1000 }),
    false,
    '两个触发都关闭时不重算',
  )
})

// ---------------------------------------------------------------------------
console.log('画像存储与构建')
// ---------------------------------------------------------------------------

await test('load/save/clear：roundtrip、损坏文件返回 null、原子写不留临时文件', async () => {
  await withTempDir(async (dir) => {
    assert.equal(await loadStyleProfile(dir), null)
    const profile = {
      samples: { userMessages: 3, assistantMessages: 2 },
      preferences: normalizePreferences({ lists: 'avoid' }),
      origin: 'stats',
    }
    const target = await saveStyleProfile(dir, profile)
    assert.equal(target, styleProfilePath(dir))
    const names = await readdir(dir)
    assert.equal(names.some((n) => n.includes('.tmp-')), false)
    const loaded = await loadStyleProfile(dir)
    assert.equal(loaded.samples.userMessages, 3)
    assert.equal(loaded.preferences.lists, 'avoid')
    assert.equal(loaded.version, 1)

    await writeFile(styleProfilePath(dir), 'not-json', 'utf8')
    assert.equal(await loadStyleProfile(dir), null)

    await saveStyleProfile(dir, profile)
    await clearStyleProfile(dir)
    assert.equal(await loadStyleProfile(dir), null)
    assert.equal(normalizeProfile(null), null)
    assert.equal(normalizeProfile([]), null)
  })
})

await test('normalizeProfile：非法字段回退默认，suggested/fewShots 保留结构', async () => {
  const normalized = normalizeProfile({
    samples: { userMessages: 2.4, assistantMessages: -1 },
    preferences: { lists: 'bogus', emoji: 'off' },
    suggested: { lists: 'avoid' },
    fewShots: [{ text: 'x' }],
    origin: 'manual',
  })
  assert.equal(normalized.samples.userMessages, 2)
  assert.equal(normalized.samples.assistantMessages, 0)
  assert.equal(normalized.preferences.lists, 'neutral')
  assert.equal(normalized.preferences.emoji, 'off')
  assert.equal(normalized.suggested.lists, 'avoid')
  assert.equal(normalized.fewShots.length, 1)
  assert.equal(normalized.origin, 'manual')
})

await test('buildProfileFromArchiveText：统计样本、建议偏好、隐私（画像不含原文）', async () => {
  const raw = [
    ...syntheticArchiveText().split('\n'),
    JSON.stringify(turn('user', '这是一句私密合成原文 XYZ 不应进入画像')),
  ].join('\n')
  const built = buildProfileFromArchiveText(raw, { now: Date.parse(ISO) })
  assert.equal(built.profile.samples.userMessages, 9)
  // 助手侧口径只排除 interrupted / 空文本 / >6000 字符，含代码块仍计入（与用户侧不同）。
  assert.equal(built.profile.samples.assistantMessages, 9)
  assert.equal(built.profile.suggested.lists, 'avoid')
  assert.equal(built.profile.preferences.lists, 'avoid', '首次构建应使用统计建议')
  assert.ok(built.profile.gap.listLineGap > 0)
  assert.equal(typeof built.profile.eightLeg.assistant, 'number')
  assert.equal(JSON.stringify(built.profile).includes('私密合成原文 XYZ'), false)
})

await test('buildProfileFromArchiveText：已有偏好默认保留；reset 时用建议覆盖', async () => {
  const raw = syntheticArchiveText()
  const existing = {
    preferences: normalizePreferences({ lists: 'allow', notes: '用户手动设置' }),
    origin: 'manual',
    fewShots: [{ text: '示例' }],
  }
  const kept = buildProfileFromArchiveText(raw, { existing, now: Date.parse(ISO) })
  assert.equal(kept.profile.preferences.lists, 'allow')
  assert.equal(kept.profile.preferences.notes, '用户手动设置')
  assert.equal(kept.profile.suggested.lists, 'avoid')
  assert.equal(kept.profile.fewShots.length, 1)
  assert.equal(kept.profile.origin, 'manual')

  const reset = buildProfileFromArchiveText(raw, { existing, keepPreferences: false, now: Date.parse(ISO) })
  assert.equal(reset.profile.preferences.lists, 'avoid')
  assert.equal(reset.profile.preferences.notes, '')
  assert.equal(reset.profile.origin, 'stats')
})

await test('buildProfileFromArchiveText：未手动设置过（origin=stats）的旧建议会被新统计建议替换', async () => {
  const raw = syntheticArchiveText()
  const existing = {
    preferences: normalizePreferences({ lists: 'allow', emoji: 'off' }),
    origin: 'stats',
  }
  const rebuilt = buildProfileFromArchiveText(raw, { existing, now: Date.parse(ISO) })
  assert.equal(rebuilt.profile.origin, 'stats')
  assert.equal(rebuilt.profile.preferences.lists, 'avoid', '未手动设置过的偏好应跟随新建议，而不是固化第一次的值')
  assert.equal(rebuilt.profile.preferences.emoji, 'low')
})

// ---------------------------------------------------------------------------
console.log('service 语义')
// ---------------------------------------------------------------------------

await test('service：默认关闭不渲染；rebuild/set/clear 行为与持久化一致', async () => {
  await withTempDir(async (dir) => {
    const archivePath = path.join(dir, 'archive.jsonl')
    await writeFile(archivePath, syntheticArchiveText(), 'utf8')
    const service = createStyleProfileService({
      dataDir: dir,
      archivePath,
      config: { enabled: true, minSamples: 2, maxTokens: 240 },
    })
    await service.load()
    const before = service.show()
    assert.equal(before.ok, true)
    assert.equal(before.enabled, true)
    assert.equal(before.section, '')
    assert.equal(before.sectionTokens, 0)
    assert.equal(Object.hasOwn(before, 'profile'), false, '无画像时省略 profile 字段而不是 null')

    const rebuilt = await service.rebuild()
    assert.equal(rebuilt.ok, true)
    assert.equal(rebuilt.rebuilt, true)
    assert.equal(rebuilt.profile.samples.userMessages, 8)
    assert.equal(rebuilt.profile.origin, 'stats')
    assert.ok(rebuilt.section.includes('少用列表'))
    assert.ok(rebuilt.sectionTokens > 0 && rebuilt.sectionTokens <= 240)
    assert.ok((await readFile(styleProfilePath(dir), 'utf8')).includes('"samples"'))

    const set = await service.set({ lists: 'allow', notes: '短一点' })
    assert.equal(set.ok, true)
    assert.equal(set.preferencesChanged, true)
    assert.equal(set.profile.preferences.lists, 'allow')
    assert.equal(set.profile.preferences.notes, '短一点')
    assert.equal(set.section.includes('少用列表'), false)
    assert.equal(set.profile.origin, 'manual')

    const same = await service.set({ lists: 'allow', notes: '短一点' })
    assert.equal(same.preferencesChanged, false)

    const keptAfterManual = await service.rebuild()
    assert.equal(keptAfterManual.profile.preferences.lists, 'allow', '手动设置过的偏好应保留')
    assert.equal(keptAfterManual.profile.preferences.notes, '短一点')
    assert.equal(keptAfterManual.profile.origin, 'manual')

    const reset = await service.rebuild({ resetPreferences: true })
    assert.equal(reset.profile.preferences.lists, 'avoid')
    assert.equal(reset.profile.preferences.notes, '')
    assert.equal(reset.profile.origin, 'stats')

    const cleared = await service.clear()
    assert.deepEqual(cleared, { ok: true, cleared: true })
    assert.equal(service.current(), null)
    assert.equal(Object.hasOwn(service.show(), 'profile'), false)
  })
})

await test('service：enabled=false 时 rebuild 成功但 section 为空；set 可先于 rebuild 保存偏好', async () => {
  await withTempDir(async (dir) => {
    const archivePath = path.join(dir, 'archive.jsonl')
    await writeFile(archivePath, syntheticArchiveText(), 'utf8')
    const service = createStyleProfileService({ dataDir: dir, archivePath, config: { enabled: false, minSamples: 0 } })
    await service.load()
    const set = await service.set({ lists: 'avoid' })
    assert.equal(set.preferencesChanged, true)
    assert.equal(set.profile.samples.userMessages, 0)
    const rebuilt = await service.rebuild()
    assert.equal(rebuilt.section, '')
    assert.equal(rebuilt.profile.preferences.lists, 'avoid', 'rebuild 默认保留既有偏好')
    assert.equal(service.show().enabled, false)
  })
})

await test('service：归档文件不存在时 rebuild 得到空样本画像（不抛错）', async () => {
  await withTempDir(async (dir) => {
    const service = createStyleProfileService({
      dataDir: dir,
      archivePath: path.join(dir, 'missing.jsonl'),
      config: { enabled: true, minSamples: 0 },
    })
    await service.load()
    const rebuilt = await service.rebuild()
    assert.equal(rebuilt.ok, true)
    assert.equal(rebuilt.profile.samples.userMessages, 0)
    assert.equal(rebuilt.section, '')
  })
})

await test('applyStyleFeedback：风格反馈一步微调对应偏好，ok 不改动；已到位则不再变化', async () => {
  assert.equal(applyStyleFeedback({}, 'ok').changed, false)
  assert.deepEqual(applyStyleFeedback({ colloquial: 'low' }, 'too_official'), {
    preferences: normalizePreferences({ colloquial: 'medium' }),
    changed: true,
  })
  assert.equal(applyStyleFeedback({ colloquial: 'medium' }, 'too_official').preferences.colloquial, 'high')
  assert.equal(applyStyleFeedback({ colloquial: 'high' }, 'too_official').changed, false)
  assert.equal(applyStyleFeedback({ replyLength: 'auto' }, 'too_long').preferences.replyLength, 'short')
  assert.equal(applyStyleFeedback({ lists: 'allow' }, 'too_many_lists').preferences.lists, 'avoid')
  assert.equal(applyStyleFeedback({ emoji: 'normal' }, 'too_many_emoji').preferences.emoji, 'low')
  assert.equal(applyStyleFeedback({ emoji: 'low' }, 'too_many_emoji').preferences.emoji, 'off')
  assert.equal(applyStyleFeedback({ emoji: 'off' }, 'too_many_emoji').changed, false)
})

await test('service.feedback：记录反馈、微调偏好、持久化；rebuild 保留 feedback 偏好与反馈历史', async () => {
  await withTempDir(async (dir) => {
    const archivePath = path.join(dir, 'archive.jsonl')
    await writeFile(archivePath, syntheticArchiveText(), 'utf8')
    const service = createStyleProfileService({ dataDir: dir, archivePath, config: { enabled: true, minSamples: 2, maxTokens: 240 } })
    await service.load()
    await service.rebuild()
    await service.set({ emoji: 'normal', colloquial: 'low', lists: 'allow', replyLength: 'long' })
    const fb = await service.feedback('too_official', '太官方了')
    assert.equal(fb.ok, true)
    assert.equal(fb.verdict, 'too_official')
    assert.equal(fb.preferencesChanged, true)
    assert.equal(fb.profile.preferences.colloquial, 'medium')
    assert.equal(fb.profile.preferences.lists, 'allow')
    assert.equal(fb.profile.origin, 'feedback')
    assert.equal(fb.profile.feedback.length, 1)
    assert.equal(fb.profile.feedback[0].verdict, 'too_official')
    assert.equal(fb.profile.feedback[0].note, '太官方了')

    const reloaded = await loadStyleProfile(dir)
    assert.equal(reloaded.preferences.colloquial, 'medium')
    assert.equal(reloaded.feedback.length, 1)

    const rebuilt = await service.rebuild()
    assert.equal(rebuilt.profile.origin, 'feedback', 'feedback 来源的偏好应被 rebuild 保留')
    assert.equal(rebuilt.profile.preferences.colloquial, 'medium')
    assert.equal(rebuilt.profile.preferences.lists, 'allow')
    assert.equal(rebuilt.profile.feedback.length, 1, 'rebuild 应保留反馈历史')

    const ok = await service.feedback('ok')
    assert.equal(ok.preferencesChanged, false)
    assert.equal(ok.profile.feedback.length, 2)
    await assert.rejects(() => service.feedback('nope'), /不支持的风格反馈/)
  })
})

await test('service.addExample / removeExample：最多 3 条、≤80 字、渲染进风格段、持久化；rebuild 保留', async () => {
  await withTempDir(async (dir) => {
    const archivePath = path.join(dir, 'archive.jsonl')
    await writeFile(archivePath, syntheticArchiveText(), 'utf8')
    const service = createStyleProfileService({ dataDir: dir, archivePath, config: { enabled: true, minSamples: 2, maxTokens: 240 } })
    await service.load()
    await service.rebuild()
    const added = await service.addExample('先给结论，细节按需展开，这样就挺好', '用户说「对，就这样」')
    assert.equal(added.ok, true)
    assert.equal(typeof added.example.id, 'string')
    assert.equal(added.profile.fewShots.length, 1)
    assert.equal(added.profile.fewShots[0].source, '用户说「对，就这样」')
    assert.ok(added.section.includes('表达示例（用户认可）'))
    assert.ok(added.section.includes('这样就挺好'))
    assert.ok(added.sectionTokens <= 240)

    const long = await service.addExample('这'.repeat(120))
    assert.equal(long.example.text.length, 80, '超过 80 字应截断')
    await service.addExample('第三条示例')
    await assert.rejects(() => service.addExample('第四条'), (error) => error.code === 'too_many_examples')
    await assert.rejects(() => service.addExample('   '), (error) => error.code === 'invalid_example')

    const reloaded = await loadStyleProfile(dir)
    assert.equal(reloaded.fewShots.length, 3)
    assert.equal(reloaded.fewShots[1].text.length, 80)

    const removed = await service.removeExample(added.example.id)
    assert.equal(removed.ok, true)
    assert.equal(removed.exampleRemoved, true)
    assert.equal(removed.profile.fewShots.length, 2)
    await assert.rejects(() => service.removeExample('nope'), (error) => error.code === 'not_found')

    const rebuilt = await service.rebuild()
    assert.equal(rebuilt.profile.fewShots.length, 2, 'rebuild 保留认可示例')
    assert.ok(rebuilt.section.includes('表达示例（用户认可）'))
    assert.ok(rebuilt.sectionTokens <= 240)
  })
})

console.log('')
console.log(`style-profile 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
  process.exitCode = 1
}
