#!/usr/bin/env node
/**
 * 表达风格适配原型（只读统计，不写任何数据）。
 *
 * 统计与渲染逻辑在 lib/style-profile.js（与 memory_style 工具、注入段共用同一份实现）；
 * 本脚本只负责合成样例、只读统计真实归档与报告输出。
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
import { fileURLToPath } from 'node:url'

import {
  analyze,
  collectFromArchiveText,
  collectFromEntries,
  eightLegIndex,
  gapOf,
  normalizePreferences,
  renderStyleSection,
  suggestPreferences,
} from '../lib/style-profile.js'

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
  const suggested = normalizePreferences(suggestPreferences(user, assistant))
  const section = renderStyleSection(
    { samples: { userMessages: user.count, assistantMessages: assistant.count }, preferences: suggested },
    { enabled: true, minSamples: 0, maxTokens: 240 },
  )
  return { user, assistant, gaps: gapOf(user, assistant), suggested, section }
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
  const suggested = normalizePreferences(suggestPreferences(user, assistant))
  assert.equal(suggested.lists, 'avoid', '合成样例：应建议少用列表')
  assert.equal(suggested.emoji, 'low', '合成样例：应建议少用 emoji')
  assert.ok(suggested.bannedPhrases.length > 0, '合成样例：应建议避开套话')
  const section = renderStyleSection(
    { samples: { userMessages: user.count, assistantMessages: assistant.count }, preferences: suggested },
    { enabled: true, minSamples: 0, maxTokens: 240 },
  )
  assert.ok(section.text.includes('少用列表'), '合成样例：风格段应包含少用列表的建议')
  assert.ok(section.text.includes('场景规则'), '合成样例：有格式约束时应带技术/任务场景规则')
  assert.ok(section.tokens > 0 && section.tokens <= 240, `风格段 token 应在 240 内，实际 ${section.tokens}`)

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
  const { source, filters, user, assistant, gaps, suggested, section } = result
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
    if (!feat) return null
    if (key === '__eightLeg') return eightLegIndex(feat)
    return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), feat)
  }
  lines.push('| 指标 | 用户 | 助手 |')
  lines.push('| --- | ---: | ---: |')
  for (const [label, key, digits] of rows) {
    lines.push(`| ${label} | ${fmt(get(user, key), digits)} | ${fmt(get(assistant, key), digits)} |`)
  }
  lines.push('')
  if (gaps) {
    lines.push('差距（助手相对用户）：')
    lines.push(
      `- 长度：中位 ${gaps.lengthRatioMedian}× / 平均 ${gaps.lengthRatioAvg}×；列表行率差 ${gaps.listLineGap} 个百分点；套话密度差 ${gaps.clicheGap} /千字`,
    )
    lines.push(
      `- 语气词差 ${gaps.modalGap} /千字；emoji 差 ${gaps.emojiGap} /千字；感叹号差 ${gaps.exclamationGap} /千字`,
    )
    lines.push(`- 八股指数：用户 ${gaps.eightLegUser} vs 助手 ${gaps.eightLegAssistant}`)
  }
  if (suggested) {
    lines.push('')
    lines.push(`统计建议偏好（suggested）：${JSON.stringify(suggested)}`)
  }
  if (section && section.text) {
    lines.push('')
    lines.push(`拟注入风格段（${section.tokens} tokens；与 memory_style 渲染同源，仅示意，未在本脚本启用）：`)
    lines.push(section.text)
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
    const suggestedRaw = suggestPreferences(user, assistant)
    const suggested = normalizePreferences(suggestedRaw)
    const section = renderStyleSection(
      { samples: { userMessages: collected.filters.user.kept, assistantMessages: collected.filters.assistant.kept }, preferences: suggested },
      { enabled: true, minSamples: 0, maxTokens: 240 },
    )
    result = {
      source: `真实归档只读：${archivePath}`,
      filters: collected.filters,
      user,
      assistant,
      gaps: gapOf(user, assistant),
      suggested,
      section,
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
      ...synthetic,
    }
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(renderReport(result))
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : ''
  try {
    return entry !== '' && path.resolve(fileURLToPath(import.meta.url)) === entry
  } catch {
    return false
  }
})()

if (invokedDirectly) await main()
