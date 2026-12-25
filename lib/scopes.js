import path from 'node:path'

/**
 * 记忆作用域（P4-1 M1（原 P2-5））：纯函数，负责解析、校验与目录映射，不读写任何文件。
 *
 * 作用域格式：`<kind>:<id>`，全部规范化为小写。
 *   private:<owner>   1:1 私聊 / 陪伴记忆（默认 private:local-user）
 *   group:<group_id>  单个 QQ 群
 *   shared:<owner>    所有者显式授权的桥接区（M4 才会产生共享条目）
 *   persona:<bot_id>  大肥鱼基础人格与公共设定
 *
 * 目录约定（由 MemoryCenter 使用）：
 *   - 默认作用域（默认 private:local-user）继续使用数据根目录，兼容旧数据，不搬迁；
 *   - 其他作用域使用 `<root>/scopes/<kind>/<id>`，物理隔离，互不读取；
 *   - 中心元数据（审计等）放在 `<root>/scopes/_meta/`。
 *
 * 安全：id 只允许小写字母、数字、`.`、`_`、`-`，且必须以字母或数字开头、最长 64 字符。
 * 这样作用域字符串可以安全地用作目录名，不会出现 `/`、`\`、`..` 等路径穿越。
 */

export const SCOPE_KINDS = Object.freeze(['private', 'group', 'shared', 'persona'])
export const DEFAULT_OWNER = 'local-user'
export const DEFAULT_SCOPE = `private:${DEFAULT_OWNER}`

const SCOPE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** 作用域解析/校验错误（带机读 code）。 */
export class ScopeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ScopeError'
    this.code = code
  }
}

/**
 * 解析作用域字符串，返回规范形式 { scope, kind, id }。
 * 输入会 trim + 小写；非法输入抛 ScopeError（BAD_SCOPE / BAD_SCOPE_KIND / BAD_SCOPE_ID）。
 */
export function parseScope(value) {
  if (typeof value !== 'string') {
    throw new ScopeError('BAD_SCOPE', '作用域必须是形如 private:local-user 的字符串。')
  }
  const text = value.trim().toLowerCase()
  if (!text) throw new ScopeError('BAD_SCOPE', '作用域不能为空。')
  const at = text.indexOf(':')
  if (at <= 0 || at !== text.lastIndexOf(':') || at === text.length - 1) {
    throw new ScopeError('BAD_SCOPE', `作用域格式应为 <kind>:<id>，收到 ${JSON.stringify(value)}。`)
  }
  const kind = text.slice(0, at)
  const id = text.slice(at + 1)
  if (!SCOPE_KINDS.includes(kind)) {
    throw new ScopeError('BAD_SCOPE_KIND', `不支持的作用域类型 ${JSON.stringify(kind)}；只允许 ${SCOPE_KINDS.join(' / ')}。`)
  }
  if (!SCOPE_ID_PATTERN.test(id)) {
    throw new ScopeError('BAD_SCOPE_ID', `作用域 id 不合法：${JSON.stringify(id)}（只允许小写字母、数字、点、下划线、连字符，1-64 位且以字母或数字开头）。`)
  }
  return { scope: `${kind}:${id}`, kind, id }
}

/** 由 kind + id 组合出规范作用域。 */
export function formatScope(kind, id) {
  if (typeof kind !== 'string' || typeof id !== 'string') {
    throw new ScopeError('BAD_SCOPE', 'kind 与 id 必须是字符串。')
  }
  return parseScope(`${kind}:${id}`).scope
}

/** 布尔校验，不抛错。 */
export function isValidScope(value) {
  try {
    parseScope(value)
    return true
  } catch {
    return false
  }
}

/** 返回规范作用域字符串；非法则抛 ScopeError。 */
export function normalizeScope(value) {
  return parseScope(value).scope
}

export function scopeKind(value) {
  return parseScope(value).kind
}

export function scopeId(value) {
  return parseScope(value).id
}

export function privateScope(owner = DEFAULT_OWNER) {
  return formatScope('private', owner)
}

export function groupScope(id) {
  return formatScope('group', id)
}

export function sharedScope(owner = DEFAULT_OWNER) {
  return formatScope('shared', owner)
}

export function personaScope(id) {
  return formatScope('persona', id)
}

/**
 * 把作用域映射到数据目录。
 * options.defaultScope 默认 private:local-user；与该默认作用域相同时返回 rootDir 本身（旧数据兼容）。
 */
export function resolveScopeDir(rootDir, scope, options = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new ScopeError('BAD_ROOT', 'rootDir 不能为空。')
  }
  const parsed = parseScope(scope)
  const defaultScope = normalizeScope(options.defaultScope ?? DEFAULT_SCOPE)
  const root = path.resolve(rootDir)
  if (parsed.scope === defaultScope) return root
  return path.join(root, 'scopes', parsed.kind, parsed.id)
}

/** 中心元数据目录（审计、后续 grant 注册表等）：<root>/scopes/_meta。 */
export function metaDir(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new ScopeError('BAD_ROOT', 'rootDir 不能为空。')
  }
  return path.join(path.resolve(rootDir), 'scopes', '_meta')
}
