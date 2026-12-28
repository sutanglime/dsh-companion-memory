#!/usr/bin/env node
/**
 * 只读记忆管理看板（命令行版）：汇总卡片/预算、归档索引/向量、表达风格、反馈与体检。
 *
 * 只读：不写盘、不改数据、不调用模型。
 * 用法：
 *   node scripts/memory-dashboard.mjs --data-dir <dataDir> [--style] [--vector] [--json]
 *   --style   按「表达风格已启用」展示画像段 token（读取已有 style-profile.json）
 *   --vector  加载并展示向量缓存统计
 *   --json    输出完整 JSON（默认输出文字摘要 + Top 卡片）
 */
import path from 'node:path'
import process from 'node:process'

import { ArchiveIndex } from '../lib/archive-index.js'
import { buildDashboard } from '../lib/dashboard.js'
import { resolveConfig } from '../lib/engine.js'
import { MemoryStore } from '../lib/store.js'
import { createStyleProfileService } from '../lib/style-profile.js'
import { VectorIndex } from '../lib/vector-index.js'

function parseArgs(argv) {
  const out = { dataDir: null, style: false, vector: false, json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--data-dir' && argv[i + 1]) {
      out.dataDir = argv[i + 1]
      i += 1
    } else if (a === '--style') out.style = true
    else if (a === '--vector') out.vector = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help || !args.dataDir) {
  console.log('用法：node scripts/memory-dashboard.mjs --data-dir <dataDir> [--style] [--vector] [--json]')
  process.exit(args.help ? 0 : 1)
}
const dataDir = path.resolve(args.dataDir)
const config = resolveConfig({
  styleProfile: { enabled: args.style === true },
  archiveIndex: { vector: { enabled: args.vector === true } },
})
const store = new MemoryStore(dataDir)
await store.load()
const archiveIndex = new ArchiveIndex(config.archiveIndex)
const vectorIndex = args.vector ? new VectorIndex(config.archiveIndex.vector, { dataDir }) : null
const style = createStyleProfileService({ dataDir, archivePath: store.archivePath, config: config.styleProfile })
await style.load()

const dash = await buildDashboard({ store, config, archiveIndex, vectorIndex, style, now: Date.now() })
if (args.json) {
  console.log(JSON.stringify(dash, null, 2))
} else {
  console.log(dash.summary)
  if (Array.isArray(dash.cards?.top) && dash.cards.top.length > 0) {
    console.log('')
    console.log('Top 卡片（按热度）：')
    for (const card of dash.cards.top) {
      console.log(`- [${card.id}] ${card.tier} ${card.memoryType ?? '—'} ${card.topic ?? '—'} 热度 ${card.heat ?? '—'}：${card.summary}`)
    }
  }
}
