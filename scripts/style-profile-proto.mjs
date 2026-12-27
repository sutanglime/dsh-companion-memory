#!/usr/bin/env node
/**
 * 表达风格适配原型（只读统计，不写任何数据）。
 *
 * 目的：验证「从归档学表达偏好」是否可量化——对比用户自己说话的特征与助手输出的特征，
 * 看差距在哪，并生成一段拟注入的「表达风格」草稿（≤240 tokens，仅示意，未接入注入）。
 *
 * 只读：不修改归档、记忆、向量缓存，也不访问网络。
 * 全合成样例（默认，可进 CI）：
 *   node scripts/style-profile-proto.mjs
 * 只读真实归档：
 *   node scripts/style-profile-proto.mjs --data-dir <dataDir>   （读 <dataDir>/archive.jsonl）
 *   node scripts/style-profile-proto.mjs --archive <archive.jsonl>
 * 机器可读：
 *   node scripts/style-profile-proto.mjs --json
 * 合成自检（断言失败退出码非 0）：
 *   node scripts/style-profile-proto.mjs --self-test
 *
 * 口径说明（详见 docs/STYLE-PROFILE.md）：
 * - 只统计 kind=turn 的对话；用户侧排除 system_context=true、含代码块、>2000 字符（粘贴/日志）；
 *   助手侧排除 interrupted、无文本（纯工具调用）与 >6000 字符。
 * - 套话词表 / 列表行 / 语气词 / emoji 都是启发式代理指标，不能当作「人感」的严格度量。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

import { estimateTokens } from '../lib/engine.js'

const MAX_USER_CHARS = 2000
const MAX_ASSISTANT_CHARS = 6000

/** 启发式「八股」词表（小写匹配）；只是代理指标，不是严格定义。 */
const CLICHE_ZH = [
  '总的来说',
  '综上所述',
  '总而言之',
  '总之',
  '值得注意的是',
  '需要注意的是',
  '值得一提的是',
  '不难看出',
  '由此可见',
  '换句话说',
  '简而言之',
  '首先',
  '其次',
  '最后',
  '作为ai',
  '作为一个人工智能',
  '希望对你有所帮助',
  '希望以上',
  '有什么我可以帮',
  '随时告诉我',
  '如果你愿意',
  '让我们',
  '我们可以',
  '此外',
  '另一方面',
]
const CLICHE_EN = /in conclusion|as an ai|hope this helps|feel free to/g
const EMOJI = /\p{Extended_Pictographic}/gu
const MODAL = /[啊呀吧啦嘛呢哦哈嘿诶欸嗯噢唉哇]/g

function countMatches(lower, words) {
  let n = 0
  for (const word of words) {
    let idx = 0
    while ((idx = lower.indexOf(word, idx)) !== -1) {
      n += 1
      idx += word.length
    }
  }
  return n
}

function sentencesOf(text) {
  return text
    .split(/[。！？!?\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function median(sorted) {
  if (sorted.length === 0) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid]
}

/** 对一组消息文本提取表达特征；空集合返回 null。 */
export function analyze(texts) {
  const list = texts.map((t) => String(t).trim()).filter(Boolean)
  const count = list.length
  if (count === 0) return null

  let totalChars = 0
  let totalSentences = 0
  let totalParagraphs = 0
  let totalLines = 0
  let listLines = 0
  let emoji = 0
  let modal = 0
  let cliche = 0
  let latinWords = 0
  const punct = { exclamation: 0, question: 0, tilde: 0, ellipsis: 0, dash: 0, comma: 0, fullStop: 0 }
  const msg = {
    hasEmoji: 0,
    hasListLine: 0,
    hasHeading: 0,
    hasCode: 0,
    hasBold: 0,
    hasQuestion: 0,
    latinMixed: 0,
  }
  const lengths = []

  for (const raw of list) {
    const text = raw
    const lower = text.toLowerCase()
    totalChars += text.length
    lengths.push(text.length)
    totalSentences += Math.max(1, sentencesOf(text).length)
    totalParagraphs += Math.max(1, text.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean).length)

    const lines = text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    totalLines += lines.length
    let ll = 0
    for (const line of lines) {
      if (/^([-*+]\s+|\d+[.)、]\s+)/.test(line)) ll += 1
    }
    listLines += ll
    if (ll > 0) msg.hasListLine += 1
    if (/^#{1,6}\s/m.test(text)) msg.hasHeading += 1
    if (text.includes('```')) msg.hasCode += 1
    if (/\*\*[^*\n]+\*\*/.test(text)) msg.hasBold += 1
    if (/[?？]/.test(text)) msg.hasQuestion += 1
    const lw = text.match(/[A-Za-z]{2,}/g) || []
    latinWords += lw.length
    if (lw.length > 0) msg.latinMixed += 1

    emoji += (text.match(EMOJI) || []).length
    if ((text.match(EMOJI) || []).length > 0) msg.hasEmoji += 1
    modal += (text.match(MODAL) || []).length
    cliche += countMatches(lower, CLICHE_ZH) + (lower.match(CLICHE_EN) || []).length

    punct.exclamation += (text.match(/[！!]/g) || []).length
    punct.question += (text.match(/[？?]/g) || []).length
    punct.tilde += (text.match(/[~～]/g) || []).length
    punct.ellipsis += (text.match(/…|\.{3}/g) || []).length
    punct.dash += (text.match(/—|--/g) || []).length
    punct.comma += (text.match(/[，,]/g) || []).length
    punct.fullStop += (text.match(/。/g) || []).length
  }

  const sorted = [...lengths].sort((a, b) => a - b)
  const per1000 = (n) => +((n / totalChars) * 1000).toFixed(1)
  const pct = (n) => +((n / count) * 100).toFixed(1)
  return {
    count,
    totalChars,
    avgChars: +(totalChars / count).toFixed(1),
    medianChars: median(sorted),
    p90Chars: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))],
    avgSentences: +(totalSentences / count).toFixed(1),
    sentenceAvgChars: +(totalChars / totalSentences).toFixed(1),
    avgParagraphs: +(totalParagraphs / count).toFixed(1),
    listLineRate: totalLines > 0 ? +((listLines / totalLines) * 100).toFixed(1) : 0,
    latinWordsPerMsg: +(latinWords / count).toFixed(1),
    clicheHits: cliche,
    per1000: {
      exclamation: per1000(punct.exclamation),
      question: per1000(punct.question),
      tilde: per1000(punct.tilde),
      ellipsis: per1000(punct.ellipsis),
      dash: per1000(punct.dash),
      comma: per1000(punct.comma),
      fullStop: per1000(punct.fullStop),
      emoji: per1000(emoji),
      modal: per1000(modal),
      cliche: per1000(cliche),
    },
    msgRates: {
      hasEmoji: pct(msg.hasEmoji),
      hasListLine: pct(msg.hasListLine),
      hasHeading: pct(msg.hasHeading),
      hasCode: pct(msg.hasCode),
      hasBold: pct(msg.hasBold),
      hasQuestion: pct(msg.hasQuestion),
      latinMixed: pct(msg.latinMixed),
    },
  }
}

/** 0–100 的启发式「八股指数」：套话密度 50 分 + 列表行占比 25 分 + 标题/加粗/破折号 25 分。 */
export function eightLegIndex(features) {
  if (!features) return null
  const cliche = Math.min(50, features.per1000.cliche * 5)
  const list = Math.min(25, features.listLineRate * 0.5)
  const fmt = Math.min(
    25,
    features.msgRates.hasHeading * 0.12 + features.msgRates.hasBold * 0.12 + Math.max(0, features.per1000.dash - 0.5) * 4,
  )
  return +(cliche + list + fmt).toFixed(1)
}

/** 对比用户与助手，产出差距指标与拟注入的风格约束草稿。 */
export function buildStyleProfile(user, assistant) {
  if (!user) return null
  const gaps = assistant
    ? {
        lengthRatioMedian: user.medianChars > 0 ? +(assistant.medianChars / user.medianChars).toFixed(2) : null,
        lengthRatioAvg: user.avgChars > 0 ? +(assistant.avgChars / user.avgChars).toFixed(2) : null,
        listLineGap: +(assistant.listLineRate - user.listLineRate).toFixed(1),
        clicheGap: +(assistant.per1000.cliche - user.per1000.cliche).toFixed(1),
        modalGap: +(assistant.per1000.modal - user.per1000.modal).toFixed(1),
        emojiGap: +(assistant.per1000.emoji - user.per1000.emoji).toFixed(1),
        exclamationGap: +(assistant.per1000.exclamation - user.per1000.exclamation).toFixed(1),
        eightLegUser: eightLegIndex(user),
        eightLegAssistant: eightLegIndex(assistant),
      }
    : null

  const constraints = []
  if (assistant) {
    // 只有助手明显比用户「更八股」时才给约束；用户自己爱用列表不直接推断他喜欢 AI 用列表。
    if (assistant.listLineRate >= 10 && assistant.listLineRate >= user.listLineRate * 2 + 5) {
      constraints.push('少用列表和标题：能用自然段说清就不列点。')
    }
    if (assistant.per1000.cliche >= 3 && assistant.per1000.cliche >= user.per1000.cliche * 2 + 1) {
      constraints.push('避免「首先/其次/总的来说/希望有帮助」这类套话，直接回答。')
    }
    if (assistant.medianChars >= 240 && assistant.medianChars >= user.medianChars * 4) {
      constraints.push('回复偏短：先给结论，少铺垫，细节按需展开。')
    }
    if (assistant.msgRates.hasBold >= 10 && assistant.msgRates.hasBold >= user.msgRates.hasBold * 2 + 5) {
      constraints.push('少用加粗和小标题，不要给每段起标签。')
    }
  }
  if (user.per1000.emoji <= 3) constraints.push('少用或不用 emoji。')
  else if (user.per1000.emoji >= 12) constraints.push('可以用少量 emoji 点缀。')
  if (user.per1000.modal >= 5 && user.medianChars <= 80) constraints.push('句子短一点，可以带少量口语语气词。')
  constraints.push('称呼与人格保持现状：本段只调表达方式，不覆盖人格与称呼偏好。')

  const section = `【表达风格（opt-in 草案，未启用）】\n${constraints.map((c) => `- ${c}`).join('\n')}`
  return { gaps, constraints, section, sectionTokens: estimateTokens(section) }
}

function emptyFilters() {
  return {
    lines: 0,
    badLines: 0,
    nonTurn: 0,
    user: { kept: 0, excludedSystem: 0, excludedEmpty: 0, excludedLong: 0, excludedCode: 0 },
    assistant: { kept: 0, excludedEmpty: 0, excludedInterrupted: 0, excludedLong: 0 },
  }
}

/** 从归档条目里筛出可统计的用户/助手文本（与加载文件解耦，便于合成自检）。 */
export function collectFromEntries(entries) {
  const filters = emptyFilters()
  const userTexts = []
  const assistantTexts = []
  for (const entry of entries) {
    filters.lines += 1
    if (!entry || entry.kind !== 'turn') {
      filters.nonTurn += 1
      continue
    }
    const text = typeof entry.text === 'string' ? entry.text.trim() : ''
    if (entry.speaker === 'user') {
      if (entry.system_context === true) filters.user.excludedSystem += 1
      else if (!text) filters.user.excludedEmpty += 1
      else if (text.length > MAX_USER_CHARS) filters.user.excludedLong += 1
      else if (text.includes('```')) filters.user.excludedCode += 1
      else {
        userTexts.push(text)
        filters.user.kept += 1
      }
    } else if (entry.speaker === 'assistant') {
      if (entry.interrupted === true) filters.assistant.excludedInterrupted += 1
      else if (!text) filters.assistant.excludedEmpty += 1
      else if (text.length > MAX_ASSISTANT_CHARS) filters.assistant.excludedLong += 1
      else {
        assistantTexts.push(text)
        filters.assistant.kept += 1
      }
    }
  }
  return { userTexts, assistantTexts, filters }
}

export function collectFromArchiveText(raw) {
  const entries = []
  const filters = emptyFilters()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      filters.badLines += 1
    }
  }
  const collected = collectFromEntries(entries)
  collected.filters.badLines += filters.badLines
  return collected
}

// ---------------------------------------------------------------------------
// 合成样例（CI 安全，不含真实语料）
// ---------------------------------------------------------------------------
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

function syntheticCases() {
  const user = analyze(SYNTHETIC_USER)
  const assistant = analyze(SYNTHETIC_ASSISTANT)
  const profile = buildStyleProfile(user, assistant)
  return { user, assistant, profile }
}

export function selfTest() {
  const user = analyze(SYNTHETIC_USER)
  const assistant = analyze(SYNTHETIC_ASSISTANT)
  assert.equal(user.count, SYNTHETIC_USER.length)
  assert.equal(assistant.count, SYNTHETIC_ASSISTANT.length)
  assert.ok(user.avgChars < assistant.avgChars, '合成样例：用户消息应比八股助手短')
  assert.ok(user.listLineRate < assistant.listLineRate, '合成样例：用户列表行占比应低于八股助手')
  assert.ok(assistant.per1000.cliche > user.per1000.cliche, '合成样例：助手套话密度应高于用户')
  assert.ok(eightLegIndex(assistant) > eightLegIndex(user), '合成样例：助手八股指数应高于用户')
  const profile = buildStyleProfile(user, assistant)
  assert.ok(profile && profile.constraints.length >= 3)
  assert.ok(profile.sectionTokens > 0 && profile.sectionTokens <= 240, `风格段 token 应在 240 内，实际 ${profile.sectionTokens}`)
  assert.ok(profile.constraints.some((c) => c.includes('少用列表')), '合成样例应给出少用列表的建议')

  // 过滤规则：系统注入、代码块、超长、中断、纯工具调用都不进入统计
  const entries = [
    { kind: 'turn', speaker: 'user', text: '普通用户发言', system_context: false },
    { kind: 'turn', speaker: 'user', text: '<system-reminder>系统注入', system_context: true },
    { kind: 'turn', speaker: 'user', text: '```js\nconst a = 1\n```', system_context: false },
    { kind: 'turn', speaker: 'user', text: 'x'.repeat(2001), system_context: false },
    { kind: 'turn', speaker: 'assistant', text: '好的', interrupted: true },
    { kind: 'turn', speaker: 'assistant', text: '', tool_calls: ['read'] },
    { kind: 'turn', speaker: 'assistant', text: '正常助手回复' },
    { kind: 'memory_card', summary: '不该被统计' },
  ]
  const collected = collectFromEntries(entries)
  assert.equal(collected.filters.user.kept, 1)
  assert.equal(collected.filters.user.excludedSystem, 1)
  assert.equal(collected.filters.user.excludedCode, 1)
  assert.equal(collected.filters.user.excludedLong, 1)
  assert.equal(collected.filters.assistant.kept, 1)
  assert.equal(collected.filters.assistant.excludedInterrupted, 1)
  assert.equal(collected.filters.assistant.excludedEmpty, 1)
  assert.equal(collected.filters.nonTurn, 1)

  // 非 JSON 坏行只计数、不崩
  const parsed = collectFromArchiveText('{"kind":"turn","speaker":"user","text":"你好"}\nnot-json\n')
  assert.equal(parsed.filters.badLines, 1)
  assert.equal(parsed.userTexts.length, 1)

  // 空集合
  assert.equal(analyze([]), null)
  return true
}

// ---------------------------------------------------------------------------
// 报告渲染
// ---------------------------------------------------------------------------
function fmt(n, digits = 1) {
  if (n === null || n === undefined) return '—'
  return typeof n === 'number' ? (Number.isInteger(n) ? String(n) : n.toFixed(digits)) : String(n)
}

function renderReport(result) {
  const { source, filters, user, assistant, profile } = result
  const lines = []
  lines.push('=== 表达风格适配原型（只读统计）===')
  lines.push(`数据来源：${source}`)
  lines.push(
    `过滤：行数 ${filters.lines}；用户保留 ${filters.user.kept}（排除 系统注入 ${filters.user.excludedSystem}、空 ${filters.user.excludedEmpty}、超长 ${filters.user.excludedLong}、代码块 ${filters.user.excludedCode}）；助手保留 ${filters.assistant.kept}（排除 空/工具 ${filters.assistant.excludedEmpty}、中断 ${filters.assistant.excludedInterrupted}、超长 ${filters.assistant.excludedLong}）`,
  )
  lines.push('')
  const rows = [
    ['消息数', 'count', 0],
    ['平均字数', 'avgChars', 1],
    ['中位字数', 'medianChars', 0],
    ['P90 字数', 'p90Chars', 0],
    ['平均句数/条', 'avgSentences', 1],
    ['句均字数', 'sentenceAvgChars', 1],
    ['列表行占比 %', 'listLineRate', 1],
    ['每千字套话', 'per1000.cliche', 1],
    ['每千字语气词', 'per1000.modal', 1],
    ['每千字感叹号', 'per1000.exclamation', 1],
    ['每千字问号', 'per1000.question', 1],
    ['每千字 emoji', 'per1000.emoji', 1],
    ['每千字破折号', 'per1000.dash', 1],
    ['含列表消息 %', 'msgRates.hasListLine', 1],
    ['含标题消息 %', 'msgRates.hasHeading', 1],
    ['含加粗消息 %', 'msgRates.hasBold', 1],
    ['含 emoji 消息 %', 'msgRates.hasEmoji', 1],
    ['中英混用消息 %', 'msgRates.latinMixed', 1],
    ['提问消息 %', 'msgRates.hasQuestion', 1],
    ['八股指数（启发式 0-100）', '__eightLeg', 1],
  ]
  const get = (feat, key) => {
    if (key === '__eightLeg') return eightLegIndex(feat)
    return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), feat)
  }
  lines.push('| 指标 | 用户 | 助手 |')
  lines.push('| --- | ---: | ---: |')
  for (const [label, key, digits] of rows) {
    lines.push(`| ${label} | ${fmt(get(user, key), digits)} | ${fmt(assistant ? get(assistant, key) : null, digits)} |`)
  }
  lines.push('')
  if (profile && profile.gaps) {
    const g = profile.gaps
    lines.push('差距（助手相对用户）：')
    lines.push(
      `- 长度：中位 ${g.lengthRatioMedian}× / 平均 ${g.lengthRatioAvg}×；列表行率差 ${g.listLineGap} 个百分点；套话密度差 ${g.clicheGap} /千字`,
    )
    lines.push(
      `- 语气词差 ${g.modalGap} /千字；emoji 差 ${g.emojiGap} /千字；感叹号差 ${g.exclamationGap} /千字`,
    )
    lines.push(`- 八股指数：用户 ${g.eightLegUser} vs 助手 ${g.eightLegAssistant}`)
    lines.push('')
    lines.push(`拟注入风格段（${profile.sectionTokens} tokens，仅示意，未接入注入）：`)
    lines.push(profile.section)
  } else {
    lines.push('（没有助手对比样本，只输出用户特征）')
  }
  lines.push('')
  lines.push('说明：以上均为启发式代理指标，不能替代人工盲评；用户语料 ≠ 用户偏好，最终需反馈闭环校准。')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { json: false, selfTest: false, dataDir: null, archive: null }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--self-test') out.selfTest = true
    else if (a === '--data-dir' && argv[i + 1]) {
      out.dataDir = argv[i + 1]
      i += 1
    } else if (a === '--archive' && argv[i + 1]) {
      out.archive = argv[i + 1]
      i += 1
    } else if (a === '--help' || a === '-h') {
      out.help = true
    }
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      [
        '用法：node scripts/style-profile-proto.mjs [选项]',
        '  （无选项）          用内置合成样例跑一遍（只读、无隐私）',
        '  --data-dir <dir>    只读统计 <dir>/archive.jsonl',
        '  --archive <file>    只读统计指定归档文件',
        '  --json              输出 JSON',
        '  --self-test         合成自检（断言失败时退出码非 0）',
      ].join('\n'),
    )
    return
  }
  if (args.selfTest) {
    selfTest()
    console.log('style-profile-proto 自检通过 ✅')
    return
  }

  let result
  if (args.archive || args.dataDir) {
    const archivePath = args.archive ?? path.join(args.dataDir, 'archive.jsonl')
    const raw = await readFile(archivePath, 'utf8')
    const collected = collectFromArchiveText(raw)
    const user = analyze(collected.userTexts)
    const assistant = analyze(collected.assistantTexts)
    const profile = buildStyleProfile(user, assistant)
    result = {
      source: `真实归档只读：${archivePath}`,
      filters: collected.filters,
      user,
      assistant,
      profile,
    }
  } else {
    const synthetic = syntheticCases()
    result = {
      source: '合成样例（不读取真实数据）',
      filters: {
        lines: SYNTHETIC_USER.length + SYNTHETIC_ASSISTANT.length,
        badLines: 0,
        nonTurn: 0,
        user: { kept: SYNTHETIC_USER.length, excludedSystem: 0, excludedEmpty: 0, excludedLong: 0, excludedCode: 0 },
        assistant: { kept: SYNTHETIC_ASSISTANT.length, excludedEmpty: 0, excludedInterrupted: 0, excludedLong: 0 },
      },
      user: synthetic.user,
      assistant: synthetic.assistant,
      profile: synthetic.profile,
    }
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(renderReport(result))
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('style-profile-proto.mjs')) {
  await main()
}
