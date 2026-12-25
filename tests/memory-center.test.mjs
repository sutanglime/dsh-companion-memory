/**
 * P4-1 M1（原 P2-5） 测试：作用域解析 + MemoryCenter 物理隔离 + 带作用域的灵魂导出/导入 + 审计 + 工具侧导入校验。
 * 运行：node tests/memory-center.test.mjs
 * 全部使用临时目录与合成数据，不读取真实记忆。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MemoryStore } from '../lib/store.js'
import { MemoryCenter } from '../lib/memory-center.js'
import { DEFAULT_SCOPE, ScopeError, formatScope, isValidScope, metaDir, parseScope, resolveScopeDir } from '../lib/scopes.js'
import { SoulError, exportSoul, parseSoul, serializeSoul, validateSoul } from '../lib/transfer.js'
import { buildSnapshot, recallByCue, resolveConfig } from '../lib/engine.js'
import { registerMemoryTools } from '../lib/tools.js'

const NOW = Date.parse('2026-12-25T12:00:00.000Z')
const CONFIG = resolveConfig({})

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

async function withTemp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-center-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function card(id, summary, overrides = {}) {
  return {
    id,
    owner_id: 'local-user',
    scope_id: 'companion',
    fact_key: null,
    topic_id: 'topic',
    summary,
    source_refs: [{ event_id: 'e1', excerpt: summary }],
    created_at: new Date(NOW - 3600000).toISOString(),
    last_user_mention_at: new Date(NOW - 3600000).toISOString(),
    mention_events: [],
    ongoing_until: null,
    pinned: false,
    recall_only: false,
    tier: 'hot',
    stage: 'detail',
    status: 'valid',
    supersedes: null,
    keywords: ['蓝莓', '阳台'],
    links: [],
    heat: 0.6,
    heat_at: new Date(NOW - 3600000).toISOString(),
    facets: {
      types: ['fact'],
      occurred_time: { start: null, end: null, precision: 'unknown' },
      places: [],
      people: [],
      objects: [{ name: '蓝莓' }],
      topics: ['阳台'],
    },
    ...overrides,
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

console.log('作用域解析与目录映射')
await test('parseScope/formatScope：四种作用域合法、统一小写', () => {
  assert.deepEqual(parseScope('private:Local-User'), { scope: 'private:local-user', kind: 'private', id: 'local-user' })
  assert.equal(parseScope('GROUP:123456').scope, 'group:123456')
  assert.equal(formatScope('shared', 'Alice-1'), 'shared:alice-1')
  assert.equal(formatScope('persona', 'feiyu'), 'persona:feiyu')
  assert.equal(parseScope('group:001').id, '001')
  assert.equal(isValidScope('private:local-user'), true)
  assert.equal(isValidScope('group:'), false)
})

await test('parseScope：非法 kind / id / 路径穿越与类型错误全部拒绝', () => {
  const cases = [
    ['private:', 'BAD_SCOPE'],
    ['private', 'BAD_SCOPE'],
    ['a:b:c', 'BAD_SCOPE'],
    ['', 'BAD_SCOPE'],
    ['other:x', 'BAD_SCOPE_KIND'],
    ['group:../x', 'BAD_SCOPE_ID'],
    ['group:a/b', 'BAD_SCOPE_ID'],
    ['group:a\\b', 'BAD_SCOPE_ID'],
    ['group:..', 'BAD_SCOPE_ID'],
    ['group:_hidden', 'BAD_SCOPE_ID'],
    ['group:a b', 'BAD_SCOPE_ID'],
    ['group:' + 'a'.repeat(65), 'BAD_SCOPE_ID'],
    ['private:中文', 'BAD_SCOPE_ID'],
  ]
  for (const [value, code] of cases) {
    assert.throws(
      () => parseScope(value),
      (error) => error instanceof ScopeError && error.code === code,
      `应拒绝 ${JSON.stringify(value)} / ${code}`,
    )
  }
  assert.throws(() => parseScope(123), (error) => error instanceof ScopeError && error.code === 'BAD_SCOPE')
})

await test('目录映射：默认 private 用根目录，其他作用域用独立子目录，不越界', () => {
  const root = path.join(tmpdir(), 'cm-scope-root')
  assert.equal(resolveScopeDir(root, 'private:local-user'), path.resolve(root))
  assert.equal(resolveScopeDir(root, 'group:123456'), path.join(path.resolve(root), 'scopes', 'group', '123456'))
  assert.equal(resolveScopeDir(root, 'shared:local-user'), path.join(path.resolve(root), 'scopes', 'shared', 'local-user'))
  assert.equal(resolveScopeDir(root, 'persona:feiyu'), path.join(path.resolve(root), 'scopes', 'persona', 'feiyu'))
  assert.equal(resolveScopeDir(root, 'private:alice'), path.join(path.resolve(root), 'scopes', 'private', 'alice'))
  assert.equal(metaDir(root), path.join(path.resolve(root), 'scopes', '_meta'))
  // 自定义默认 private owner：自身用根目录，其他 private owner 仍进子目录
  assert.equal(resolveScopeDir(root, 'private:alice', { defaultScope: 'private:alice' }), path.resolve(root))
  assert.throws(() => resolveScopeDir(root, 'group:../escape'), (error) => error instanceof ScopeError)
  assert.throws(() => new MemoryCenter(''), (error) => error instanceof ScopeError)
  assert.throws(() => new MemoryCenter(root, { defaultScope: 'group:1' }), (error) => error instanceof ScopeError && error.code === 'BAD_DEFAULT_SCOPE')
})

console.log('MemoryCenter：物理隔离')
await test('private / groupA / groupB 的记录、实体、归档、召回与快照互不可见', async () => {
  await withTemp(async (root) => {
    const center = new MemoryCenter(root)
    assert.equal(center.defaultScope, DEFAULT_SCOPE)
    const priv = await center.storeFor('private:local-user')
    const groupA = await center.storeFor('group:123456')
    const groupB = await center.storeFor('group:654321')

    assert.equal(priv.scope, 'private:local-user')
    assert.equal(groupA.scope, 'group:123456')
    assert.notEqual(priv, groupA)
    assert.notEqual(groupA, groupB)

    await priv.put(card('m-private', '阳台上的蓝莓熟了，私聊记录'))
    priv.state.entity = { ...priv.state.entity, base_persona: 'AUDIT-SENTINEL-PERSONA-PRIVATE', current_state: '私聊状态', state_version: 2 }
    await priv.saveState()
    await priv.archiveTurn({ kind: 'turn', session_id: 's-private', seq: 1, at: '2026-12-25T00:00:00.000Z', speaker: 'user', text: '阳台上的蓝莓熟了' })

    await groupA.put(card('m-group-a', '阳台上的蓝莓熟了，A 群记录'))
    groupA.state.entity = { ...groupA.state.entity, base_persona: 'AUDIT-SENTINEL-PERSONA-GROUP', current_state: 'A 群状态', state_version: 3 }
    await groupA.saveState()
    await groupA.archiveTurn({ kind: 'turn', session_id: 's-group-a', seq: 1, at: '2026-12-25T00:00:00.000Z', speaker: 'user', text: 'A 群的蓝莓' })

    await groupB.put(card('m-group-b', '阳台上的蓝莓熟了，B 群记录'))

    // records 隔离
    assert.deepEqual(priv.list().map((r) => r.id), ['m-private'])
    assert.deepEqual(groupA.list().map((r) => r.id), ['m-group-a'])
    assert.deepEqual(groupB.list().map((r) => r.id), ['m-group-b'])
    assert.equal(priv.get('m-group-a'), undefined)
    assert.equal(groupA.get('m-private'), undefined)
    assert.equal(priv.state.entity.base_persona, 'AUDIT-SENTINEL-PERSONA-PRIVATE')
    assert.equal(groupA.state.entity.base_persona, 'AUDIT-SENTINEL-PERSONA-GROUP')

    // 归档隔离
    assert.deepEqual((await priv.readArchiveLines()).map((e) => e.session_id), ['s-private'])
    assert.deepEqual((await groupA.readArchiveLines()).map((e) => e.session_id), ['s-group-a'])
    assert.deepEqual(await groupB.readArchiveLines(), [])

    // 召回隔离：同一线索各自只命中自己
    for (const [store, expectedId] of [
      [priv, 'm-private'],
      [groupA, 'm-group-a'],
      [groupB, 'm-group-b'],
    ]) {
      const recalled = recallByCue(store, '阳台 蓝莓', CONFIG, NOW)
      assert.ok(recalled.items.length > 0, `${store.scope} 应命中自己的卡片`)
      assert.ok(recalled.items.every((item) => item.record.id === expectedId), `${store.scope} 只应看到 ${expectedId}`)
      assert.ok(recalled.candidates.every((item) => item.id === expectedId))
    }

    // 快照隔离
    for (const [store, expectedId] of [
      [priv, 'm-private'],
      [groupA, 'm-group-a'],
      [groupB, 'm-group-b'],
    ]) {
      const snapshot = buildSnapshot(store, CONFIG, NOW)
      const ids = [...snapshot.pinned, ...snapshot.hot].map((item) => item.id)
      assert.ok(ids.includes(expectedId))
      assert.ok(ids.every((id) => id === expectedId))
    }

    // 落盘位置与内容隔离
    const rootRecords = await readFile(path.join(root, 'records.json'), 'utf8')
    const groupRecords = await readFile(path.join(root, 'scopes', 'group', '123456', 'records.json'), 'utf8')
    assert.ok(rootRecords.includes('m-private'))
    assert.ok(!rootRecords.includes('m-group-a'))
    assert.ok(groupRecords.includes('m-group-a'))
    assert.ok(!groupRecords.includes('m-private'))

    // listScopes 包含默认与已创建作用域
    const scopes = await center.listScopes()
    assert.ok(scopes.includes('private:local-user'))
    assert.ok(scopes.includes('group:123456'))
    assert.ok(scopes.includes('group:654321'))
    assert.ok(!scopes.some((s) => s.includes('_meta')))
  })
})

await test('storeFor 缓存同一实例；大小写归一；不同中心读同一根目录结果一致', async () => {
  await withTemp(async (root) => {
    const center = new MemoryCenter(root)
    const a = await center.storeFor('GROUP:123456')
    const b = await center.storeFor('group:123456')
    assert.equal(a, b)
    await a.put(card('m-shared-file', '落盘共享'))
    const center2 = new MemoryCenter(root)
    const c = await center2.storeFor('group:123456')
    assert.notEqual(a, c)
    assert.equal(c.get('m-shared-file').summary, '落盘共享')
    assert.equal(c.scope, 'group:123456')
  })
})

console.log('带作用域的灵魂导出 / 导入与旧文档规则')
await test('exportScope 自动写 scope；serialize/parse 保留 scope；非法 scope 被拒绝', async () => {
  await withTemp(async (root) => {
    const center = new MemoryCenter(root)
    const priv = await center.storeFor('private:local-user')
    await priv.put(card('m-soul', '灵魂测试卡'))
    await priv.saveState()
    const doc = await center.exportScope('private:local-user', { now: NOW })
    assert.equal(doc.scope, 'private:local-user')
    const text = serializeSoul(doc)
    assert.equal(parseSoul(text).scope, 'private:local-user')
    assert.equal(validateSoul({ ...doc, scope: 'Private:Local-User' }).scope, 'private:local-user')
    assert.throws(() => validateSoul({ ...doc, scope: 'group:../bad' }), (error) => error instanceof SoulError && error.code === 'BAD_SCOPE')
    assert.throws(() => validateSoul({ ...doc, scope: '' }), (error) => error instanceof SoulError && error.code === 'BAD_SCOPE')
    assert.throws(() => exportSoul(priv, { scope: 'not-a-scope' }), (error) => error instanceof SoulError && error.code === 'BAD_SCOPE')
    // 带 store.scope 的 store 直接 exportSoul 也带 scope
    const direct = exportSoul(priv, { now: NOW })
    assert.equal(direct.scope, 'private:local-user')
    // 未绑定作用域的旧 store 不写 scope
    const raw = new MemoryStore(path.join(root, 'legacy-raw'))
    await raw.load()
    const legacy = exportSoul(raw, { now: NOW })
    assert.equal('scope' in legacy, false)
  })
})

await test('importScope：作用域不一致拒绝且不改目标；同作用域跨目录 roundtrip 成功', async () => {
  await withTemp(async (rootA) => {
    await withTemp(async (rootB) => {
      const a = new MemoryCenter(rootA)
      const groupA = await a.storeFor('group:123456')
      await groupA.put(card('m-group', '群里的记忆'))
      groupA.state.entity = { ...groupA.state.entity, base_persona: '群公共设定', current_state: '群里状态', state_version: 4 }
      await groupA.saveState()
      const groupDoc = await a.exportScope('group:123456', { now: NOW })

      const priv = await a.storeFor('private:local-user')
      await priv.put(card('m-keep', '默认私聊保留'))
      await priv.saveState()
      await assert.rejects(
        () => a.importScope('private:local-user', groupDoc, { mode: 'merge' }),
        (error) => error instanceof ScopeError && error.code === 'SCOPE_MISMATCH',
      )
      assert.deepEqual(priv.list().map((r) => r.id), ['m-keep'])

      const b = new MemoryCenter(rootB)
      const result = await b.importScope('group:123456', groupDoc, { mode: 'replace', confirm: true, reason: '测试跨目录恢复', now: NOW })
      assert.equal(result.ok, true)
      assert.equal(result.scope, 'group:123456')
      assert.equal(result.counts.imported, 1)
      const imported = await b.storeFor('group:123456')
      assert.equal(imported.get('m-group').summary, '群里的记忆')
      assert.equal(imported.state.entity.base_persona, '群公共设定')
      assert.equal(imported.state.entity.state_version, 4)
      // 目标中心的默认 private 不受影响
      const defaultStore = await b.storeFor('private:local-user')
      assert.equal(defaultStore.size(), 0)
      assert.equal(defaultStore.state.entity.base_persona, '')
      // 作用域目录物理落盘
      assert.ok((await b.listScopes()).includes('group:123456'))
      const file = await readFile(path.join(rootB, 'scopes', 'group', '123456', 'records.json'), 'utf8')
      assert.ok(file.includes('m-group'))
    })
  })
})

await test('旧的无 scope 文档：只能进默认作用域；其他作用域需显式 allowUnscoped', async () => {
  await withTemp(async (root) => {
    const legacyDir = path.join(root, 'legacy')
    const raw = new MemoryStore(legacyDir)
    await raw.load()
    await raw.put(card('m-legacy', '旧灵魂卡'))
    await raw.saveState()
    const legacy = exportSoul(raw, { now: NOW })
    assert.equal('scope' in legacy, false)

    const center = new MemoryCenter(root)
    const defaultResult = await center.importScope('private:local-user', legacy, { mode: 'merge' })
    assert.equal(defaultResult.counts.imported, 1)
    await assert.rejects(
      () => center.importScope('group:999', legacy, { mode: 'merge' }),
      (error) => error instanceof ScopeError && error.code === 'SCOPE_REQUIRED',
    )
    const forced = await center.importScope('group:999', legacy, { mode: 'merge', allowUnscoped: true })
    assert.equal(forced.counts.imported, 1)
    assert.ok((await (await center.storeFor('group:999')).get('m-legacy')) !== undefined)
  })
})

console.log('审计')
await test('export/import 写审计；审计只含结构化字段，不写正文/人格/reason；readAudit 限量', async () => {
  await withTemp(async (root) => {
    const center = new MemoryCenter(root)
    const priv = await center.storeFor('private:local-user')
    await priv.put(card('m-audit', 'AUDIT-SENTINEL-SUMMARY 不应该出现在审计里'))
    priv.state.entity = { ...priv.state.entity, base_persona: 'AUDIT-SENTINEL-PERSONA', current_state: '状态', state_version: 2 }
    await priv.saveState()
    const doc = await center.exportScope('private:local-user', { now: NOW, actor: 'owner-1' })
    await center.importScope('private:local-user', doc, {
      mode: 'merge',
      now: NOW,
      actor: 'owner-2',
      reason: 'AUDIT-SENTINEL-REASON 不要写进审计',
    })
    const audit = await center.readAudit()
    assert.deepEqual(audit.map((e) => e.action), ['export', 'import'])
    assert.equal(audit[0].scope, 'private:local-user')
    assert.equal(audit[0].actor, 'owner-1')
    assert.equal(audit[0].counts.records, 1)
    assert.equal(audit[1].mode, 'merge')
    const text = await readFile(path.join(metaDir(root), 'audit.jsonl'), 'utf8')
    assert.ok(!text.includes('AUDIT-SENTINEL'))
    assert.ok(!text.includes('AUDIT-SENTINEL-REASON'))
    for (const entry of audit) {
      for (const key of Object.keys(entry)) {
        assert.ok(['at', 'actor', 'action', 'scope', 'mode', 'counts'].includes(key), `审计字段意外：${key}`)
      }
    }
    assert.deepEqual((await center.readAudit(1)).map((e) => e.action), ['import'])
    // 审计文件在中心元数据目录，不在任何作用域目录
    assert.ok(path.dirname(path.join(metaDir(root), 'audit.jsonl')) === metaDir(root))
  })
})

console.log('工具侧作用域校验')
await test('memory_import 在绑定了 scope 的 store 上拒绝跨作用域 soul 与无 scope 旧文档', async () => {
  await withTemp(async (root) => {
    const center = new MemoryCenter(root)
    const group = await center.storeFor('group:123456')
    const groupDoc = await center.exportScope('group:123456', { now: NOW })

    const priv = await center.storeFor('private:local-user')
    await priv.put(card('m-tool-private', '私聊内容'))
    await priv.saveState()
    const privDoc = await center.exportScope('private:local-user', { now: NOW })

    const raw = new MemoryStore(path.join(root, 'legacy-tool'))
    await raw.load()
    await raw.put(card('m-legacy-tool', '旧文档'))
    await raw.saveState()
    const legacy = exportSoul(raw, { now: NOW })

    const { ctx, tools } = fakeToolCtx()
    registerMemoryTools(ctx, {
      store: group,
      config: CONFIG,
      runLifecycle: () => ({ changes: [], pinOverflow: [], hotPoolSize: 0 }),
      recallState: { items: [] },
      archive: null,
      archiveIndex: null,
      vectorIndex: null,
      extract: null,
    })
    const memoryImport = tools.get('memory_import')
    const mismatch = await memoryImport.execute({ soul: serializeSoul(privDoc), mode: 'merge' })
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.error.code, 'SCOPE_MISMATCH')
    assert.equal(group.size(), 0)
    const missing = await memoryImport.execute({ soul: serializeSoul(legacy), mode: 'merge' })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'SCOPE_REQUIRED')
    assert.equal(group.size(), 0)
    const own = await memoryImport.execute({ soul: serializeSoul(groupDoc), mode: 'replace', confirm: true, reason: '测试本作用域恢复' })
    assert.equal(own.ok, true)
    assert.equal(own.scope, 'group:123456')
  })
})

await test('listScopes 忽略非作用域目录；MemoryCenter 关闭缓存后可重新加载', async () => {
  await withTemp(async (root) => {
    const center = new MemoryCenter(root)
    const group = await center.storeFor('group:777')
    await group.put(card('m-777', '重新加载'))
    await center.close()
    const again = await center.storeFor('group:777')
    assert.notEqual(group, again)
    assert.equal(again.get('m-777').summary, '重新加载')
    await mkdir(path.join(root, 'scopes', 'group', 'Bad Name'), { recursive: true })
    await writeFile(path.join(root, 'scopes', 'group', 'Bad Name', 'x.txt'), 'not-a-scope', 'utf8')
    const scopes = await center.listScopes()
    assert.ok(scopes.includes('group:777'))
    assert.ok(!scopes.some((s) => s.includes('bad')))
  })
})

console.log('')
console.log(`memory-center 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
