/**
 * 共享记忆中心（P4-1 M1（原 P2-5））：把多个作用域的记忆存储统一到一套入口下，但**物理隔离**。
 *
 * 设计（详见 docs/ADR-001-memory-scope-isolation.md）：
 *   - 默认作用域 private:local-user 继续使用 dataDir 根目录（兼容旧数据，不搬迁）；
 *   - 其他作用域（group / shared / persona / 非默认 private）各用独立目录
 *     <dataDir>/scopes/<kind>/<id>，各自是一份标准 MemoryStore（records/state/archive 全分开）；
 *   - 中心只做作用域路由、作用域校验、按作用域导出/导入与审计；不提供隐式跨作用域检索。
 *   - 群机器人适配器（M3）只需要拿到自己作用域的 store；它看不到其他作用域的 store。
 *
 * 重要：这是**单进程库层**的隔离边界。真正上线时，不同适配器应只获得自己作用域的
 * MemoryCenter/store 实例；不要把一个中心的任意 scope 参数直接暴露给群消息/模型。
 * 跨作用域共享（shared 提升）留到 M4，通过显式授权与审计实现。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { MemoryStore } from './store.js'
import { SCOPE_KINDS, ScopeError, metaDir, parseScope, resolveScopeDir, DEFAULT_SCOPE } from './scopes.js'
import { SoulError, exportSoul, importSoul, parseSoul } from './transfer.js'

function cleanActor(actor) {
  return typeof actor === 'string' && actor.trim() ? actor.trim().slice(0, 80) : 'local-user'
}

function cleanCounts(counts) {
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return undefined
  const out = {}
  for (const [key, value] of Object.entries(counts)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export class MemoryCenter {
  /**
   * @param {string} rootDir 数据根目录（默认 private 作用域的目录）
   * @param {{ defaultScope?: string }} options defaultScope 必须是 private:*，默认 private:local-user
   */
  constructor(rootDir, options = {}) {
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
      throw new ScopeError('BAD_ROOT', 'MemoryCenter 需要非空的 rootDir。')
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new ScopeError('BAD_OPTIONS', 'MemoryCenter options 必须是对象。')
    }
    this.rootDir = path.resolve(rootDir)
    this.defaultScope = parseScope(options.defaultScope ?? DEFAULT_SCOPE).scope
    if (parseScope(this.defaultScope).kind !== 'private') {
      throw new ScopeError('BAD_DEFAULT_SCOPE', 'defaultScope 必须是 private:<id>。')
    }
    /** @type {Map<string, MemoryStore>} */
    this.stores = new Map()
    /** @type {Map<string, Promise<MemoryStore>>} */
    this.loading = new Map()
  }

  /** 作用域对应的数据目录（同步、纯路径计算，不创建目录）。 */
  scopeDir(scope) {
    return resolveScopeDir(this.rootDir, scope, { defaultScope: this.defaultScope })
  }

  /** 取得（并惰性加载）某作用域的 MemoryStore；同一作用域复用同一实例。 */
  async storeFor(scope) {
    const canonical = parseScope(scope).scope
    const existing = this.stores.get(canonical)
    if (existing) return existing
    const pending = this.loading.get(canonical)
    if (pending) return pending
    const loading = (async () => {
      const store = new MemoryStore(this.scopeDir(canonical))
      await store.load()
      store.scope = canonical
      this.stores.set(canonical, store)
      return store
    })()
    this.loading.set(canonical, loading)
    try {
      return await loading
    } finally {
      this.loading.delete(canonical)
    }
  }

  /** 列出中心里已有目录的作用域（以及默认作用域）。 */
  async listScopes() {
    const scopes = new Set([this.defaultScope])
    const scopesRoot = path.join(this.rootDir, 'scopes')
    for (const kind of SCOPE_KINDS) {
      let entries = []
      try {
        entries = await fs.readdir(path.join(scopesRoot, kind), { withFileTypes: true })
      } catch (error) {
        if (error && error.code === 'ENOENT') continue
        throw error
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        try {
          scopes.add(parseScope(`${kind}:${entry.name}`).scope)
        } catch {
          // 非规范目录名忽略，不当作作用域。
        }
      }
    }
    return [...scopes].sort()
  }

  /**
   * 追加一条审计记录（append-only）。只允许结构化安全字段，不写记忆正文、人格正文或 reason 原文。
   */
  async audit(action, details = {}) {
    const source = details && typeof details === 'object' && !Array.isArray(details) ? details : {}
    const entry = {
      at: new Date(source.now === undefined ? Date.now() : source.now).toISOString(),
      actor: cleanActor(source.actor),
      action: typeof action === 'string' && action.trim() ? action.trim().slice(0, 40) : 'unknown',
      scope: source.scope === undefined || source.scope === null ? null : parseScope(source.scope).scope,
    }
    if (source.mode === 'merge' || source.mode === 'replace') entry.mode = source.mode
    const counts = cleanCounts(source.counts)
    if (counts) entry.counts = counts
    await fs.mkdir(metaDir(this.rootDir), { recursive: true })
    await fs.appendFile(path.join(metaDir(this.rootDir), 'audit.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8')
    return entry
  }

  /** 读取审计记录（可只取最后 limit 条）；损坏行跳过。 */
  async readAudit(limit = 0) {
    let text = ''
    try {
      text = await fs.readFile(path.join(metaDir(this.rootDir), 'audit.jsonl'), 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return []
      throw error
    }
    const entries = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        entries.push(JSON.parse(line))
      } catch {
        // 跳过损坏行
      }
    }
    return typeof limit === 'number' && limit > 0 ? entries.slice(-limit) : entries
  }

  /** 按作用域导出灵魂：文档自动带上 scope，并记录审计。 */
  async exportScope(scope, options = {}) {
    const canonical = parseScope(scope).scope
    const source = options === undefined ? {} : options
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      throw new SoulError('BAD_OPTIONS', 'options 必须是对象。')
    }
    const store = await this.storeFor(canonical)
    const { actor, ...exportOptions } = source
    const doc = exportSoul(store, { ...exportOptions, scope: canonical })
    await this.audit('export', {
      scope: canonical,
      actor,
      now: source.now,
      counts: { records: doc.counts.records, valid: doc.counts.valid, superseded: doc.counts.superseded },
    })
    return doc
  }

  /**
   * 按作用域导入灵魂。
   * - 文档带 scope 时必须与目标作用域一致，否则 SCOPE_MISMATCH；
   * - 旧的无 scope 文档只能导入默认作用域，或显式 allowUnscoped:true；
   * - mode 行为与 importSoul 一致（merge / replace），审计只记计数与模式，不记正文/reason。
   */
  async importScope(scope, doc, options = {}) {
    const canonical = parseScope(scope).scope
    const source = options === undefined ? {} : options
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      throw new SoulError('BAD_OPTIONS', 'options 必须是对象。')
    }
    const parsed = parseSoul(doc)
    if (parsed.scope !== undefined) {
      if (parsed.scope !== canonical) {
        throw new ScopeError('SCOPE_MISMATCH', `灵魂作用域 ${parsed.scope} 与目标作用域 ${canonical} 不一致，拒绝导入。`)
      }
    } else if (canonical !== this.defaultScope && source.allowUnscoped !== true) {
      throw new ScopeError(
        'SCOPE_REQUIRED',
        `目标作用域 ${canonical} 需要带 scope 的灵魂文档；旧的无 scope 文档仅可导入默认作用域（${this.defaultScope}），或显式 allowUnscoped:true。`,
      )
    }
    const store = await this.storeFor(canonical)
    const result = await importSoul(store, parsed, {
      mode: source.mode,
      confirm: source.confirm,
      reason: source.reason,
      now: source.now,
    })
    await this.audit('import', {
      scope: canonical,
      actor: source.actor,
      mode: source.mode,
      now: source.now,
      counts: { imported: result.counts.imported, skipped: result.counts.skipped, total: result.counts.total },
    })
    return { ...result, scope: canonical }
  }

  /** 释放缓存（内存中的 store 引用）；数据已在每次写入时落盘。 */
  close() {
    this.stores.clear()
    this.loading.clear()
  }
}
