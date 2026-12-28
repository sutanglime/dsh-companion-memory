/**
 * 隐私审计日志（P2-4）：append-only 的 `audit.jsonl`，记录删除 / 清理 / 覆盖 / 导出等动作。
 *
 * 边界：只记录动作类型、时间、条数与范围等元数据（action / count / mode / scope / target），
 * 绝不写入正文、摘要、用户理由（reason）、密钥或导出内容。写入失败不影响主操作，
 * 由调用方决定是否忽略；读取端遇到坏行会跳过而不是抛错。
 */
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { decodeDocument, decodeLine, encodeLine, isEncryptedEnvelope, isEncryptionError, normalizeEncryptionKey } from './encryption.js'

export const AUDIT_FILENAME = 'audit.jsonl'
const MAX_FIELD_CHARS = 80

function shortField(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, MAX_FIELD_CHARS) : undefined
}

export function createAuditLog(dataDir, options = {}) {
  const dir = typeof dataDir === 'string' && dataDir.trim() ? dataDir : null
  const file = dir ? path.join(dir, AUDIT_FILENAME) : null
  const key = normalizeEncryptionKey(options && (options.key ?? options.encryptionKey))
  return {
    file,
    /** 追加一条审计；只接受白名单元数据字段，其他字段一律丢弃。 */
    async append(event = {}) {
      if (!file) return null
      const source = event && typeof event === 'object' ? event : {}
      const entry = {
        at: new Date().toISOString(),
        action: shortField(source.action) ?? 'unknown',
      }
      if (typeof source.count === 'number' && Number.isFinite(source.count)) {
        entry.count = Math.max(0, Math.round(source.count))
      }
      const mode = shortField(source.mode)
      if (mode) entry.mode = mode
      const scope = shortField(source.scope)
      if (scope) entry.scope = scope
      const target = shortField(source.target)
      if (target) entry.target = target
      await mkdir(dir, { recursive: true })
      await appendFile(file, `${encodeLine(entry, key)}\n`, 'utf8')
      return entry
    },
    /** 读取最近 limit 条（按写入顺序），同时返回总条数。文件不存在时返回空。 */
    async read({ limit = 20 } = {}) {
      if (!file) return { total: 0, entries: [] }
      let raw = ''
      try {
        raw = await readFile(file, 'utf8')
      } catch (error) {
        if (error && error.code === 'ENOENT') return { total: 0, entries: [] }
        throw error
      }
      const entries = []
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const item = decodeLine(line, key)
          if (item && typeof item === 'object' && !Array.isArray(item)) entries.push(item)
        } catch (error) {
          if (isEncryptionError(error)) throw error
          // 坏行跳过，不影响其余审计。
        }
      }
      const count = Number.isSafeInteger(limit) && limit > 0 ? limit : 20
      return { total: entries.length, entries: entries.slice(-count) }
    },
    /** 开启加密后把仍是明文的审计行重写为加密信封（只在启动时由 index.js 调用；没有文件不创建）。 */
    async migrate() {
      if (!key || !file) return { changed: 0 }
      let raw
      try {
        raw = await readFile(file, 'utf8')
      } catch (error) {
        if (error && error.code === 'ENOENT') return { changed: 0 }
        throw error
      }
      let changed = 0
      const out = []
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          if (isEncryptedEnvelope(line)) {
            decodeDocument(line, key)
            out.push(line)
          } else {
            const item = JSON.parse(line)
            out.push(encodeLine(item, key))
            changed += 1
          }
        } catch (error) {
          if (isEncryptionError(error)) throw error
          out.push(line)
        }
      }
      if (changed > 0) {
        const tmp = `${file}.tmp-${process.pid}`
        await writeFile(tmp, out.length ? `${out.join('\n')}\n` : '', 'utf8')
        await rename(tmp, file)
      }
      return { changed }
    },
  }
}

/** 便捷函数：向 dataDir 追加一条审计（dataDir 缺失时返回 null）。 */
export async function appendAudit(dataDir, event = {}, options = {}) {
  return createAuditLog(dataDir, options).append(event)
}

/** 便捷函数：读取 dataDir 的最近审计。 */
export async function readAudit(dataDir, options = {}) {
  return createAuditLog(dataDir, options).read(options)
}
