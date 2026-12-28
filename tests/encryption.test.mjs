/**
 * P2-4 静态加密测试（合成数据，不访问网络）：
 *  - 密钥解析/生成与 resolveEncryptionKey（环境变量 / 密钥文件 / 缺失 fail-closed）；
 *  - 文档 / JSONL 行 / 二进制信封加解密、篡改检测、无 key 报错；
 *  - MemoryStore：records/state/archive 加密读写、明文→加密迁移、迁移备份加密、无/错密钥不覆盖原文件；
 *  - style-profile：加密读写、从加密归档重建、明文迁移；
 *  - audit：加密追加/读取/明文迁移；
 *  - VectorIndex：加密二进制缓存、重载、无/错密钥报错、明文缓存迁移；
 *  - archive-maintenance：加密归档重标（含加密备份）与无密钥拒绝；
 *  - resolveConfig：security.encryption 默认关闭且与默认值合并。
 * 运行：node tests/encryption.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { reclassifySystemContextInArchive } from '../lib/archive-maintenance.js'
import { createAuditLog, readAudit } from '../lib/audit.js'
import {
  decodeBuffer,
  decodeDocument,
  decodeLine,
  encodeBuffer,
  encodeDocument,
  encodeLine,
  generateEncryptionKey,
  isEncryptedBuffer,
  isEncryptedEnvelope,
  isEncryptionError,
  parseEncryptionKey,
  resolveEncryptionKey,
} from '../lib/encryption.js'
import { resolveConfig } from '../lib/engine.js'
import { MemoryStore } from '../lib/store.js'
import { createStyleProfileService, loadStyleProfile, normalizePreferences, saveStyleProfile } from '../lib/style-profile.js'
import { VectorIndex } from '../lib/vector-index.js'

const ISO = '2026-12-20T10:00:00.000Z'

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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cm-enc-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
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

function turn(seq, speaker, text, extra = {}) {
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

await test('密钥：生成/解析（hex/base64）、resolveEncryptionKey 环境变量/文件/缺失报错', async () => {
  const base64 = generateEncryptionKey()
  const key = parseEncryptionKey(base64)
  assert.equal(key.length, 32)
  assert.equal(parseEncryptionKey(key.toString('hex')).length, 32)
  assert.equal(parseEncryptionKey(key).length, 32)
  assert.throws(() => parseEncryptionKey('not-a-key'), (error) => error.code === 'ENCRYPTION_KEY_INVALID')
  assert.throws(() => parseEncryptionKey('abcd'), (error) => error.code === 'ENCRYPTION_KEY_INVALID')
  assert.equal(isEncryptionError({ code: 'DECRYPT_FAILED' }), true)
  assert.equal(isEncryptionError(new Error('x')), false)

  assert.equal(await resolveEncryptionKey({ enabled: false }), null)
  assert.equal(await resolveEncryptionKey({}), null)

  const envName = 'CM_ENC_TEST_KEY_1'
  const original = process.env[envName]
  try {
    delete process.env[envName]
    await assert.rejects(
      () => resolveEncryptionKey({ enabled: true, keyEnv: envName }),
      (error) => error.code === 'ENCRYPTION_KEY_REQUIRED' && /未提供密钥/.test(error.message),
    )
    process.env[envName] = base64
    const resolved = await resolveEncryptionKey({ enabled: true, keyEnv: envName })
    assert.deepEqual(resolved, key)
  } finally {
    if (original === undefined) delete process.env[envName]
    else process.env[envName] = original
  }

  await withTempDir(async (dir) => {
    await writeFile(path.join(dir, 'enc.key'), `${base64}\n`, 'utf8')
    const fromFile = await resolveEncryptionKey({ enabled: true, keyEnv: 'CM_ENC_MISSING_ENV', keyFile: 'enc.key' }, { dataDir: dir })
    assert.deepEqual(fromFile, key)
    await assert.rejects(
      () => resolveEncryptionKey({ enabled: true, keyEnv: 'CM_ENC_MISSING_ENV', keyFile: 'missing.key' }, { dataDir: dir }),
      (error) => error.code === 'ENCRYPTION_KEY_REQUIRED',
    )
  })
})

await test('信封：文档/JSONL/二进制加解密、明文透传、篡改与缺 key 报错', async () => {
  const key = parseEncryptionKey(generateEncryptionKey())
  const other = parseEncryptionKey(generateEncryptionKey())
  const plain = JSON.stringify({ version: 1, records: [{ id: 'm-1', summary: '私密摘要' }] })
  const envelope = encodeDocument(plain, key)
  assert.equal(isEncryptedEnvelope(envelope), true)
  assert.equal(envelope.includes('私密摘要'), false)
  assert.equal(decodeDocument(envelope, key), plain)
  assert.equal(decodeDocument(plain, key), plain, '明文在启用密钥时仍可读（迁移友好）')
  assert.equal(decodeDocument(plain, null), plain)
  assert.equal(encodeDocument(plain, null), plain)
  assert.throws(() => decodeDocument(envelope, other), (error) => error.code === 'DECRYPT_FAILED')
  assert.throws(() => decodeDocument(envelope, null), (error) => error.code === 'ENCRYPTION_KEY_REQUIRED')
  const tampered = JSON.parse(envelope)
  tampered.data = `${tampered.data.slice(0, -2)}AA`
  assert.throws(() => decodeDocument(JSON.stringify(tampered), key), (error) => error.code === 'DECRYPT_FAILED')

  const line = encodeLine({ at: ISO, action: 'memory.delete', count: 1 }, key)
  assert.equal(line.includes('memory.delete'), false)
  assert.deepEqual(decodeLine(line, key), { at: ISO, action: 'memory.delete', count: 1 })
  assert.equal(decodeLine(JSON.stringify({ a: 1 }), null).a, 1)

  const raw = Buffer.from('二进制-私密载荷', 'utf8')
  const sealed = encodeBuffer(raw, key)
  assert.equal(isEncryptedBuffer(sealed), true)
  assert.equal(sealed.subarray(0, 4).toString('ascii'), 'CME1')
  assert.equal(sealed.includes(raw), false)
  assert.deepEqual(decodeBuffer(sealed, key), raw)
  assert.deepEqual(decodeBuffer(raw, key), raw, '明文二进制可透传并在保存时迁移')
  assert.throws(() => decodeBuffer(sealed, null), (error) => error.code === 'ENCRYPTION_KEY_REQUIRED')
  assert.throws(() => decodeBuffer(sealed, other), (error) => error.code === 'DECRYPT_FAILED')
  const badSealed = Buffer.from(sealed)
  badSealed[badSealed.length - 1] ^= 0xff
  assert.throws(() => decodeBuffer(badSealed, key), (error) => error.code === 'DECRYPT_FAILED')
})

await test('MemoryStore：records/state/archive 加密读写、重开载入；无/错密钥 fail-closed 且不覆盖', async () => {
  await withTempDir(async (dir) => {
    const key = parseEncryptionKey(generateEncryptionKey())
    const store = new MemoryStore(dir, { encryptionKey: key })
    await store.load()
    await store.put(card({ id: 'm-secret', summary: '私密偏好：喜欢白桦树' }))
    store.state.entity.base_persona = '私密人格底稿'
    await store.saveState()
    await store.archiveTurn(turn(1, 'user', '私密归档原文'))
    assert.equal((await store.stats()).archiveEntries, 1)

    const recordsRaw = await readFile(path.join(dir, 'records.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(recordsRaw), true)
    assert.equal(recordsRaw.includes('白桦树'), false)
    const stateRaw = await readFile(path.join(dir, 'state.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(stateRaw), true)
    assert.equal(stateRaw.includes('私密人格'), false)
    const archiveRaw = await readFile(path.join(dir, 'archive.jsonl'), 'utf8')
    const firstLine = archiveRaw.split('\n').find((line) => line.trim())
    assert.equal(isEncryptedEnvelope(firstLine), true)
    assert.equal(archiveRaw.includes('私密归档原文'), false)

    // 重开：全部可读
    const reopened = new MemoryStore(dir, { encryptionKey: key })
    await reopened.load()
    assert.equal(reopened.get('m-secret').summary, '私密偏好：喜欢白桦树')
    assert.equal(reopened.state.entity.base_persona, '私密人格底稿')
    const entries = await reopened.readArchiveLines()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].text, '私密归档原文')
    assert.equal((await reopened.archiveStats()).entries, 1)

    // 无 key：抛出 REQUIRED，文件不被改写
    const locked = new MemoryStore(dir)
    await assert.rejects(() => locked.load(), (error) => error.code === 'ENCRYPTION_KEY_REQUIRED')
    assert.equal(await readFile(path.join(dir, 'records.json'), 'utf8'), recordsRaw, '解密失败不得改写原文件')

    // 错误 key：DECRYPT_FAILED，文件同样不被改写
    const wrong = new MemoryStore(dir, { encryptionKey: parseEncryptionKey(generateEncryptionKey()) })
    await assert.rejects(() => wrong.load(), (error) => error.code === 'DECRYPT_FAILED')
    assert.equal(await readFile(path.join(dir, 'records.json'), 'utf8'), recordsRaw)
  })
})

await test('MemoryStore：明文→加密迁移（load 即改写），混合归档行可读，清理与统计正常', async () => {
  await withTempDir(async (dir) => {
    const plainStore = new MemoryStore(dir)
    await plainStore.load()
    await plainStore.put(card({ id: 'm-plain', summary: '迁移前明文摘要' }))
    await plainStore.saveState()
    await plainStore.archiveTurn(turn(1, 'user', '迁移前归档一'))
    await plainStore.archiveTurn(turn(2, 'assistant', '迁移前归档二'))
    const beforeRecords = await readFile(path.join(dir, 'records.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(beforeRecords), false)

    const key = parseEncryptionKey(generateEncryptionKey())
    const encrypted = new MemoryStore(dir, { encryptionKey: key })
    await encrypted.load()
    assert.equal(encrypted.get('m-plain').summary, '迁移前明文摘要')
    const recordsAfter = await readFile(path.join(dir, 'records.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(recordsAfter), true)
    const stateAfter = await readFile(path.join(dir, 'state.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(stateAfter), true)
    const archiveAfter = await readFile(path.join(dir, 'archive.jsonl'), 'utf8')
    for (const line of archiveAfter.split('\n').filter((l) => l.trim())) assert.equal(isEncryptedEnvelope(line), true)
    const entries = await encrypted.readArchiveLines()
    assert.equal(entries.length, 2)

    // 混合：手动追加一条明文归档行，读取仍兼容（之后 purge 重写保留原行）
    const plainLine = JSON.stringify(turn(3, 'user', '混合明文行'))
    await writeFile(path.join(dir, 'archive.jsonl'), `${archiveAfter}${plainLine}\n`, 'utf8')
    const mixed = await encrypted.readArchiveLines()
    assert.equal(mixed.length, 3)
    assert.equal(mixed[2].text, '混合明文行')
    const removed = await encrypted.purgeArchiveWhere((entry) => entry.text === '迁移前归档一')
    assert.equal(removed, 1)
    const afterPurge = await encrypted.readArchiveLines()
    assert.deepEqual(
      afterPurge.map((entry) => entry.text),
      ['迁移前归档二', '混合明文行'],
    )
    assert.equal(await encrypted.stats().then((stats) => stats.archiveEntries), 2)

    // 无密钥读取带加密行的归档：throws，不静默丢弃
    const locked = new MemoryStore(dir)
    await assert.rejects(() => locked.readArchiveLines(), (error) => error.code === 'ENCRYPTION_KEY_REQUIRED')
  })
})

await test('迁移前备份：启用加密时备份为加密信封，可解密回 v1 原文；不包含明文摘要', async () => {
  await withTempDir(async (dir) => {
    const v1 = {
      version: 1,
      records: [{ id: 'm-v1', summary: '旧版明文摘要', status: 'valid', tier: 'hot', created_at: ISO, valid_from: ISO }],
    }
    await writeFile(path.join(dir, 'records.json'), JSON.stringify(v1, null, 2), 'utf8')
    const key = parseEncryptionKey(generateEncryptionKey())
    const store = new MemoryStore(dir, { encryptionKey: key })
    await store.load()
    await store.saveRecords()
    const files = await readdir(dir)
    assert.ok(files.includes('records.pre-v2.bak.json'), '应创建迁移前备份')
    const backupRaw = await readFile(path.join(dir, 'records.pre-v2.bak.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(backupRaw), true)
    assert.equal(backupRaw.includes('旧版明文摘要'), false)
    const restored = JSON.parse(decodeDocument(backupRaw, key))
    assert.equal(restored.version, 1)
    assert.equal(restored.records[0].summary, '旧版明文摘要')
    const current = JSON.parse(decodeDocument(await readFile(path.join(dir, 'records.json'), 'utf8'), key))
    assert.equal(current.version, 2)
  })
})

await test('Style 画像：加密保存/读取、从加密归档 rebuild、明文迁移；缺 key 拒绝', async () => {
  await withTempDir(async (dir) => {
    const key = parseEncryptionKey(generateEncryptionKey())
    const store = new MemoryStore(dir, { encryptionKey: key })
    await store.load()
    const user = ['今天下班好累，想早点休息', '你推荐的那家面馆我去吃了，还不错', '周末我想去公园走走', '这个报错又出现了，帮我看看', '晚上吃啥好呢', '最近有点失眠，睡不着', '我试了你说的方法，好了', '明天要早起，先睡了']
    const assistant = ['辛苦啦，先歇一会儿，想聊什么我都在', '嘿嘿，那家确实挺香的吧', '好啊，散散步心情会好很多', '我看看，是路径写错了吧', '要不吃点简单的？', '睡前少看屏幕，听点轻音乐试试', '太好了，那就好', '晚安，做个好梦']
    let seq = 0
    for (let i = 0; i < user.length; i += 1) {
      await store.archiveTurn(turn(++seq, 'user', user[i]))
      await store.archiveTurn(turn(++seq, 'assistant', assistant[i]))
    }
    const service = createStyleProfileService({
      dataDir: dir,
      archivePath: store.archivePath,
      config: { enabled: true, minSamples: 2, maxTokens: 240 },
      key,
    })
    await service.load()
    const built = await service.rebuild()
    assert.equal(built.ok, true)
    assert.ok(built.profile.samples.userMessages > 0)
    const raw = await readFile(path.join(dir, 'style-profile.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(raw), true)
    assert.equal(raw.includes('preferences'), false)
    const loaded = await loadStyleProfile(dir, { key })
    assert.ok(loaded && loaded.preferences)
    await assert.rejects(() => loadStyleProfile(dir), (error) => error.code === 'ENCRYPTION_KEY_REQUIRED')
  })

  // 明文画像开启加密后，service.load 立即改写为加密文件
  await withTempDir(async (dir) => {
    const key = parseEncryptionKey(generateEncryptionKey())
    const profile = { samples: { userMessages: 2, assistantMessages: 2 }, preferences: normalizePreferences({ lists: 'avoid' }), origin: 'stats' }
    await saveStyleProfile(dir, profile)
    const plainRaw = await readFile(path.join(dir, 'style-profile.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(plainRaw), false)
    const service = createStyleProfileService({ dataDir: dir, archivePath: path.join(dir, 'archive.jsonl'), config: { enabled: true }, key })
    await service.load()
    const after = await readFile(path.join(dir, 'style-profile.json'), 'utf8')
    assert.equal(isEncryptedEnvelope(after), true)
    assert.equal(after.includes('avoid'), false)
  })
})

await test('审计：加密 append/read、明文审计行迁移；缺 key 读取报错', async () => {
  await withTempDir(async (dir) => {
    const key = parseEncryptionKey(generateEncryptionKey())
    const log = createAuditLog(dir, { key })
    await log.append({ action: 'memory.delete', target: 'm-1', count: 1, mode: 'delete' })
    const raw = await readFile(log.file, 'utf8')
    assert.equal(isEncryptedEnvelope(raw.split('\n')[0]), true)
    assert.equal(raw.includes('memory.delete'), false)
    const parsed = await readAudit(dir, { key, limit: 5 })
    assert.equal(parsed.total, 1)
    assert.equal(parsed.entries[0].action, 'memory.delete')
    await assert.rejects(() => readAudit(dir, { limit: 5 }), (error) => error.code === 'ENCRYPTION_KEY_REQUIRED')

    // 明文审计行迁移
    await withTempDir(async (dir2) => {
      const file = path.join(dir2, 'audit.jsonl')
      await writeFile(file, `${JSON.stringify({ at: ISO, action: 'export', count: 2, mode: 'full' })}\n`, 'utf8')
      const migrator = createAuditLog(dir2, { key })
      const result = await migrator.migrate()
      assert.equal(result.changed, 1)
      const migrated = await readFile(file, 'utf8')
      assert.equal(isEncryptedEnvelope(migrated.split('\n')[0]), true)
      const entries = await readAudit(dir2, { key })
      assert.equal(entries.entries[0].action, 'export')
    })
  })
})

await test('VectorIndex：加密二进制缓存往返、无/错密钥报错、旧明文缓存自动迁移加密', async () => {
  await withTempDir(async (dir) => {
    const key = parseEncryptionKey(generateEncryptionKey())
    const config = { enabled: true, provider: 'python', model: 'test-model', dim: 0, endpoint: '', maxChars: 2000 }
    const entries = [
      { id: 's1#1', text: 'alpha' },
      { id: 's1#2', text: 'beta' },
    ]
    const index = new VectorIndex(config, { dataDir: dir, encryptionKey: key })
    index.embedRaw = async (texts) => texts.map((text) => new Float32Array([1, text.length]))
    await index.sync(entries)
    const cacheFile = index.fileCachePath
    const raw = await readFile(cacheFile)
    assert.equal(isEncryptedBuffer(raw), true)
    assert.equal(raw.includes(Buffer.from('test-model')), false)
    await index.close()

    const reopened = new VectorIndex(config, { dataDir: dir, encryptionKey: key })
    await reopened.load()
    assert.equal(reopened.vectors.size, 2)
    assert.equal(reopened.dim, 2)
    await assert.rejects(
      () => new VectorIndex(config, { dataDir: dir }).load(),
      (error) => error.code === 'ENCRYPTION_KEY_REQUIRED',
    )
    await assert.rejects(
      () => new VectorIndex(config, { dataDir: dir, encryptionKey: parseEncryptionKey(generateEncryptionKey()) }).load(),
      (error) => error.code === 'DECRYPT_FAILED',
    )
  })

  await withTempDir(async (dir) => {
    const key = parseEncryptionKey(generateEncryptionKey())
    const config = { enabled: true, provider: 'python', model: 'test-model', dim: 0, endpoint: '', maxChars: 2000 }
    const entries = [{ id: 's1#1', text: 'alpha' }]
    const plain = new VectorIndex(config, { dataDir: dir })
    plain.embedRaw = async (texts) => texts.map(() => new Float32Array([1, 0]))
    await plain.sync(entries)
    assert.equal(isEncryptedBuffer(await readFile(plain.fileCachePath)), false)
    const migrated = new VectorIndex(config, { dataDir: dir, encryptionKey: key })
    const calls = { n: 0 }
    migrated.embedRaw = async (texts) => {
      calls.n += 1
      return texts.map(() => new Float32Array([1, 0]))
    }
    await migrated.load()
    assert.equal(migrated.vectors.size, 1)
    assert.equal(calls.n, 0, '明文缓存迁移不应重新 embedding')
    assert.equal(isEncryptedBuffer(await readFile(migrated.fileCachePath)), true)
  })
})

await test('归档重标：加密归档可 dry-run/apply（备份也是加密行），无密钥拒绝', async () => {
  await withTempDir(async (dir) => {
    const key = parseEncryptionKey(generateEncryptionKey())
    const store = new MemoryStore(dir, { encryptionKey: key })
    await store.load()
    await store.archiveTurn(turn(1, 'user', '<system-reminder>注入块', { system_context: false }))
    await store.archiveTurn(turn(2, 'user', '正常用户发言'))
    await assert.rejects(
      () => reclassifySystemContextInArchive(store.archivePath, { apply: false }),
      (error) => error.code === 'ENCRYPTION_KEY_REQUIRED',
    )
    const dry = await reclassifySystemContextInArchive(store.archivePath, { apply: false, key })
    assert.equal(dry.ok, true)
    assert.equal(dry.candidateCount, 1)
    assert.equal(dry.changed, 0)
    const applied = await reclassifySystemContextInArchive(store.archivePath, { apply: true, key })
    assert.equal(applied.ok, true)
    assert.equal(applied.changed, 1)
    assert.ok(applied.backup)
    const backupText = await readFile(applied.backup, 'utf8')
    for (const line of backupText.split('\n').filter((l) => l.trim())) assert.equal(isEncryptedEnvelope(line), true)
    assert.equal(backupText.includes('注入块'), false)
    const entries = await store.readArchiveLines()
    assert.equal(entries[0].system_context, true)
    assert.equal(entries[1].text, '正常用户发言')
    const raw = await readFile(store.archivePath, 'utf8')
    assert.equal(raw.includes('注入块'), false)
  })
})

await test('resolveConfig：security.encryption 默认关闭、字段合并', async () => {
  const base = resolveConfig({})
  assert.equal(base.security.encryption.enabled, false)
  assert.equal(base.security.encryption.keyEnv, 'COMPANION_MEMORY_KEY')
  assert.equal(base.security.encryption.keyFile, '')
  const on = resolveConfig({ security: { encryption: { enabled: true, keyFile: 'enc.key' } } })
  assert.equal(on.security.encryption.enabled, true)
  assert.equal(on.security.encryption.keyFile, 'enc.key')
  assert.equal(on.security.encryption.keyEnv, 'COMPANION_MEMORY_KEY')
})

console.log('')
console.log(`encryption 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
  process.exitCode = 1
}
