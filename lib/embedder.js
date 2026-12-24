/**
 * embedding 客户端：把文本变成向量。
 *
 * 两种提供方：
 *  - python：常驻子进程跑 scripts/embed_worker.py（fastembed / ONNX Runtime），本地、免费、隐私不出本机
 *  - http  ：OpenAI 兼容的 /embeddings 接口
 *
 * 任何错误都直接抛出，由调用方降级回 BM25 词法通道 —— 向量是可选增强，不是硬依赖。
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function normalize(v) {
  const f = v instanceof Float32Array ? v : Float32Array.from(v)
  let n = 0
  for (let i = 0; i < f.length; i += 1) n += f[i] * f[i]
  n = Math.sqrt(n) || 1
  const out = new Float32Array(f.length)
  for (let i = 0; i < f.length; i += 1) out[i] = f[i] / n
  return out
}

export class PythonEmbedder {
  constructor(config, hooks = {}) {
    this.config = config
    this.hooks = hooks
    this.proc = null
    this.ready = false
    this.starting = null
    this.pending = new Map()
    this.nextId = 1
    this.stderrTail = ''
    this.rl = null
  }

  _spawn() {
    const script = this.config.script || path.join(PLUGIN_ROOT, 'scripts', 'embed_worker.py')
    const python = this.config.python || 'python'
    const args = [script, '--model', this.config.model || 'BAAI/bge-small-zh-v1.5']
    if (this.config.cacheDir) args.push('--cache-dir', this.config.cacheDir)

    const env = { ...process.env, ...(this.config.env && typeof this.config.env === 'object' ? this.config.env : {}) }
    const child = spawn(python, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true })
    this.proc = child
    this.ready = false

    child.on('error', (error) => {
      this._failAll(error)
      this.ready = false
      this.proc = null
    })
    child.on('exit', (code) => {
      this._failAll(new Error(`embedding worker 已退出（code ${code}）${this.stderrTail ? `：${this.stderrTail}` : ''}`))
      this.ready = false
      this.proc = null
      if (this.starting) {
        const fail = this.starting
        this.starting = null
        fail.reject(new Error(`embedding worker 启动失败（code ${code}）${this.stderrTail ? `：${this.stderrTail}` : ''}`))
      }
    })
    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-800)
    })
    if (child.stdout) {
      this.rl = createInterface({ input: child.stdout })
      this.rl.on('line', (line) => this._onLine(line))
    }
    return child
  }

  _onLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!msg || msg.id === undefined || msg.id === null) return
    const entry = this.pending.get(msg.id)
    if (!entry) return
    this.pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.error) entry.reject(new Error(`embedding worker: ${msg.error}`))
    else entry.resolve(msg.vectors || [])
  }

  _failAll(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  _ensureStarted() {
    if (this.proc && this.ready) return Promise.resolve()
    if (this.starting) return this.starting.promise
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    this.starting = { promise, resolve, reject }
    const child = this._spawn()
    let settled = false
    const finish = (ok, error) => {
      if (settled) return
      settled = true
      this.starting = null
      if (ok) {
        this.ready = true
        resolve()
      } else {
        reject(error || new Error('embedding worker 启动失败'))
      }
    }
    child.on('spawn', () => finish(true))
    child.on('error', (error) => finish(false, error))
    child.on('exit', (code) => finish(false, new Error(`embedding worker 启动失败（code ${code}）`)))
    return promise
  }

  async embed(texts) {
    const arr = Array.isArray(texts) ? texts : []
    if (arr.length === 0) return []
    await this._ensureStarted()
    const out = []
    const size = Math.max(1, Number(this.config.batchSize) || 64)
    for (let i = 0; i < arr.length; i += size) {
      const chunk = arr.slice(i, i + size)
      const vectors = await this._request(chunk)
      for (const v of vectors) out.push(normalize(v))
    }
    return out
  }

  _request(chunk) {
    const id = this.nextId++
    const timeoutMs = Math.max(1000, Number(this.config.timeoutMs) || 600000)
    const line = JSON.stringify({ id, texts: chunk }) + '\n'
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin) {
        reject(new Error('embedding worker 未启动'))
        return
      }
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('embedding 请求超时'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.proc.stdin.write(line)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async close() {
    try {
      if (this.proc && this.proc.stdin) this.proc.stdin.end()
    } catch {
      // 忽略
    }
    try {
      this.proc?.kill()
    } catch {
      // 忽略
    }
    this._failAll(new Error('embedder 已关闭'))
    this.proc = null
    this.ready = false
    this.starting = null
  }
}

export class HttpEmbedder {
  constructor(config) {
    this.config = config
  }

  async embed(texts) {
    const arr = Array.isArray(texts) ? texts : []
    if (arr.length === 0) return []
    const endpoint = this.config.endpoint
    if (!endpoint) throw new Error('vector http 提供方未配置 endpoint')
    const key = this.config.apiKey || (this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : '') || ''
    const headers = { 'content-type': 'application/json' }
    if (key) headers.authorization = `Bearer ${key}`
    const body = JSON.stringify({ model: this.config.model, input: arr })
    const res = await fetch(endpoint, { method: 'POST', headers, body })
    if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`)
    const json = await res.json()
    const data = json && Array.isArray(json.data) ? json.data : null
    if (!data) throw new Error('embeddings 响应缺少 data')
    return data.map((d) => normalize(d.embedding || d.vector || []))
  }

  async close() {}
}

export function createEmbedder(config, hooks = {}) {
  const provider = (config && config.provider) || 'python'
  if (provider === 'http') return new HttpEmbedder(config)
  if (provider === 'python') return new PythonEmbedder(config, hooks)
  throw new Error(`未知的 vector provider: ${provider}`)
}
