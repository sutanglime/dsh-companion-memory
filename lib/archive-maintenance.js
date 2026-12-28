/**
 * 归档维护：把旧版误标的「以 <system-reminder> / <goal_round> 开头、但 system_context 不是 true」
 * 用户轮次重标为 system_context: true。
 *
 * 只做一件事：改这一个 boolean；正文、顺序、其他字段全部保持不变（逐条校验）。
 * 默认 dry-run；apply:true 才写盘，并在写盘前独占创建备份（不覆盖已有备份）。
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { isWrappedSystemContext } from './archive.js'
import { decodeDocument, encodeDocument, isEncryptionError, normalizeEncryptionKey } from './encryption.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')

function qualifies(entry) {
  if (!entry || entry.kind !== 'turn' || entry.speaker !== 'user') return false
  if (entry.system_context === true) return false
  return typeof entry.text === 'string' && isWrappedSystemContext(entry.text)
}

async function nextBackupPath(archivePath) {
  const dir = path.dirname(archivePath)
  const base = path.join(dir, 'archive.pre-system-context-fix.bak.jsonl')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = attempt === 0 ? base : path.join(dir, `archive.pre-system-context-fix.${stamp}-${attempt}.bak.jsonl`)
    try {
      await fs.access(candidate)
    } catch {
      return candidate
    }
  }
  throw new Error('无法生成不冲突的归档备份文件名。')
}

async function writeBackup(backupPath, bytes) {
  const handle = await fs.open(backupPath, 'wx')
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.rm(backupPath, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  if (sha256(await fs.readFile(backupPath)) !== sha256(bytes)) {
    throw new Error('归档备份校验失败，已中止重标。')
  }
}

async function writeAndReplace(file, text) {
  const tmp = `${file}.reclassify-${process.pid}-${Date.now()}.tmp`
  await fs.writeFile(tmp, text, 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.rename(tmp, file)
      return
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) break
      await sleep(50 * (attempt + 1))
    }
  }
  await fs.rm(tmp, { force: true }).catch(() => {})
  throw lastError
}

function verifyRewrite(originalLines, rewritten, flags, key = null) {
  const afterLines = rewritten.split('\n')
  if (afterLines.length !== originalLines.length) throw new Error('重标后归档行数不一致。')
  const beforeTextHash = crypto.createHash('sha256')
  const afterTextHash = crypto.createHash('sha256')
  let changed = 0
  for (let i = 0; i < originalLines.length; i += 1) {
    const beforeLine = originalLines[i]
    const afterLine = afterLines[i]
    if (!afterLine.trim()) continue
    let before
    let after
    try {
      before = JSON.parse(decodeDocument(beforeLine, key))
    } catch (error) {
      if (isEncryptionError(error)) throw error
      before = null
    }
    try {
      after = JSON.parse(decodeDocument(afterLine, key))
    } catch (error) {
      if (isEncryptionError(error)) throw error
      after = null
    }
    if (before === null || after === null) {
      // 损坏行沿用 store.purgeArchiveWhere 的规则原样保留；只要求它没有被改动。
      if (beforeLine !== afterLine || (before === null) !== (after === null)) throw new Error(`重标后归档坏行发生变化：${i}`)
      continue
    }
    if (typeof before.text === 'string') beforeTextHash.update(before.text).update('\u0000')
    if (typeof after.text === 'string') afterTextHash.update(after.text).update('\u0000')
    if (flags[i]) {
      changed += 1
      if (!isDeepStrictEqual(after, { ...before, system_context: true })) throw new Error(`目标行字段异常：${i}`)
    } else if (beforeLine !== afterLine) {
      throw new Error(`非目标行被改动：${i}`)
    }
  }
  if (changed !== flags.filter(Boolean).length) throw new Error('重标条数不一致。')
  if (beforeTextHash.digest('hex') !== afterTextHash.digest('hex')) throw new Error('重标后正文内容哈希不一致。')
}

/**
 * @param {string} archivePath archive.jsonl 的完整路径
 * @param {{ apply?: boolean }} options 默认 dry-run；apply:true 才备份+写盘
 */
export async function reclassifySystemContextInArchive(archivePath, { apply = false, key = null } = {}) {
  const encryptionKey = normalizeEncryptionKey(key)
  let originalBuffer
  try {
    originalBuffer = await fs.readFile(archivePath)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        ok: true,
        action: 'reclassify_system_context',
        applied: false,
        dryRun: !apply,
        entries: 0,
        candidateCount: 0,
        changed: 0,
        backup: null,
        note: '归档文件不存在或为空，没有需要重标的条目。',
      }
    }
    throw error
  }
  const originalStat = await fs.stat(archivePath)
  const originalText = originalBuffer.toString('utf8')
  const lines = originalText.split('\n')
  const flags = new Array(lines.length).fill(false)
  let entries = 0
  let candidates = 0
  const newLines = lines.map((line, index) => {
    if (!line.trim()) return line
    let entry
    try {
      entry = JSON.parse(decodeDocument(line, encryptionKey))
    } catch (error) {
      if (isEncryptionError(error)) throw error
      return line
    }
    entries += 1
    if (!qualifies(entry)) return line
    candidates += 1
    flags[index] = true
    const eol = line.endsWith('\r') ? '\r' : ''
    const updated = JSON.stringify({ ...entry, system_context: true }) + eol
    return encodeDocument(updated, encryptionKey)
  })

  if (!apply) {
    return {
      ok: true,
      action: 'reclassify_system_context',
      applied: false,
      dryRun: true,
      entries,
      candidateCount: candidates,
      changed: 0,
      backup: null,
      note: `发现 ${candidates} 条待重标的旧归档用户轮次（dry-run，未修改）。传入 apply:true 才会写盘并先备份归档。`,
    }
  }
  if (candidates === 0) {
    return {
      ok: true,
      action: 'reclassify_system_context',
      applied: true,
      dryRun: false,
      entries,
      candidateCount: 0,
      changed: 0,
      backup: null,
      note: '没有需要重标的条目，归档未改动。',
    }
  }

  const backup = await nextBackupPath(archivePath)
  await writeBackup(backup, originalBuffer)

  // 提交前确认归档没有在重标期间被追加；若有并发追加，放弃本次并清理本次新建的备份。
  const beforeWrite = await fs.stat(archivePath)
  if (beforeWrite.size !== originalStat.size) {
    await fs.rm(backup, { force: true }).catch(() => {})
    throw new Error('归档在重标期间发生变化，已放弃本次重标，请重新执行。')
  }

  const rewritten = newLines.join('\n')
  await writeAndReplace(archivePath, rewritten)
  try {
    verifyRewrite(lines, rewritten, flags, encryptionKey)
  } catch (error) {
    // 验证失败时尽量恢复原归档，避免留下半成品。
    try {
      await writeAndReplace(archivePath, originalText)
    } catch {
      // 恢复也失败时至少保留备份路径，错误信息会带上它。
    }
    throw new Error(`重标校验失败，已尝试恢复原归档（备份：${backup}）：${error && error.message ? error.message : String(error)}`)
  }

  return {
    ok: true,
    action: 'reclassify_system_context',
    applied: true,
    dryRun: false,
    entries,
    candidateCount: candidates,
    changed: candidates,
    backup,
    note: `已重标 ${candidates} 条旧归档：只把 system_context 改为 true，正文与其他字段未变；备份见 backup。`,
  }
}
