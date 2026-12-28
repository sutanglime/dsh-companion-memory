/**
 * P2-4 隐私与安全测试（合成数据，不读真实归档、不访问网络）：
 *  - 敏感信息识别与脱敏（手机号/邮箱/证件号/银行卡/API 密钥/私钥/口令赋值）；
 *  - 记忆体检 sensitive_data 只报计数与 id，不回显原值；
 *  - append-only 审计只记录动作/时间/条数等元数据，不写正文、理由或密钥；
 *  - 工具层 memory_forget delete / memory_archive purge / memory_export redact / memory_style clear 的审计与脱敏。
 * 运行：node tests/privacy-audit.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ArchiveIndex } from '../lib/archive-index.js'
import { AUDIT_FILENAME, appendAudit, createAuditLog, readAudit } from '../lib/audit.js'
import { runCheckup } from '../lib/checkup.js'
import { resolveConfig } from '../lib/engine.js'
import { analyzeSensitive, redactDeep, redactSensitive, scanRecordSensitive } from '../lib/privacy.js'
import { MemoryStore } from '../lib/store.js'
import { createStyleProfileService } from '../lib/style-profile.js'
import { registerMemoryTools } from '../lib/tools.js'

const ISO = '2026-12-20T10:00:00.000Z'
const PHONE = '13800138000'
const EMAIL = 'user@example.com'
const ID_CARD = '11010119900307001X'
const BANK_CARD = '4111 1111 1111 1111'
const API_KEY = 'sk-abcdefghijklmnop1234'
const PASSWORD = 'hunter2pass'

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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cm-privacy-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function fakeToolCtx() {
  const tools = new Map()
  return {
    tools,
    ctx: {
      effect(fn) {
        fn()
      },
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => {}
        },
      },
    },
  }
}

function card(overrides = {}) {
  const summary = overrides.summary ?? '普通偏好记录'
  return {
    id: 'm-1',
    summary,
    status: 'valid',
    tier: 'hot',
    valid_from: ISO,
    source_refs: [{ event_id: 'e1', excerpt: summary }],
    keywords: [],
    links: [],
    topic_id: 'test',
    ...overrides,
  }
}

async function createHarness(root) {
  const store = new MemoryStore(path.join(root, 'store'))
  await store.load()
  const config = resolveConfig({})
  const archiveIndex = new ArchiveIndex(config.archiveIndex)
  const style = createStyleProfileService({
    dataDir: path.join(root, 'store'),
    archivePath: store.archivePath,
    config: { ...config.styleProfile, enabled: true },
  })
  await style.load()
  const { ctx, tools } = fakeToolCtx()
  registerMemoryTools(ctx, {
    store,
    config,
    runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
    recallState: { at: 0, cue: '', status: 'not_run', tokens: 0, degraded: null, items: [] },
    archive: {
      stats: () => store.archiveStats(),
      purge: async (args = {}) => {
        const removed = await store.purgeArchiveWhere((entry) => {
          if (args.all) return true
          if (args.session_id && String(entry.session_id ?? '') === args.session_id) return true
          if (args.before && typeof entry.at === 'string' && entry.at < args.before) return true
          return false
        })
        return { ok: true, removed }
      },
      reclassifySystemContext: async () => ({ ok: true, applied: false, changed: 0 }),
    },
    archiveIndex,
    vectorIndex: null,
    extract: null,
    style,
  })
  return { store, config, tools }
}

await test('analyzeSensitive：识别手机号/邮箱/身份证/银行卡/API 密钥/Bearer/私钥/口令赋值', async () => {
  const text = [
    `电话 ${PHONE}`,
    `邮箱 ${EMAIL}`,
    `身份证 ${ID_CARD}`,
    `银行卡 ${BANK_CARD}`,
    `密钥 ${API_KEY}`,
    'Authorization: Bearer abcdefghijklmnopqrstuvwx',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    `password = ${PASSWORD}`,
  ].join('\n')
  const result = analyzeSensitive(text)
  for (const type of ['phone', 'email', 'id_card', 'bank_card', 'api_key', 'bearer', 'private_key', 'secret_assignment']) {
    assert.ok(result.types[type] >= 1, `应识别 ${type}，实际 ${JSON.stringify(result.types)}`)
  }
  assert.equal(result.total, Object.values(result.types).reduce((a, b) => a + b, 0))
  assert.equal('value' in result, false, 'analyzeSensitive 不返回原值')
})

await test('analyzeSensitive：日期、普通数字、占位赋值与非敏感文本不误报', async () => {
  const clean = [
    '2026-12-28T15:00:00.000Z',
    '订单号 1234567890，温度 23 度，第 42 条记录。',
    'token = undefined',
    'password: example',
    'api_key = your_api_key',
    '没有敏感信息的普通对话：今天天气不错，聊了聊银杏和流浪猫。',
  ].join('\n')
  const result = analyzeSensitive(clean)
  assert.equal(result.total, 0, `不应误报：${JSON.stringify(result.types)}`)
})

await test('redactSensitive / redactDeep：替换为类型占位，原值消失且不修改入参', async () => {
  const text = `联系人 ${PHONE}，邮箱 ${EMAIL}，密钥 ${API_KEY}。`
  const redacted = redactSensitive(text)
  assert.equal(redacted.changed, true)
  assert.equal(redacted.total, 3)
  assert.ok(redacted.text.includes('[已脱敏:手机号]'))
  assert.ok(redacted.text.includes('[已脱敏:邮箱]'))
  assert.ok(redacted.text.includes('[已脱敏:API 密钥]'))
  assert.equal(redacted.text.includes(PHONE), false)
  assert.equal(redacted.text.includes(EMAIL), false)
  assert.equal(redacted.text.includes(API_KEY), false)
  assert.equal(redactSensitive('普通文本').changed, false)

  const source = { summary: `电话 ${PHONE}`, nested: [{ note: `邮箱 ${EMAIL}` }, 3], flag: true }
  const deep = redactDeep(source)
  assert.equal(deep.changed, true)
  assert.equal(deep.total, 2)
  assert.ok(deep.value.summary.includes('[已脱敏:手机号]'))
  assert.ok(deep.value.nested[0].note.includes('[已脱敏:邮箱]'))
  assert.equal(deep.value.nested[1], 3)
  assert.equal(deep.value.flag, true)
  assert.ok(source.summary.includes(PHONE), 'redactDeep 不修改入参')
})

await test('scanRecordSensitive：扫描摘要/关键词/出处摘录并只返回类型计数', async () => {
  const scan = scanRecordSensitive({
    summary: `用户邮箱是 ${EMAIL}`,
    keywords: ['邮箱'],
    source_refs: [{ excerpt: `我的手机号是 ${PHONE}` }, { excerpt: '普通引用' }],
  })
  assert.equal(scan.types.email, 1)
  assert.equal(scan.types.phone, 1)
  assert.ok(scan.total >= 2)
  assert.equal(scanRecordSensitive({ summary: '普通记录', source_refs: [] }).total, 0)
})

await test('checkup：疑似敏感信息报 sensitive_data（medium），只报类型与卡片 id，不回显原值', async () => {
  await withTempDir(async (dir) => {
    const store = new MemoryStore(dir)
    await store.load()
    await store.put(card({ id: 'm-sensitive', summary: `用户手机号 ${PHONE}，邮箱 ${EMAIL}`, source_refs: [{ event_id: 'e1', excerpt: `手机号 ${PHONE}` }] }))
    await store.put(card({ id: 'm-clean', summary: '用户喜欢喝豆浆', source_refs: [{ event_id: 'e2', excerpt: '喜欢喝豆浆' }] }))
    const report = runCheckup(store, resolveConfig({}), {})
    const issue = report.issues.find((item) => item.code === 'sensitive_data')
    assert.ok(issue, '应报 sensitive_data')
    assert.equal(issue.severity, 'medium')
    assert.deepEqual(issue.ids, ['m-sensitive'])
    assert.equal(report.healthy, false)
    assert.equal(report.counts.privacy.cardsWithSensitive, 1)
    assert.equal(report.counts.privacy.types.phone, 1)
    assert.equal(report.counts.privacy.types.email, 1)
    assert.ok(report.suggestions.some((item) => item.code === 'sensitive_data'))
    const serialized = JSON.stringify(report)
    assert.equal(serialized.includes(PHONE), false, '报告不得回显手机号')
    assert.equal(serialized.includes(EMAIL), false, '报告不得回显邮箱')
  })
})

await test('audit：append-only 白名单字段（不写正文/理由/密钥），read 支持 limit 并跳过坏行', async () => {
  await withTempDir(async (dir) => {
    const log = createAuditLog(dir)
    assert.equal(log.file, path.join(dir, AUDIT_FILENAME))
    const entry = await log.append({
      action: 'memory.delete',
      target: 'm-1',
      count: 2,
      mode: 'delete',
      reason: '用户原话：请删掉这条敏感内容',
      summary: `手机号 ${PHONE}`,
      soul: 'secret soul',
    })
    assert.equal(entry.action, 'memory.delete')
    assert.equal(entry.count, 2)
    assert.equal('reason' in entry, false)
    assert.equal('summary' in entry, false)
    assert.equal('soul' in entry, false)
    const raw = await readFile(log.file, 'utf8')
    assert.equal(raw.includes(PHONE), false)
    assert.equal(raw.includes('用户原话'), false)
    assert.equal(raw.includes('secret soul'), false)

    await appendAudit(dir, { action: 'archive.purge', count: 5, scope: 'all' })
    await log.append({ action: 'export', count: 3, mode: 'redacted' })
    const all = await readAudit(dir, { limit: 10 })
    assert.equal(all.total, 3)
    assert.deepEqual(
      all.entries.map((item) => item.action),
      ['memory.delete', 'archive.purge', 'export'],
    )
    const tail = await readAudit(dir, { limit: 1 })
    assert.equal(tail.total, 3)
    assert.equal(tail.entries.length, 1)
    assert.equal(tail.entries[0].action, 'export')

    // 坏行被跳过
    await writeFile(log.file, `${raw}not-json\n{"at":"x","action":"ok"}\n`, 'utf8')
    const parsed = await readAudit(dir)
    assert.equal(parsed.total, 2)
    assert.equal(parsed.entries[parsed.entries.length - 1].action, 'ok')
  })
  await withTempDir(async (dir) => {
    const missing = await readAudit(path.join(dir, 'none'))
    assert.equal(missing.total, 0)
    assert.deepEqual(missing.entries, [])
  })
})

await test('工具层：memory_forget delete、archive purge、memory_style clear 写审计且不含正文', async () => {
  await withTempDir(async (root) => {
    const harness = await createHarness(root)
    const { store, tools } = harness
    await store.put(card({ id: 'm-del', summary: `手机号 ${PHONE} 的记录` }))
    const forget = tools.get('memory_forget')
    const result = await forget.execute({ id: 'm-del', mode: 'delete' })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'deleted')

    await store.archiveTurn({ kind: 'turn', session_id: 's1', seq: 1, at: ISO, speaker: 'user', text: `归档原文手机号 ${PHONE}`, memory_id: null })
    const archiveTool = tools.get('memory_archive')
    const purged = await archiveTool.execute({ action: 'purge', all: true, reason: `用户要求清理 ${PHONE}` })
    assert.equal(purged.ok, true)
    assert.equal(purged.removed, 1)

    const styleTool = tools.get('memory_style')
    const cleared = await styleTool.execute({ action: 'clear' })
    assert.equal(cleared.ok, true)
    assert.equal(cleared.cleared, true)

    const audit = await readAudit(store.dir, { limit: 20 })
    const actions = audit.entries.map((item) => item.action)
    assert.ok(actions.includes('memory.delete'))
    assert.ok(actions.includes('archive.purge'))
    assert.ok(actions.includes('style.clear'))
    const purgeEntry = audit.entries.find((item) => item.action === 'archive.purge')
    assert.equal(purgeEntry.count, 1)
    assert.equal(purgeEntry.scope, 'all')
    const raw = await readFile(path.join(store.dir, AUDIT_FILENAME), 'utf8')
    assert.equal(raw.includes(PHONE), false, '审计不得包含手机号')
    assert.equal(raw.includes('用户要求清理'), false, '审计不得包含用户理由原文')
  })
})

await test('memory_export redact:true 只脱敏导出副本，本机记录不变，并记 export 审计', async () => {
  await withTempDir(async (root) => {
    const harness = await createHarness(root)
    const { store, tools } = harness
    await store.put(card({ id: 'm-mail', summary: `联系邮箱 ${EMAIL}，电话 ${PHONE}` }))
    const exportTool = tools.get('memory_export')
    const result = await exportTool.execute({ redact: true })
    assert.equal(result.ok, true)
    assert.equal(result.redaction.applied, true)
    assert.ok(result.redaction.total >= 2)
    assert.equal(result.soul.includes(EMAIL), false, '导出文本应为脱敏版本')
    assert.equal(result.soul.includes(PHONE), false)
    const parsed = JSON.parse(result.soul)
    const record = parsed.records.find((item) => item.id === 'm-mail')
    assert.ok(record.summary.includes('[已脱敏:邮箱]'))
    assert.ok(record.summary.includes('[已脱敏:手机号]'))
    assert.ok(store.get('m-mail').summary.includes(EMAIL), '本机记录不被修改')

    const audit = await readAudit(store.dir)
    const exportEntry = audit.entries.find((item) => item.action === 'export')
    assert.ok(exportEntry)
    assert.equal(exportEntry.mode, 'redacted')
    assert.equal(exportEntry.count, 1)
    assert.equal(JSON.stringify(audit).includes(EMAIL), false)
  })
})

await test('memory_dashboard：只读汇总包含审计条数与最近动作', async () => {
  await withTempDir(async (root) => {
    const harness = await createHarness(root)
    const { store, tools } = harness
    await store.put(card({ id: 'm-a' }))
    await appendAudit(store.dir, { action: 'memory.delete', count: 1 })
    const dash = await tools.get('memory_dashboard').execute({})
    assert.equal(dash.ok, true)
    assert.equal(dash.audit.total, 1)
    assert.equal(dash.audit.recent[0].action, 'memory.delete')
    assert.ok(dash.summary.includes('审计：1 条'))
  })
})

console.log('')
console.log(`privacy-audit 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
  process.exitCode = 1
}
