/**
 * records.json 迁移前备份（v1 → v2 首次落盘前）。
 *
 * 约定：
 * - 备份文件名固定为 records.pre-v<目标版本>.bak.json（当前即 records.pre-v2.bak.json），
 *   与 records.json 同目录；默认数据目录是 $DSH_HOME/companion-memory，作用域库在各自目录。
 * - 只在「原文件是旧版（version 1 或缺省 version）且即将首次以当前模型版本落盘」时创建一次；
 *   v2 及更高版本的库不创建备份、也不降级。
 * - 已有备份文件绝不覆盖（视为已备份）；新备份先写临时文件并 fsync，再通过硬链接独占落位，
 *   中途失败不会留下半截备份（不支持硬链接的文件系统退回 open('wx') 独占创建）。
 * - 备份失败时抛错，由调用方（MemoryStore.saveRecords）在写 records.json 之前中止，
 *   原始文件保持不变；待备份状态保留，下次保存会重试备份。
 *
 * 本模块只负责文件层面的备份与命名，不决定何时触发迁移；触发时机见 lib/store.js。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { MEMORY_SCHEMA_VERSION } from './model.js'

let sequence = 0

/** 迁移前备份的文件名（按目标文档版本命名，当前目标是 v2 → records.pre-v2.bak.json）。 */
export function recordsBackupFileName(targetVersion = MEMORY_SCHEMA_VERSION) {
  return `records.pre-v${targetVersion}.bak.json`
}

/** 迁移前备份的完整路径：与 records.json 同目录。 */
export function recordsBackupPath(dir, targetVersion = MEMORY_SCHEMA_VERSION) {
  return path.join(dir, recordsBackupFileName(targetVersion))
}

async function statOrNull(file, io) {
  try {
    return await io.stat(file)
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null
    throw error
  }
}

function backupPathNotFile(file) {
  const error = new Error(`迁移前备份路径已存在但不是普通文件，拒绝覆盖：${file}`)
  error.code = 'BACKUP_PATH_NOT_FILE'
  error.path = file
  return error
}

/**
 * 独占写入（open 'wx'）：只用于目标文件确认不存在或文件系统不支持硬链接的场景。
 * 失败时只清理本次创建出来的文件，已有文件绝不动。
 */
async function writeBackupExclusive(file, bytes, targetVersion, io) {
  let handle = null
  let created = false
  try {
    handle = await io.open(file, 'wx')
    created = true
    await handle.writeFile(bytes)
    await handle.sync().catch(() => {})
    await handle.close()
    handle = null
    return { file, status: 'created', targetVersion }
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    if (created) await io.rm(file, { force: true }).catch(() => {})
    const info = await statOrNull(file, io).catch(() => null)
    if (info && info.isFile()) return { file, status: 'exists', targetVersion }
    if (info) throw backupPathNotFile(file)
    throw error
  }
}

/**
 * 把迁移前的 records.json 原始字节备份到同目录（只做一次，不覆盖已有备份）。
 *
 * 返回 { file, status: 'created' | 'exists', targetVersion }：
 * - created：本次新建了备份；
 * - exists：该路径已有普通文件（既有备份），原样保留、不覆盖。
 * 其他情况抛错（权限 / 磁盘空间 / 路径被非普通文件占用等），调用方不应继续改写 records.json。
 *
 * @param {{ dir: string, targetVersion?: number, bytes: Uint8Array, io?: typeof fs }} options
 */
export async function ensurePreMigrationBackup({ dir, targetVersion = MEMORY_SCHEMA_VERSION, bytes, io = fs }) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('ensurePreMigrationBackup 需要迁移前原始文件字节（Buffer / Uint8Array）。')
  }
  const file = recordsBackupPath(dir, targetVersion)

  const existing = await statOrNull(file, io)
  if (existing) {
    if (existing.isFile()) return { file, status: 'exists', targetVersion }
    throw backupPathNotFile(file)
  }

  // 先完整写入临时文件并 fsync，再硬链接到最终路径：目标已存在时 link 报 EEXIST，
  // 绝不覆盖旧备份；进程中途被杀也只会留下临时文件，不会留下半截备份。
  sequence = (sequence + 1) % 1000000000
  const tmp = `${file}.${process.pid}.${sequence}.tmp`
  let handle = null
  try {
    handle = await io.open(tmp, 'wx')
    await handle.writeFile(bytes)
    await handle.sync().catch(() => {})
    await handle.close()
    handle = null
    try {
      await io.link(tmp, file)
      return { file, status: 'created', targetVersion }
    } catch (linkError) {
      const after = await statOrNull(file, io).catch(() => null)
      if (after && after.isFile()) return { file, status: 'exists', targetVersion }
      if (after) throw backupPathNotFile(file)
      // 某些文件系统不支持硬链接（或目标在检查后被并发创建又删除）：退回独占创建。
      return await writeBackupExclusive(file, bytes, targetVersion, io)
    }
  } finally {
    if (handle) await handle.close().catch(() => {})
    await io.rm(tmp, { force: true }).catch(() => {})
  }
}
