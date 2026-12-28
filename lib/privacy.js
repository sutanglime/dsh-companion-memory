/**
 * 隐私与安全（P2-4）：敏感信息检测与脱敏。
 *
 * 纯函数、无 IO、确定性：只识别常见的「一看就知道是敏感信息」模式，
 * 不猜测语义，也不把原文写进体检报告/日志。
 *
 * 识别类型（按优先级；重叠匹配时保留先命中的类型）：
 *   private_key 私钥块、api_key（sk- / ghp_ / github_pat_ / xox? / AKIA / AIza / glpat- / JWT）、
 *   bearer 令牌、email 邮箱、id_card 身份证号、bank_card 银行卡号（Luhn 校验）、
 *   phone 中国大陆手机号、secret_assignment 疑似口令赋值（排除占位词）。
 *
 * 用法：
 *   analyzeSensitive(text) -> { total, types: { phone: 1, ... } }     // 只返回计数，不回显原值
 *   redactSensitive(text)  -> { text, changed, total, types }         // 替换为 [已脱敏:手机号]
 *   redactDeep(value)      -> { value, changed, total, types }        // 递归脱敏对象/数组里的字符串
 *   scanRecordSensitive(record) -> { total, types }                    // 扫描记忆卡摘要/关键词/出处摘录
 */

export const SENSITIVE_LABELS = Object.freeze({
  private_key: '私钥',
  api_key: 'API 密钥',
  bearer: 'Bearer 令牌',
  email: '邮箱',
  id_card: '身份证号',
  bank_card: '银行卡号',
  phone: '手机号',
  secret_assignment: '疑似口令',
})

export const SENSITIVE_TYPE_ORDER = Object.freeze([
  'private_key',
  'api_key',
  'bearer',
  'email',
  'id_card',
  'bank_card',
  'phone',
  'secret_assignment',
])

const PLACEHOLDER_VALUES = new Set([
  'undefined',
  'null',
  'string',
  'number',
  'boolean',
  'example',
  'placeholder',
  'changeme',
  'your_api_key',
  'password',
])

function luhnValid(digits) {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48
    if (n < 0 || n > 9) return false
    if (double) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    double = !double
  }
  return sum % 10 === 0
}

const RULES = [
  {
    type: 'private_key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    type: 'api_key',
    re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  },
  {
    type: 'bearer',
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  },
  {
    type: 'email',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    type: 'id_card',
    re: /(?<![0-9A-Za-z])(?:[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?![0-9A-Za-z])/g,
  },
  {
    type: 'bank_card',
    re: /(?<![0-9A-Za-z])(?:\d[ -]?){15,18}\d(?![0-9A-Za-z])/g,
    validate: (value) => {
      const digits = value.replace(/[ -]/g, '')
      return digits.length >= 16 && digits.length <= 19 && luhnValid(digits)
    },
  },
  {
    type: 'phone',
    re: /(?<![0-9A-Za-z])(?:\+?86[ -]?)?1[3-9]\d{9}(?![0-9A-Za-z])/g,
  },
  {
    type: 'secret_assignment',
    re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*['"]?([A-Za-z0-9_\-./+=]{8,})['"]?/gi,
    validate: (value) => {
      const match = value.match(/[:=]\s*['"]?([A-Za-z0-9_\-./+=]{8,})/)
      const candidate = (match ? match[1] : '').toLowerCase()
      return candidate.length > 0 && !PLACEHOLDER_VALUES.has(candidate)
    },
  },
]

/** 找出所有不重叠的敏感信息匹配（内部使用；value 为原文片段，不要写入报告）。 */
function findSensitiveMatches(text) {
  const source = typeof text === 'string' ? text : ''
  if (!source) return []
  const occupied = []
  const found = []
  for (const rule of RULES) {
    rule.re.lastIndex = 0
    let match
    while ((match = rule.re.exec(source)) !== null) {
      const value = match[0]
      if (!value) {
        rule.re.lastIndex += 1
        continue
      }
      const start = match.index
      const end = start + value.length
      if (rule.validate && !rule.validate(value)) continue
      if (occupied.some((range) => start < range.end && end > range.start)) continue
      occupied.push({ start, end })
      found.push({ type: rule.type, label: SENSITIVE_LABELS[rule.type], start, end, value })
    }
  }
  found.sort((a, b) => a.start - b.start)
  return found
}

/** 只统计命中类型与数量，不返回原值；适合体检、日志与看板。 */
export function analyzeSensitive(text) {
  const types = {}
  let total = 0
  for (const match of findSensitiveMatches(text)) {
    types[match.type] = (types[match.type] || 0) + 1
    total += 1
  }
  return { total, types }
}

/** 脱敏：把命中的敏感片段替换为 `[已脱敏:<类型>]`（或自定义 replacement 函数）。 */
export function redactSensitive(text, options = {}) {
  const source = typeof text === 'string' ? text : ''
  const matches = findSensitiveMatches(source)
  if (matches.length === 0) return { text: source, changed: false, total: 0, types: {} }
  const replacement = options && typeof options.replacement === 'function' ? options.replacement : null
  const types = {}
  let out = ''
  let cursor = 0
  for (const match of matches) {
    out += source.slice(cursor, match.start)
    out += replacement ? String(replacement(match)) : `[已脱敏:${match.label}]`
    cursor = match.end
    types[match.type] = (types[match.type] || 0) + 1
  }
  out += source.slice(cursor)
  return { text: out, changed: true, total: matches.length, types }
}

/** 递归脱敏对象 / 数组里的字符串（返回新对象，不修改入参）。 */
export function redactDeep(value, options = {}) {
  const types = {}
  let total = 0
  const walk = (node) => {
    if (typeof node === 'string') {
      const result = redactSensitive(node, options)
      if (!result.changed) return node
      total += result.total
      for (const [type, count] of Object.entries(result.types)) types[type] = (types[type] || 0) + count
      return result.text
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [key, item] of Object.entries(node)) out[key] = walk(item)
      return out
    }
    return node
  }
  const redacted = walk(value)
  return { value: redacted, changed: total > 0, total, types }
}

/** 扫描一张记忆卡里会进入导出/检索的文本字段；只返回类型统计。 */
export function scanRecordSensitive(record) {
  const types = {}
  let total = 0
  if (!record || typeof record !== 'object') return { total, types }
  const texts = []
  if (typeof record.summary === 'string') texts.push(record.summary)
  if (typeof record.topic_id === 'string') texts.push(record.topic_id)
  if (typeof record.source_excerpt === 'string') texts.push(record.source_excerpt)
  if (Array.isArray(record.keywords)) {
    for (const keyword of record.keywords) if (typeof keyword === 'string') texts.push(keyword)
  }
  if (Array.isArray(record.source_refs)) {
    for (const ref of record.source_refs) if (ref && typeof ref.excerpt === 'string') texts.push(ref.excerpt)
  }
  for (const text of texts) {
    const result = analyzeSensitive(text)
    total += result.total
    for (const [type, count] of Object.entries(result.types)) types[type] = (types[type] || 0) + count
  }
  return { total, types }
}
