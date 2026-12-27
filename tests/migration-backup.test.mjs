/**
 * records.json v1→v2 迁移备份与回退保护测试。
 * 运行：node tests/migration-backup.test.mjs
 * 只使用临时目录与合成数据；不读取真实用户记忆。
 *
 * 覆盖：
 * - v1（含缺 version）首次落盘前逐字节备份为 records.pre-v2.bak.json，records.json 变 v2；
 * - 只读加载不写盘、不创建备份；触发时机是首次写入；
 * - 备份只做一次：再次加载 / 再次保存 / 并发保存 / 已有同名备份都不覆盖；
 * - 仅 v2 的库不创建备份；未来版本文档不降级、不创建备份；
 * - 备份失败（路径被目录占用、磁盘满、写入中途失败）时不改动 records.json，修复后可重试。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { LEGACY_MEMORY_SCHEMA_VERSION, MEMORY_SCHEMA_VERSION } from '../lib/model.js'
import { MemoryStore } from '../lib/store.js'
import { ensurePreMigrationBackup, recordsBackupFileName, recordsBackupPath } from '../lib/store-backup.js'

const BACKUP_NAME = 'records.pre-v2.bak.json'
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
    console.log(`       ${error && error.stack ? error.stack : String(error)}`)
  }
}

async function withTemp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cm-migration-backup-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function legacyRecord(overrides = {}) {
  return {
    id: 'm-legacy-1',
    summary: '合成旧卡',
    status: 'valid',
    tier: 'hot',
    facets: { types: ['fact'] },
    keywords: ['合成'],
    links: [],
    ...overrides,
  }
}

/**
 * 生成 v1 records.json 的原始字节：故意用非标准排版（四空格缩进、CRLF、尾随换行、中文），
 * 这样能证明备份是原文件逐字节副本，而不是重新序列化出来的等价 JSON。
 */
function legacyBytes(records, options = {}) {
  const version = Object.prototype.hasOwnProperty.call(options, 'version') ? options.version : LEGACY_MEMORY_SCHEMA_VERSION
  const doc = { ...(version === undefined ? {} : { version }), updated_at: '2026-12-20T00:00:00.000Z', records }
  return Buffer.from(`${JSON.stringify(doc, null, 4).replace(/\n/g, '\r\n')}\r\n`, 'utf8')
}

async function backupNames(dir) {
  return (await readdir(dir)).filter((name) => name.endsWith('.bak.json')).sort()
}

async function tmpNames(dir) {
  return (await readdir(dir)).filter((name) => name.endsWith('.tmp')).sort()
}

async function pathExists(file) {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error && error.code, code)
    return true
  })
}

console.log('备份命名')
await test('备份命名固定为 records.pre-v2.bak.json，与 records.json 同目录', () => {
  assert.equal(MEMORY_SCHEMA_VERSION, 2)
  assert.equal(recordsBackupFileName(), 'records.pre-v2.bak.json')
  assert.equal(recordsBackupFileName(MEMORY_SCHEMA_VERSION), BACKUP_NAME)
  assert.equal(recordsBackupPath('/tmp/synthetic-data'), path.join('/tmp/synthetic-data', BACKUP_NAME))
})

console.log('v1 首次落盘：备份 + 迁移')
await test('只读加载不写盘不建备份；首次 saveRecords 先逐字节备份原文件，再把 records.json 写成 v2', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes([
      legacyRecord({ id: 'm-1', summary: '旧卡一：事件', facets: { types: ['event'] } }),
      legacyRecord({ id: 'm-2', summary: '旧卡二：方法', facets: { types: ['howto'] }, confidence: 1.5 }),
    ])
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)

    const store = new MemoryStore(dir)
    await store.load()

    // 加载只在内存中迁移：原文件一字未改，备份尚未创建（触发时机是首次写盘）。
    assert.equal(store.recordsMigratedFrom, LEGACY_MEMORY_SCHEMA_VERSION)
    assert.equal(store.recordsDocVersion, MEMORY_SCHEMA_VERSION)
    assert.ok(store.pendingMigrationBackup, 'v1 加载后应记下待备份的原始字节')
    assert.ok(store.pendingMigrationBackup.bytes.equals(originalBytes))
    assert.equal(store.get('m-1').schema_version, 2)
    assert.equal(store.get('m-1').memory_type, 'episodic')
    assert.equal(store.get('m-2').memory_type, 'procedural')
    assert.equal(store.get('m-2').confidence, 1)
    assert.equal(await pathExists(backupFile), false, '只读加载不应创建备份')
    assert.deepEqual(await readFile(recordsPath), originalBytes, '只读加载不应改写 records.json')

    await store.saveRecords()

    // 备份是迁移前原文件的逐字节副本。
    assert.deepEqual(await readFile(backupFile), originalBytes)
    assert.equal(store.pendingMigrationBackup, null, '备份成功后清空待备份状态')
    assert.deepEqual(store.recordsBackup, { file: backupFile, status: 'created', targetVersion: MEMORY_SCHEMA_VERSION })

    // records.json 已迁移为 v2。
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, MEMORY_SCHEMA_VERSION)
    assert.equal(saved.records.length, 2)
    assert.ok(saved.records.every((record) => record.schema_version === 2 && typeof record.memory_type === 'string'))
    assert.equal(saved.records.find((record) => record.id === 'm-1').memory_type, 'episodic')

    // 目录里只有 records.json 与那一份备份，没有残留临时文件。
    assert.deepEqual(await backupNames(dir), [BACKUP_NAME])
    assert.deepEqual(await tmpNames(dir), [])
    assert.deepEqual((await readdir(dir)).sort(), [BACKUP_NAME, 'records.json'].sort())
  })
})

await test('缺 version 的旧文档同样按 v1：首次写入前备份原始字节，落盘为 v2', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes(
      [legacyRecord({ id: 'm-noversion', summary: '缺 version 的合成旧卡', facets: { types: ['howto'] } })],
      { version: undefined },
    )
    // legacyBytes 会写出 version: undefined（JSON.stringify 忽略该键），即文档里没有 version 字段。
    assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(originalBytes.toString('utf8')), 'version'), false)
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)

    const store = new MemoryStore(dir)
    await store.load()
    assert.equal(store.recordsMigratedFrom, LEGACY_MEMORY_SCHEMA_VERSION)
    assert.equal(await pathExists(backupFile), false)
    await store.put({ id: 'm-new', summary: '迁移期间新增的合成卡', status: 'valid', tier: 'hot', keywords: [], links: [] })

    // put() 内部走 saveRecords()，同样会先备份。
    assert.deepEqual(await readFile(backupFile), originalBytes)
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.records.length, 2)
    assert.equal(saved.records.find((record) => record.id === 'm-noversion').memory_type, 'procedural')
    assert.equal(saved.records.find((record) => record.id === 'm-new').schema_version, 2)
  })
})

console.log('备份只做一次、不覆盖')
await test('再次加载与再次写入不覆盖已有备份；v2 重新打开不再触发备份', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes([legacyRecord({ id: 'm-keep', summary: '合成旧卡' })])
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)

    const first = new MemoryStore(dir)
    await first.load()
    await first.saveRecords()
    assert.deepEqual(await readFile(backupFile), originalBytes)

    // 重新打开（此时 records.json 已是 v2）：不再有待备份状态，新增记忆并保存也不动备份。
    const reopened = new MemoryStore(dir)
    await reopened.load()
    assert.equal(reopened.recordsMigratedFrom, null)
    assert.equal(reopened.pendingMigrationBackup, null)
    assert.equal(reopened.recordsDocVersion, 2)
    await reopened.put({ id: 'm-after', summary: '迁移后新增的合成卡', status: 'valid', tier: 'hot', keywords: [], links: [] })
    assert.deepEqual(await readFile(backupFile), originalBytes, '迁移后再次写入不应改写备份')
    await reopened.saveRecords()
    assert.deepEqual(await readFile(backupFile), originalBytes)
    assert.deepEqual(await backupNames(dir), [BACKUP_NAME], '不应出现第二份备份')
    assert.deepEqual(await tmpNames(dir), [])

    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, 2)
    assert.deepEqual(saved.records.map((record) => record.id).sort(), ['m-after', 'm-keep'])
  })
})

await test('已有同名备份绝不被覆盖（即使 records.json 仍是 v1），迁移照常落盘 v2', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes([legacyRecord({ id: 'm-v1', summary: '仍是 v1 的合成卡' })])
    const existingBackup = Buffer.from('{"note":"合成：用户已有的同名备份，必须原样保留"}\r\n', 'utf8')
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)
    await writeFile(backupFile, existingBackup)

    const store = new MemoryStore(dir)
    await store.load()
    await store.saveRecords()

    // 既有备份原样保留；records.json 依然正常迁移到 v2。
    assert.deepEqual(await readFile(backupFile), existingBackup)
    assert.equal(store.recordsBackup.status, 'exists')
    assert.equal(store.recordsBackup.file, backupFile)
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.records[0].schema_version, 2)
    assert.deepEqual(await backupNames(dir), [BACKUP_NAME])
    assert.deepEqual(await tmpNames(dir), [])
  })
})

await test('同一实例并发首次保存：只产生一份备份，内容仍是原始 v1 字节', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes([
      legacyRecord({ id: 'm-a', summary: '并发合成卡 A', facets: { types: ['fact'] } }),
      legacyRecord({ id: 'm-b', summary: '并发合成卡 B', facets: { types: ['event'] } }),
    ])
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)

    const store = new MemoryStore(dir)
    await store.load()
    await Promise.all([store.saveRecords(), store.saveRecords(), store.saveRecords()])

    assert.deepEqual(await readFile(backupFile), originalBytes)
    assert.deepEqual(await backupNames(dir), [BACKUP_NAME])
    assert.deepEqual(await tmpNames(dir), [])
    assert.equal(store.pendingMigrationBackup, null)
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.records.length, 2)
  })
})

console.log('v2 / 未来版本')
await test('只有 v2 的库（或空目录）不创建备份、不产生临时文件', async () => {
  await withTemp(async (dir) => {
    const v2Doc = {
      version: MEMORY_SCHEMA_VERSION,
      updated_at: '2026-12-21T00:00:00.000Z',
      records: [
        legacyRecord({ id: 'm-v2', summary: '已是 v2 的合成卡', schema_version: 2, memory_type: 'semantic' }),
        // 文档已是 v2 但记录缺模型字段：只在内存中规范化，不触发迁移备份。
        legacyRecord({ id: 'm-v2-incomplete', summary: 'v2 文档里缺字段的合成卡' }),
      ],
    }
    const recordsPath = path.join(dir, 'records.json')
    await writeFile(recordsPath, Buffer.from(`${JSON.stringify(v2Doc, null, 2)}\n`, 'utf8'))

    const store = new MemoryStore(dir)
    await store.load()
    assert.equal(store.recordsMigratedFrom, null)
    assert.equal(store.pendingMigrationBackup, null)
    assert.equal(store.recordsDocVersion, 2)
    await store.put({ id: 'm-v2-new', summary: 'v2 库新增合成卡', status: 'valid', tier: 'hot', keywords: [], links: [] })
    await store.saveRecords()

    assert.deepEqual(await backupNames(dir), [])
    assert.deepEqual(await tmpNames(dir), [])
    assert.deepEqual((await readdir(dir)).sort(), ['records.json'], 'v2 库不应多出任何备份文件')
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.records.length, 3)
    assert.ok(saved.records.every((record) => record.schema_version === 2 && typeof record.memory_type === 'string'))
  })

  await withTemp(async (dir) => {
    // 全新空目录：没有旧文件可备份，也不应创建备份。
    const store = new MemoryStore(dir)
    await store.load()
    await store.put({ id: 'm-empty-new', summary: '新库第一张合成卡', status: 'valid', tier: 'hot', keywords: [], links: [] })
    assert.deepEqual(await backupNames(dir), [])
    assert.deepEqual(await tmpNames(dir), [])
    assert.deepEqual((await readdir(dir)).sort(), ['records.json'])
  })
})

await test('未来版本文档（v3）不降级、不创建备份；落盘后版本与未来记录原样保留', async () => {
  await withTemp(async (dir) => {
    const futureRecord = {
      id: 'm-future',
      summary: '未来 schema 的合成卡',
      status: 'valid',
      tier: 'hot',
      schema_version: MEMORY_SCHEMA_VERSION + 2,
      memory_type: 'quantum',
      confidence: 7,
      extensions: { future: { keep: true } },
    }
    const originalBytes = Buffer.from(
      JSON.stringify({
        version: MEMORY_SCHEMA_VERSION + 1,
        updated_at: '2026-12-22T00:00:00.000Z',
        records: [futureRecord, legacyRecord({ id: 'm-old', summary: '同一文档里的旧卡', facets: { types: ['howto'] } })],
      }),
      'utf8',
    )
    const recordsPath = path.join(dir, 'records.json')
    const beforeFuture = JSON.stringify(futureRecord)
    await writeFile(recordsPath, originalBytes)

    const store = new MemoryStore(dir)
    await store.load()
    assert.equal(store.recordsMigratedFrom, null)
    assert.equal(store.pendingMigrationBackup, null)
    assert.equal(store.recordsDocVersion, MEMORY_SCHEMA_VERSION + 1, '未来版本文档版本不被降低')
    assert.equal(JSON.stringify(store.get('m-future')), beforeFuture, '未来版本记录原样保留、不被规范化')
    assert.equal(store.get('m-old').schema_version, 2)
    assert.equal(store.get('m-old').memory_type, 'procedural')

    await store.saveRecords()
    assert.deepEqual(await backupNames(dir), [], '未来版本库不应创建 pre-v2 备份')
    assert.deepEqual(await tmpNames(dir), [])
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, MEMORY_SCHEMA_VERSION + 1)
    assert.equal(saved.version === MEMORY_SCHEMA_VERSION, false)
    assert.equal(JSON.stringify(saved.records.find((record) => record.id === 'm-future')), beforeFuture)
    assert.equal(saved.records.find((record) => record.id === 'm-old').schema_version, 2)

    // 重新打开：仍是未来版本，记录不变，也不会补建备份。
    const reopened = new MemoryStore(dir)
    await reopened.load()
    assert.equal(reopened.recordsDocVersion, MEMORY_SCHEMA_VERSION + 1)
    assert.equal(reopened.pendingMigrationBackup, null)
    assert.equal(JSON.stringify(reopened.get('m-future')), beforeFuture)
    await reopened.saveRecords()
    assert.deepEqual(await backupNames(dir), [])
    assert.equal(JSON.parse(await readFile(recordsPath, 'utf8')).version, MEMORY_SCHEMA_VERSION + 1)
  })

  await withTemp(async (dir) => {
    // v2 文档里混入未来记录：文档不是旧版，不建备份；未来记录也不被改写。
    const futureRecord = {
      id: 'm-v2-future-record',
      summary: 'v2 文档里的未来记录',
      status: 'valid',
      tier: 'hot',
      schema_version: MEMORY_SCHEMA_VERSION + 7,
      memory_type: 'future_kind',
    }
    const beforeFuture = JSON.stringify(futureRecord)
    const recordsPath = path.join(dir, 'records.json')
    await writeFile(recordsPath, JSON.stringify({ version: 2, records: [futureRecord] }), 'utf8')

    const store = new MemoryStore(dir)
    await store.load()
    assert.equal(store.pendingMigrationBackup, null)
    assert.equal(JSON.stringify(store.get('m-v2-future-record')), beforeFuture)
    await store.saveRecords()
    assert.deepEqual(await backupNames(dir), [])
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(JSON.stringify(saved.records[0]), beforeFuture)
  })
})

console.log('备份失败保护')
await test('备份路径被目录占用：保存失败且 records.json 保持 v1 原样；解除占用后重试成功', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes([legacyRecord({ id: 'm-protect', summary: '受保护的合成旧卡' })])
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)
    await mkdir(backupFile)

    const store = new MemoryStore(dir)
    await store.load()
    await rejectsWithCode(store.saveRecords(), 'BACKUP_PATH_NOT_FILE')

    // 备份失败：不写 records.json，原文件逐字节不变；待备份状态保留，目录没被当成备份用掉。
    assert.deepEqual(await readFile(recordsPath), originalBytes, '备份失败时原文件必须保持不变')
    assert.ok(store.pendingMigrationBackup, '备份失败后应保留待备份状态以便重试')
    assert.equal(store.recordsBackup, null)
    assert.equal((await stat(backupFile)).isDirectory(), true)
    assert.deepEqual(await tmpNames(dir), [], '失败的备份不应留下临时文件')
    assert.deepEqual((await readdir(dir)).sort(), [BACKUP_NAME, 'records.json'].sort())

    // 解除占用后重试：备份建立、记录落盘 v2，内存里的迁移结果不丢。
    await rm(backupFile, { recursive: true, force: true })
    await store.saveRecords()
    assert.deepEqual(await readFile(backupFile), originalBytes)
    assert.equal(store.recordsBackup.status, 'created')
    assert.equal(store.pendingMigrationBackup, null)
    const saved = JSON.parse(await readFile(recordsPath, 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.records[0].schema_version, 2)
    assert.deepEqual(await tmpNames(dir), [])
  })
})

await test('备份临时文件写入失败（磁盘满）：抛错、不留下备份或临时文件，原文件不动', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes([legacyRecord({ id: 'm-nospace', summary: '磁盘满场景的合成旧卡' })])
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)

    // 通过注入 io 模拟临时文件写入时磁盘满；其余文件操作走真实文件系统。
    const io = {
      ...fs,
      open: async (file, flags) => {
        if (String(file).endsWith('.tmp')) {
          const error = new Error('合成故障：磁盘已满')
          error.code = 'ENOSPC'
          throw error
        }
        return fs.open(file, flags)
      },
    }
    await assert.rejects(
      ensurePreMigrationBackup({ dir, targetVersion: MEMORY_SCHEMA_VERSION, bytes: originalBytes, io }),
      /磁盘已满/,
    )
    assert.equal(await pathExists(backupFile), false, '写入失败不应留下备份文件')
    assert.deepEqual(await tmpNames(dir), [], '写入失败后应清理临时文件')
    assert.deepEqual(await readFile(recordsPath), originalBytes)

    // 同一目录换回真实 io 重试：备份成功且逐字节一致。
    const result = await ensurePreMigrationBackup({ dir, targetVersion: MEMORY_SCHEMA_VERSION, bytes: originalBytes })
    assert.equal(result.status, 'created')
    assert.deepEqual(await readFile(backupFile), originalBytes)
    assert.deepEqual(await backupNames(dir), [BACKUP_NAME])
    assert.deepEqual(await tmpNames(dir), [])
  })
})

await test('备份写入中途失败（硬链接不可用 + 独占写入半途失败）：不留下半截备份，重试后得到完整备份', async () => {
  await withTemp(async (dir) => {
    const originalBytes = legacyBytes([legacyRecord({ id: 'm-half', summary: '写入中断的合成旧卡' })])
    const recordsPath = path.join(dir, 'records.json')
    const backupFile = path.join(dir, BACKUP_NAME)
    await writeFile(recordsPath, originalBytes)

    // 模拟：文件系统不支持硬链接，退回独占写入；写入只写了前 3 个字节就失败。
    const io = {
      ...fs,
      link: async () => {
        const error = new Error('合成故障：文件系统不支持硬链接')
        error.code = 'EXDEV'
        throw error
      },
      open: async (file, flags) => {
        const handle = await fs.open(file, flags)
        if (String(file) === backupFile) {
          return {
            writeFile: async (bytes) => {
              await handle.writeFile(bytes.subarray(0, 3))
              const error = new Error('合成故障：写入中途失败')
              error.code = 'ENOSPC'
              throw error
            },
            sync: async () => {},
            close: async () => handle.close(),
          }
        }
        return handle
      },
    }
    await rejectsWithCode(
      ensurePreMigrationBackup({ dir, targetVersion: MEMORY_SCHEMA_VERSION, bytes: originalBytes, io }),
      'ENOSPC',
    )

    // 半截文件被清理：不会留下会被误当成“已有备份”的残缺文件，也不会留下临时文件。
    assert.equal(await pathExists(backupFile), false)
    assert.deepEqual(await backupNames(dir), [])
    assert.deepEqual(await tmpNames(dir), [])
    assert.deepEqual(await readFile(recordsPath), originalBytes)

    const result = await ensurePreMigrationBackup({ dir, targetVersion: MEMORY_SCHEMA_VERSION, bytes: originalBytes })
    assert.equal(result.status, 'created')
    assert.deepEqual(await readFile(backupFile), originalBytes)
    assert.deepEqual(await backupNames(dir), [BACKUP_NAME])
    assert.deepEqual(await tmpNames(dir), [])
  })
})

console.log('')
console.log(`migration-backup 测试结果：${passed} 通过 / ${failed} 失败`)
if (failed > 0) {
  for (const failure of failures) console.log(` - ${failure.name}: ${failure.message}`)
  process.exit(1)
}
console.log('全部通过 ✅')
