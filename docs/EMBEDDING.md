# 可插拔 embedding 与升级（P2-1）

> 状态：provider（本地 python / HTTP 端点）、模型与 `maxChars` 配置、**缓存指纹失效**、维度校验与 HTTP 分批/超时
> 已实现（2026-12-28，v0.9.0 发布）；`tests/vector-index.test.mjs` 9 项。可选 **SQLite 向量表**（`archiveIndex.vector.sqlite`）也已实现（2026-12-28，v0.9.0 后未发布），`tests/vector-sqlite.test.mjs` 5 项。
> 向量通道仍是可选增强，失败自动退回纯 BM25（默认关闭）。相关：[README](../README.md#语义向量通道可选v040-起)、[ROADMAP.md](ROADMAP.md) P2-1、[PRIVACY.md](PRIVACY.md) §2。

## 提供方

```yaml
archiveIndex:
  vector:
    enabled: true
    provider: python              # python（本地 fastembed 侧车）| http（OpenAI 兼容 /embeddings）
    model: BAAI/bge-small-zh-v1.5
    # python 提供方
    python: 'C:\path\to\python.exe'
    cacheDir: 'C:\path\to\fastembed_cache'
    # http 提供方
    endpoint: 'https://example.com/v1/embeddings'
    apiKey: ''                    # 或 apiKeyEnv: EMBED_API_KEY（更推荐，不把密钥写进配置）
    # 通用
    maxChars: 2000                # 每条归档入库前的截断长度
    batchSize: 64                 # python / http 均按此分批
    timeoutMs: 600000             # python 单请求 / http 单批请求超时
    queryPrefix: ''               # 查询前缀（不影响入库向量）
    minCosine: 0.56
    rrfK: 60
```

- 本地 `python`：文本不离开本机（默认）；`pip install fastembed onnxruntime`。
- `http`：按 OpenAI 兼容格式 POST `{ model, input: [...] }`，可配 `apiKeyEnv`；每批最多 `batchSize` 条、带 Abort 超时与
  状态码/响应片段错误信息；返回数量不符或空向量会报错并降级 BM25（`vectorIndex.lastError` 可见）。
- 模型建议：中文短记忆默认 `bge-small-zh-v1.5`（512 维、轻）；更大模型可试 `bge-base-zh` / `bge-large-zh`；
  多语言场景可评估 `bge-m3` / 多语言 E5 等（本仓库未做横向基准，切换后建议在本地用 `eval/vector-eval.mjs` 自评）。
- 长文：归档条目入库前截断到 `maxChars`（默认 2000 字符）；超长粘贴超出部分不进入向量，但 BM25 的归档分块仍可检索。

## 缓存指纹与失效规则

默认缓存文件是 `dataDir/vectors-<model 安全化>.bin`（也可选下面的 SQLite 向量表），头部新增 `provider` 与 `fingerprint`（`model / provider / http endpoint / maxChars` 的 SHA-256 截断）；
`version` 仍为 1，旧代码可读新文件（多出的字段被忽略）。加载时：

| 变化项 | 是否让缓存失效 | 说明 |
| --- | --- | --- |
| `model` | 是 | 文件名与头部都不同，新模型不会误用旧模型向量 |
| `provider`（python ↔ http） | 是 | 指纹不同；换 `http` 时即使模型名相同也重建 |
| `endpoint`（仅 http） | 是 | 不能假设不同端点提供同一向量空间 |
| `maxChars` | 是 | 影响入库文本截断 |
| `config.dim` > 0 且与缓存维度不符 | 是 | 作为一致性提示 |
| `queryPrefix` | 否 | 只影响查询文本，不影响入库向量 |
| `apiKey` / `apiKeyEnv` | 否 | 只做鉴权 |
| `batchSize` / `timeoutMs` | 否 | 只影响请求方式 |
| `rrfK` / `rrfPoolSize` / `minCosine` | 否 | 检索期参数，不改向量 |

- **旧缓存兼容**：头部没有 `fingerprint` 的历史缓存，默认 `python` 提供方在 `model` 一致时继续沿用；`http` 无法确认来源，强制重建。
- **旧缓存文件**：切换模型后旧 `vectors-<old-model>.bin` 不会自动删除（切回时仍可用）；确认不再需要可手动清理。
- **维度校验**：一次 `sync` 的所有返回向量必须是同一维度，且与已加载缓存/查询向量一致；校验在写入前整体完成，
  失败不会留下半截新向量，也不会改写缓存文件。
- **错误降级**：任何 embedding 错误都只让本次归档检索退回 BM25，不影响工具与记忆卡通道。

## 存储后端：二进制文件 / SQLite 向量表

默认把向量写入 `dataDir/vectors-<model>.bin`。加下面的配置可改用独立 SQLite 文件（`dataDir/vectors.sqlite`，`path` 可覆盖）：

```yaml
archiveIndex:
  vector:
    enabled: true
    sqlite:
      enabled: true          # 默认 false
      path: ''               # 留空 = <dataDir>/vectors.sqlite
```

- 实现：`lib/vector-store-sqlite.js`（`meta` 表存缓存头 JSON；`vectors(entry_id, dim, vec BLOB)` 存 Float32；`save()` 在事务内整体替换）。
  不依赖 sqlite-vec 原生扩展，余弦仍在 JS 计算；`VectorIndex` 通过 `options.store` 使用它，上层 RRF/门控不变。
- 同一套校验：`CACHE_VERSION` / `model` / `fingerprint` / `dim` 不一致时忽略缓存并重建；不完整或损坏的向量表按无缓存处理。
- **自动迁移**：开启 SQLite 向量表但 SQLite 里还没有缓存时，`load()` 会尝试读取仍有效的旧二进制文件缓存并写入 SQLite 后沿用；
  不重新调用 embedding。之后的 `sync` 增量（新增条目）与删除回收都只操作 SQLite。
- 失败回退：`index.js` 动态 import 失败（旧 Node 无 `node:sqlite`）会告警并退回二进制缓存；运行期存储错误会抛给 `memory_recall` 的向量降级路径。
- 性能参考（本机真实缓存只读、临时 DB）：2,312 条 512 维 — 迁移/写入约 58ms、DB 约 9.8MB、重载约 34ms；二进制文件为 4.85MB。
- `VectorIndex.stats()` 新增 `cacheBackend: 'file' | 'sqlite'`；`cachePath` 指向当前后端文件。
- 隐私：`vectors.sqlite` 与 `vectors-*.bin` 同属派生语义数据，不入版本库（`.gitignore` / CI 隐私闸）。
- 静态加密：开启 `security.encryption` 时 `vector.sqlite` 被跳过（SQLite 明文不兼容），`vectors-*.bin` 改为 `CME1` 二进制信封保存；
  无密钥/错密钥加载会 fail-closed（见 [ENCRYPTION.md](ENCRYPTION.md)）。

## 升级 / 回滚步骤

1. 停用插件或直接改配置：`provider` / `model` / `endpoint` / `maxChars`；
2. 下一轮 `memory_recall` 时 `VectorIndex.sync` 发现指纹不匹配 → 全量重算（本机实测约 15s / 1824 条 CPU，取决于条数与模型）；
3. 用 `memory_status` / `memory_dashboard` 看 `lastError`、向量条数与维度；
4. 回滚：恢复旧配置即可；若旧缓存文件仍在，会直接命中（否则重算）。SQLite 归档索引与 BM25 不受影响。

## 测试

- `tests/vector-index.test.mjs` 9 项：指纹（哪些因素变化/不变化）、增量与删除回收、模型切换分文件、provider/endpoint/maxChars 失效、
  旧缓存兼容、维度/空向量整体校验、HTTP 分批与鉴权、数量/空向量/HTTP 错误、超时、`createEmbedder` 选择。
- `tests/vector-sqlite.test.mjs` 5 项：SQLite 向量表 BLOB 往返/替换/重开、`VectorIndex` 增量同步与删除回收、指纹失效与维度失败不污染 DB、首次切换自动迁移、`resolveConfig` 合并（Node 无 `node:sqlite` 自动跳过）。
- 本地真实语料评测仍用 `eval/vector-eval.mjs`（含隐私用例与快照，不入仓）；结果见 `eval/VECTOR-RESULTS.md`。
