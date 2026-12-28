/**
 * 静态加密（P2-4）：可选、默认关闭的 AES-256-GCM 加密层。
 *
 * 覆盖（开启后）：
 *  - records.json / state.json / style-profile.json：整份文档 JSON 信封；
 *  - archive.jsonl / audit.jsonl：逐行 JSON 信封（旧明文行仍可读，首次启用时会自动重写为新信封）；
 *  - 向量二进制缓存 vectors-*.bin：整文件二进制信封（CME1 magic + iv + tag + ciphertext）；
 *  - 迁移前备份 records.pre-v2.bak.json：开启加密时以文本信封保存。
 *
 * 不覆盖：可选 SQLite 后端（archive-index.sqlite / vectors.sqlite）是明文 SQLite 文件，开启加密时会被跳过并回退内存索引 / 文件缓存；
 * memory_export 写出的 soul 文件也不自动加密（用户自行选择保存位置与介质）。
 *
 * 密钥：`security.encryption.enabled: true` 后，从 `keyEnv`（默认 COMPANION_MEMORY_KEY）或 `keyFile` 读取
 * 32 字节密钥（64 位十六进制或 base64）。密钥缺失/非法时 fail-closed（抛错，不以明文继续写盘）；密钥丢失则数据不可恢复。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

const ALG = 'aes-256-gcm'
const ENVELOPE_VERSION = 1
const AAD = Buffer.from('dsh-companion-memory:encrypted:v1', 'utf8')
const BINARY_MAGIC = Buffer.from('CME1', 'ascii')
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32

export class EncryptionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'EncryptionError'
    this.code = code
  }
}

export function isEncryptionError(error) {
  return Boolean(
    error &&
      (error.code === 'ENCRYPTION_KEY_REQUIRED' ||
        error.code === 'DECRYPT_FAILED' ||
        error.code === 'ENCRYPTION_KEY_INVALID'),
  )
}

/** 生成一个新的 32 字节密钥（base64），可写入环境变量或密钥文件。 */
export function generateEncryptionKey() {
  return randomBytes(KEY_BYTES).toString('base64')
}

/** 解析 32 字节密钥：接受 Buffer、64 位十六进制或 base64；其他一律报 ENCRYPTION_KEY_INVALID。 */
export function parseEncryptionKey(raw) {
  if (Buffer.isBuffer(raw)) {
    if (raw.length === KEY_BYTES) return Buffer.from(raw)
    throw new EncryptionError('ENCRYPTION_KEY_INVALID', '加密密钥必须是 32 字节。')
  }
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex')
  if (text) {
    const buf = Buffer.from(text, 'base64')
    if (buf.length === KEY_BYTES) return buf
  }
  throw new EncryptionError('ENCRYPTION_KEY_INVALID', '加密密钥必须是 32 字节（64 位十六进制或 base64）。')
}

/** 把可选值规范成 Buffer|null；undefined/null/空串返回 null。 */
export function normalizeEncryptionKey(value) {
  if (value === undefined || value === null || value === '') return null
  return parseEncryptionKey(value)
}

/**
 * 解析配置 `security.encryption` 的密钥。
 * enabled=false 时返回 null；enabled=true 但没密钥/密钥非法时抛错（fail-closed，不允许回退明文）。
 * @param {{ enabled?: boolean, keyEnv?: string, keyFile?: string }} encryptionConfig
 * @param {{ dataDir?: string }} [options]
 * @returns {Promise<Buffer|null>}
 */
export async function resolveEncryptionKey(encryptionConfig, options = {}) {
  const config = encryptionConfig && typeof encryptionConfig === 'object' ? encryptionConfig : {}
  if (config.enabled !== true) return null
  const envName = typeof config.keyEnv === 'string' && config.keyEnv.trim() ? config.keyEnv.trim() : 'COMPANION_MEMORY_KEY'
  let raw = process.env[envName]
  if (!raw) {
    const keyFileRaw = typeof config.keyFile === 'string' ? config.keyFile.trim() : ''
    if (keyFileRaw) {
      const keyFile = path.isAbsolute(keyFileRaw) ? keyFileRaw : path.resolve(options.dataDir || process.cwd(), keyFileRaw)
      try {
        raw = await readFile(keyFile, 'utf8')
      } catch (error) {
        throw new EncryptionError('ENCRYPTION_KEY_REQUIRED', `加密已启用，但读取密钥文件失败：${keyFile}`)
      }
    }
  }
  if (!raw) {
    throw new EncryptionError(
      'ENCRYPTION_KEY_REQUIRED',
      `加密已启用，但未提供密钥：请设置环境变量 ${envName}（或配置 security.encryption.keyFile）。`,
    )
  }
  return parseEncryptionKey(raw)
}

/** 是否是文本信封（用于判断文件是否已加密；读取时可解密后归一到明文）。 */
export function isEncryptedEnvelope(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('{"enc"')) return false
  try {
    const obj = JSON.parse(trimmed)
    return Boolean(
      obj &&
        typeof obj === 'object' &&
        !Array.isArray(obj) &&
        obj.enc === ALG &&
        obj.v === ENVELOPE_VERSION &&
        typeof obj.iv === 'string' &&
        typeof obj.tag === 'string' &&
        typeof obj.data === 'string' &&
        obj.iv.length > 0 &&
        obj.tag.length > 0,
    )
  } catch {
    return false
  }
}

/** 文本加密：返回单行 JSON 信封字符串；未提供 key 时原样返回。 */
export function encodeDocument(text, key = null) {
  const plaintext = typeof text === 'string' ? text : String(text ?? '')
  if (!key) return plaintext
  const normalized = normalizeEncryptionKey(key)
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALG, normalized, iv)
  cipher.setAAD(AAD)
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return JSON.stringify({
    enc: ALG,
    v: ENVELOPE_VERSION,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  })
}

/**
 * 文本解密：明文原样返回（迁移友好）；遇到信封但没有 key 抛 ENCRYPTION_KEY_REQUIRED，
 * 密钥不匹配或数据被改动抛 DECRYPT_FAILED。
 */
export function decodeDocument(text, key = null) {
  const raw = typeof text === 'string' ? text : String(text ?? '')
  if (!isEncryptedEnvelope(raw)) return raw
  if (!key) {
    throw new EncryptionError('ENCRYPTION_KEY_REQUIRED', '数据已加密，但当前没有提供加密密钥。')
  }
  const normalized = normalizeEncryptionKey(key)
  let envelope
  try {
    envelope = JSON.parse(raw.trimStart())
  } catch {
    throw new EncryptionError('DECRYPT_FAILED', '解密失败：加密信封已损坏。')
  }
  try {
    const iv = Buffer.from(envelope.iv, 'base64')
    const tag = Buffer.from(envelope.tag, 'base64')
    const data = Buffer.from(envelope.data, 'base64')
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('bad envelope')
    const decipher = createDecipheriv(ALG, normalized, iv)
    decipher.setAAD(AAD)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    throw new EncryptionError('DECRYPT_FAILED', '解密失败：密钥不匹配或数据已损坏。')
  }
}

/** 加密一条 JSONL 行（不含换行）；未提供 key 时就是普通 JSON 字符串。 */
export function encodeLine(value, key = null) {
  return encodeDocument(JSON.stringify(value), key)
}

/** 解密并解析一条 JSONL 行；加密错误（缺 key / 解密失败）会抛出，调用方不要静默跳过。 */
export function decodeLine(line, key = null) {
  return JSON.parse(decodeDocument(line, key))
}

/** 二进制信封：CME1 + 12 字节 iv + 16 字节 tag + 密文。 */
export function isEncryptedBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= BINARY_MAGIC.length + IV_BYTES + TAG_BYTES && buffer.subarray(0, BINARY_MAGIC.length).equals(BINARY_MAGIC)
}

export function encodeBuffer(buffer, key = null) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (!key) return source
  const normalized = normalizeEncryptionKey(key)
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALG, normalized, iv)
  cipher.setAAD(AAD)
  const data = Buffer.concat([cipher.update(source), cipher.final()])
  return Buffer.concat([BINARY_MAGIC, iv, cipher.getAuthTag(), data])
}

export function decodeBuffer(buffer, key = null) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (!isEncryptedBuffer(source)) return source
  if (!key) throw new EncryptionError('ENCRYPTION_KEY_REQUIRED', '二进制缓存已加密，但当前没有提供加密密钥。')
  const normalized = normalizeEncryptionKey(key)
  try {
    const iv = source.subarray(BINARY_MAGIC.length, BINARY_MAGIC.length + IV_BYTES)
    const tag = source.subarray(BINARY_MAGIC.length + IV_BYTES, BINARY_MAGIC.length + IV_BYTES + TAG_BYTES)
    const data = source.subarray(BINARY_MAGIC.length + IV_BYTES + TAG_BYTES)
    const decipher = createDecipheriv(ALG, normalized, iv)
    decipher.setAAD(AAD)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()])
  } catch {
    throw new EncryptionError('DECRYPT_FAILED', '解密失败：密钥不匹配或二进制缓存已损坏。')
  }
}
