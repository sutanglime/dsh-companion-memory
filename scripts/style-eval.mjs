#!/usr/bin/env node
/**
 * 表达风格适配的「开启前后」只读评测脚本。
 *
 * 按 --cut 时间点把归档切成两段：之前 beforeHours 小时（默认 6）为 before，之后为 after；
 * 分别统计用户/助手的表达指标并对比（列表/标题/加粗/emoji/八股指数/语气词/长度）。
 * 只读、只输出聚合指标，不输出任何原文；不访问网络、不写文件。
 *
 * 用法：
 *   node scripts/style-eval.mjs --data-dir <dataDir> --cut <ISO 时间点> [--before-hours 6] [--json]
 *   node scripts/style-eval.mjs --archive <archive.jsonl> --cut <ISO 时间点> [--before-hours 6]
 *   node scripts/style-eval.mjs --self-test
 *
 * 注意：前后话题/场景往往不同（例如从技术修复切到闲聊），样本也可能很小；
 * 这只提供趋势观察，不能当作因果证明，最终仍以 A/B 盲评与用户主观感受为准。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { analyze, collectFromEntries, eightLegIndex, gapOf } from '../lib/style-profile.js'

function pickFeatures(features) {
  if (!features) return null
  return {
    count: features.count,
    avgChars: features.avgChars,
    medianChars: features.medianChars,
    p90Chars: features.p90Chars,
    listLineRate: features.listLineRate,
    clichePer1000: features.per1000.cliche,
    modalPer1000: features.per1000.modal,
    emojiPer1000: features.per1000.emoji,
    msgRates: {
      hasListLine: features.msgRates.hasListLine,
      hasHeading: features.msgRates.hasHeading,
      hasBold: features.msgRates.hasBold,
      hasEmoji: features.msgRates.hasEmoji,
    },
    eightLeg: eightLegIndex(features),
  }
}

function summarizeGroup(entries) {
  const collected = collectFromEntries(entries)
  const user = analyze(collected.userTexts)
  const assistant = analyze(collected.assistantTexts)
  return {
    filters: { userKept: collected.filters.user.kept, assistantKept: collected.filters.assistant.kept },
    user: pickFeatures(user),
    assistant: pickFeatures(assistant),
    gap: gapOf(user, assistant),
  }
}

const TECH_PATTERNS = [
  /```/,
  /`[^`\n]+`/,
  /[A-Za-z]:\\[^\s]+|(?:^|\s)\/[\w.-]+\/[\w./-]+/,
  /\b(?:error|exception|stack|traceback|npm|pnpm|node|git|api|json|http|sql|python|powershell|pwsh|typescript|javascript)\b/i,
  /报错|代码|函数|脚本|命令|配置|部署|接口|仓库|提交|修复|排查|调试|测试|日志|依赖|安装|编译|运行|路径|文件|目录|变量|参数|请求|服务器|数据库|终端/,
]

/** 启发式场景分类：含工具调用 / 代码块 / 技术关键词 → task，其余 chat。只用于评测分桶，不是严格定义。 */
export function classifyScene(entry) {
  const text = typeof entry?.text === 'string' ? entry.text : ''
  if (Array.isArray(entry?.tool_calls) && entry.tool_calls.length > 0) return 'task'
  return TECH_PATTERNS.some((re) => re.test(text)) ? 'task' : 'chat'
}

/** 纯函数：按时间点切分并汇总。entries 为归档条目数组。 */
export function buildStyleEval(entries, { cut, beforeHours = 6 } = {}) {
  const cutMs = typeof cut === 'number' ? cut : Date.parse(cut)
  if (!Number.isFinite(cutMs)) throw new Error('cut 必须是合法的 ISO 时间或毫秒时间戳')
  const hours = Number.isFinite(Number(beforeHours)) && Number(beforeHours) > 0 ? Number(beforeHours) : 6
  const fromMs = cutMs - hours * 3600 * 1000
  const turns = (entries ?? []).filter(
    (e) => e && e.kind === 'turn' && typeof e.at === 'string' && Number.isFinite(Date.parse(e.at)),
  )
  const before = turns.filter((e) => {
    const t = Date.parse(e.at)
    return t >= fromMs && t < cutMs
  })
  const after = turns.filter((e) => Date.parse(e.at) >= cutMs)
  const times = after.map((e) => e.at).sort()
  const splitByScene = (list) => {
    const chat = []
    const task = []
    for (const entry of list) (classifyScene(entry) === 'task' ? task : chat).push(entry)
    return { chat: summarizeGroup(chat), task: summarizeGroup(task) }
  }
  return {
    cut: new Date(cutMs).toISOString(),
    beforeHours: hours,
    beforeWindow: { from: new Date(fromMs).toISOString(), to: new Date(cutMs).toISOString() },
    afterWindow: { from: new Date(cutMs).toISOString(), to: times.length > 0 ? times[times.length - 1] : null },
    groups: { before: summarizeGroup(before), after: summarizeGroup(after) },
    scenes: { before: splitByScene(before), after: splitByScene(after) },
  }
}

function renderTable(result) {
  const { groups, beforeWindow, afterWindow } = result
  const b = groups.before
  const a = groups.after
  const lines = []
  lines.push('=== 表达风格适配 · 开启前后只读评测 ===')
  lines.push(`切分点：${result.cut}（之前 ${result.beforeHours}h 为 before，之后为 after）`)
  lines.push(`before 窗口：${beforeWindow.from} ~ ${beforeWindow.to}`)
  lines.push(`after 窗口：${afterWindow.from} ~ ${afterWindow.to ?? '（无消息）'}`)
  lines.push('（只输出聚合指标，不含原文；前后话题/场景可能不同，仅作趋势观察）')
  lines.push('')
  const rows = [
    ['条数', (f) => f?.count ?? 0],
    ['中位字数', (f) => f?.medianChars ?? '—'],
    ['P90 字数', (f) => f?.p90Chars ?? '—'],
    ['列表行占比 %', (f) => f?.listLineRate ?? '—'],
    ['含列表消息 %', (f) => f?.msgRates.hasListLine ?? '—'],
    ['含标题消息 %', (f) => f?.msgRates.hasHeading ?? '—'],
    ['含加粗消息 %', (f) => f?.msgRates.hasBold ?? '—'],
    ['含 emoji 消息 %', (f) => f?.msgRates.hasEmoji ?? '—'],
    ['每千字套话', (f) => f?.clichePer1000 ?? '—'],
    ['每千字语气词', (f) => f?.modalPer1000 ?? '—'],
    ['八股指数（启发式）', (f) => f?.eightLeg ?? '—'],
  ]
  lines.push('| 指标 | 开启前助手 | 开启后助手 | 开启前用户 | 开启后用户 |')
  lines.push('| --- | ---: | ---: | ---: | ---: |')
  for (const [label, getter] of rows) {
    lines.push(`| ${label} | ${getter(b.assistant)} | ${getter(a.assistant)} | ${getter(b.user)} | ${getter(a.user)} |`)
  }
  lines.push('')
  const gapText = (g) => (g ? `列表行差 ${g.listLineGap}、八股指数差 ${+(g.eightLegAssistant - g.eightLegUser).toFixed(1)}` : '—')
  lines.push(`助手-用户差距：开启前 ${gapText(b.gap)}；开启后 ${gapText(a.gap)}。`)
  if (result.scenes) {
    const { before: bScene, after: aScene } = result.scenes
    lines.push('')
    lines.push('场景分桶（启发式：含工具调用 / 代码块 / 技术关键词 → task，其余 chat；仅助手指标）：')
    lines.push('| 指标 | 开启前·闲聊 | 开启后·闲聊 | 开启前·任务 | 开启后·任务 |')
    lines.push('| --- | ---: | ---: | ---: | ---: |')
    const sceneRows = [
      ['条数', (g) => g.assistant?.count ?? 0],
      ['列表行占比 %', (g) => g.assistant?.listLineRate ?? '—'],
      ['含标题消息 %', (g) => g.assistant?.msgRates.hasHeading ?? '—'],
      ['含加粗消息 %', (g) => g.assistant?.msgRates.hasBold ?? '—'],
      ['含 emoji 消息 %', (g) => g.assistant?.msgRates.hasEmoji ?? '—'],
      ['八股指数（启发式）', (g) => g.assistant?.eightLeg ?? '—'],
    ]
    for (const [label, getter] of sceneRows) {
      lines.push(`| ${label} | ${getter(bScene.chat)} | ${getter(aScene.chat)} | ${getter(bScene.task)} | ${getter(aScene.task)} |`)
    }
  }
  lines.push('说明：启发式指标不能替代人工盲评；样本小或场景切换时不要把差异全部归因于风格段。')
  return lines.join('\n')
}

function parseArgs(argv) {
  const out = { json: false, selfTest: false, dataDir: null, archive: null, cut: null, beforeHours: 6 }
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
    } else if (a === '--cut' && argv[i + 1]) {
      out.cut = argv[i + 1]
      i += 1
    } else if (a === '--before-hours' && argv[i + 1]) {
      out.beforeHours = Number(argv[i + 1])
      i += 1
    } else if (a === '--help' || a === '-h') {
      out.help = true
    }
  }
  return out
}

export function selfTest() {
  const entries = [
    { kind: 'turn', speaker: 'user', text: '今天下班好累，先这样吧', at: '2026-01-01T10:00:00.000Z' },
    {
      kind: 'turn',
      speaker: 'assistant',
      text: '首先，建议你休息。\n- 第一点：早睡\n- 第二点：少喝咖啡\n\n**注意**休息。\n\n希望以上内容对你有所帮助！',
      at: '2026-01-01T10:00:01.000Z',
    },
    { kind: 'turn', speaker: 'user', text: '好，先这样吧', at: '2026-01-01T12:00:00.000Z' },
    { kind: 'turn', speaker: 'assistant', text: '嗯，先好好休息吧，明天再说。', at: '2026-01-01T12:00:01.000Z' },
    { kind: 'turn', speaker: 'user', text: '帮我修一下这个报错', at: '2026-01-01T12:05:00.000Z' },
    { kind: 'turn', speaker: 'assistant', text: '这个报错看着像路径问题，检查一下 **配置** 和 `README.md`。', at: '2026-01-01T12:05:01.000Z' },
    { kind: 'turn', speaker: 'user', text: '<system-reminder>系统注入', system_context: true, at: '2026-01-01T12:00:02.000Z' },
    { kind: 'memory_card', summary: '不统计', at: '2026-01-01T12:00:03.000Z' },
  ]
  const result = buildStyleEval(entries, { cut: '2026-01-01T11:00:00.000Z', beforeHours: 2 })
  assert.equal(result.groups.before.assistant.count, 1)
  assert.equal(result.groups.after.assistant.count, 2)
  assert.equal(result.groups.after.user.count, 2, '系统注入不计入用户消息')
  assert.ok(result.groups.before.assistant.msgRates.hasListLine > 0)
  assert.ok(result.groups.before.assistant.msgRates.hasBold > 0)
  assert.equal(result.groups.after.assistant.msgRates.hasListLine, 0)
  assert.equal(result.groups.after.assistant.msgRates.hasHeading, 0)
  assert.ok(result.groups.after.assistant.eightLeg < result.groups.before.assistant.eightLeg)
  assert.ok(result.groups.before.gap && result.groups.after.gap)
  assert.equal(classifyScene({ text: '今天天气不错' }), 'chat')
  assert.equal(classifyScene({ text: '帮我看看这个报错' }), 'task')
  assert.equal(classifyScene({ text: '好的', tool_calls: ['read'] }), 'task')
  assert.equal(result.scenes.after.chat.assistant.msgRates.hasBold, 0, '闲聊桶不加粗')
  assert.ok(result.scenes.after.task.assistant.msgRates.hasBold > 0, '任务桶允许加粗')
  assert.equal(result.scenes.after.task.assistant.count, 1)
  assert.equal(result.scenes.after.chat.assistant.count, 1)
  const text = renderTable(result)
  assert.ok(text.includes('开启前助手') && text.includes('开启后助手'))
  assert.ok(text.includes('场景分桶'))
  assert.ok(!text.includes('今天下班好累'), '报告不得输出原文')
  return true
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      [
        '用法：node scripts/style-eval.mjs --data-dir <dataDir> --cut <ISO 时间点> [--before-hours 6] [--json]',
        '      node scripts/style-eval.mjs --archive <archive.jsonl> --cut <ISO 时间点>',
        '      node scripts/style-eval.mjs --self-test',
      ].join('\n'),
    )
    return
  }
  if (args.selfTest) {
    selfTest()
    console.log('style-eval 自检通过 ✅')
    return
  }
  if (!args.archive && !args.dataDir) throw new Error('需要 --data-dir 或 --archive（或使用 --self-test）')
  if (!args.cut) throw new Error('需要 --cut <ISO 时间点>（风格段生效时刻）')
  const archivePath = args.archive ?? path.join(args.dataDir, 'archive.jsonl')
  const raw = await readFile(archivePath, 'utf8')
  const entries = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      // 坏行跳过（与统计口径一致）
    }
  }
  const result = buildStyleEval(entries, { cut: args.cut, beforeHours: args.beforeHours })
  if (args.json) console.log(JSON.stringify(result, null, 2))
  else console.log(renderTable(result))
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await main()
}
