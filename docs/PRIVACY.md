# 隐私与安全（P2-4）

> 状态：敏感信息检测/脱敏、删除审计、体检隐私项、跨机迁移文档已实现（2026-12-28，v0.9.0 发布）；
> **可选静态加密（AES-256-GCM，默认关闭）**也已实现（2026-12-28，v0.9.0 后未发布，见 §5 与 [ENCRYPTION.md](ENCRYPTION.md)）；
> 默认不启用时仍是本地明文，需要显式开启密钥与 `security.encryption.enabled: true`。
> 相关：[ROADMAP.md](ROADMAP.md) P2-4、[MEMORY-MODEL.md](MEMORY-MODEL.md) §6 迁移备份、[STYLE-PROFILE.md](STYLE-PROFILE.md) 存储。

## 1. 数据在哪里

全部在本地 `dataDir`（默认 `$DSH_HOME/companion-memory/`，可由 `dataDir` 配置覆盖）：

| 文件 | 内容 | 隐私级别 |
| --- | --- | --- |
| `records.json` | 记忆卡（摘要、关键词、出处摘录、`extensions.feedback` 等） | 私密 |
| `state.json` | 连续性状态（人格 / 当前状态）、计数器、归档水印 | 私密 |
| `archive.jsonl` | 对话原文归档（用户与助手可见正文） | 最敏感 |
| `style-profile.json` | 表达风格画像（聚合统计、偏好、反馈枚举、few-shot 示例文本） | 含少量原文 |
| `vectors-*.bin` | 向量缓存（派生数据，可由归档重建） | 派生，可读出语义 |
| `vectors.sqlite` | 可选 SQLite 向量表（派生数据，可由归档重建） | 派生，可读出语义 |
| `archive-index.sqlite` | 可选 SQLite FTS5 后端（含原文副本、chunk、token） | 等同 `archive.jsonl` |
| `audit.jsonl` | 删除/导出等审计（只含动作、时间、条数等元数据） | 低（仍不入仓） |
| `records.pre-v2.bak.json` 等 | 迁移前备份 | 私密 |

插件本身不主动上传这些文件；但 `memory_recall` / `memory_status` / `memory_export` 等工具返回的内容会进入
当前对话与模型请求，这是正常使用所必需的隐私边界。**不要把 dataDir 或插件目录打包发出去**；仓库的
`.gitignore` 与 CI 隐私闸覆盖了 `archive.jsonl`、`records.json`、`state.json`、`style-profile.json`、
`archive-index.sqlite`、`vectors.sqlite`、`audit.jsonl` 与 `node_modules`。

开启静态加密后，下表中的 `records.json` / `state.json` / `style-profile.json` / `archive.jsonl` / `audit.jsonl` /
`vectors-*.bin` / 新迁移备份会以加密信封保存（SQLite 后端不兼容、会被跳过），详见 [ENCRYPTION.md](ENCRYPTION.md)。

## 2. 默认本地 embedding

`archiveIndex.vector.provider` 默认 `python`（本地 fastembed 侧车，模型 `BAAI/bge-small-zh-v1.5`），
归档文本不离开本机。只有显式改为 `provider: http` 并配置 `endpoint` 时，待向量化的文本才会发往该端点；
不想启用向量通道就保持 `vector.enabled: false`（退回纯 BM25 词法检索，默认即关闭）。

## 3. 敏感信息检测与脱敏

`lib/privacy.js` 提供纯函数（无 IO、确定性）：

- `analyzeSensitive(text)` → 只返回类型计数（不返回值本身）；
- `redactSensitive(text)` → 把命中片段替换为 `[已脱敏:<类型>]`；
- `redactDeep(value)` → 递归脱敏对象/数组里的字符串，不修改入参；
- `scanRecordSensitive(record)` → 扫描卡片摘要、关键词、出处摘录。

识别类型（启发式，按优先级处理重叠匹配）：

| 类型 | 示例形态 | 说明 |
| --- | --- | --- |
| `private_key` | `-----BEGIN ... PRIVATE KEY-----` 块 | |
| `api_key` | `sk-...` / `ghp_...` / `github_pat_...` / `xox?-...` / `AKIA...` / `AIza...` / `glpat-...` / JWT | 常见令牌前缀 |
| `bearer` | `Bearer <长令牌>` | |
| `email` | `name@example.com` | |
| `id_card` | 18 位身份证号（含出生日期结构） | 形状校验，不校验校验位 |
| `bank_card` | 16–19 位数字（可带空格/横线） | Luhn 校验通过才报 |
| `phone` | 中国大陆手机号，可带 `+86` | |
| `secret_assignment` | `password = ...` / `token: ...` 等 | 排除 `undefined` / `null` / `example` 等占位词 |

**接入点（均为可选/只读，不自动改写数据）**：

- `memory_checkup`：对有效卡做敏感信息扫描，命中时新增 `sensitive_data`（medium）问题，只列出卡片 id 与类型计数，
  **不回显原值**；`counts.privacy = { cardsWithSensitive, types }`，并给出处理建议。`memory_dashboard` 的体检摘要自动包含。
- `memory_export { redact: true }`：仅对**导出副本**做深度脱敏（本机 records/state 不变），返回
  `redaction: { applied, total, types }`；soul 文本中敏感片段变为 `[已脱敏:<类型>]`。默认 `false`（导出完整原件）。
- 未接入自动改写：`memory_recall` 输出、`memory_remember`、`archive.jsonl` 均不会被自动脱敏；是否需要脱敏由用户显式调用。

**边界**：模式匹配不是 DLP，可能漏报（新前缀、变形号码、图片/附件）也可能误报（讨论技术文档时引用示例密钥）；
报告只给计数和卡片 id，人工核对后再决定删除/更正。真实库只读聚合扫描（2026-12-28，仅计数）：7 张有效卡 0 命中；
归档 5,730 条约 6 条命中，未做自动改写。

## 4. 删除与审计

`lib/audit.js` 维护 append-only 的 `dataDir/audit.jsonl`，只接受白名单元数据字段：

```json
{"at":"2026-12-28T15:30:00.000Z","action":"memory.delete","target":"m-xxx","count":1,"mode":"delete"}
{"at":"2026-12-28T15:31:00.000Z","action":"archive.purge","count":23,"scope":"all"}
```

- 字段上限：`action` / `mode` / `scope` / `target` 字符串 ≤80 字，`count` 为非负整数；
  **reason、原文、摘要、密钥、导出内容一律不写入**。
- 已接入动作：`memory.delete`（`memory_forget delete`，同时若有归档副本被清 `archive.purge` scope=`memory`）、
  `archive.purge`（scope=`all` / `session` / `before` / `memory`）、`archive.reclassify`（`apply:true` 且 changed>0）、
  `style.clear`、`import.replace`、`export`（mode=`full` / `redacted`）。
- 写入失败被吞掉，不阻断删除/导出等主操作；读取时坏行跳过。
- 查看：`memory_dashboard` 返回 `audit: { total, recent }`（最近 5 条）与摘要中的「审计：N 条…」；
  命令行 `node scripts/memory-dashboard.mjs --data-dir <dir> --json`。

**删除边界（重要）**：

- `memory_forget delete` 删除卡片、清理 `memory_id` 对应的归档副本，并使已授权召回副本失效；
- `memory_archive purge` 只清本插件归档副本，**不删除 DSH 会话日志**（由 harness 保留策略管理）；
- `memory_import replace` 会替换记忆卡与连续性，但**不触碰 `archive.jsonl`**；
- 已生成的向量缓存与 SQLite 索引会在归档变更后重建/同步（`refreshArchiveCaches`）；外部备份、导出副本、系统快照不在本插件控制内。

## 5. 静态加密（可选，默认关闭）

已实现可选的 AES-256-GCM 静态加密（`security.encryption.enabled: true`，密钥来自 `keyEnv` 或 `keyFile`）：

- **覆盖**：`records.json` / `state.json` / `style-profile.json`（整份文本信封）、`archive.jsonl` / `audit.jsonl`（逐行信封）、
  `vectors-*.bin`（`CME1` 二进制信封）、开启加密后新建的迁移备份；启用后首次加载会把仍是明文的数据/画像/审计行/旧向量缓存自动改写为加密信封。
- **不覆盖**：可选 SQLite 后端（`archive-index.sqlite` / `vectors.sqlite`，明文 SQLite；开启加密时被跳过并回退内存索引/加密文件缓存，旧文件需手动删）、
  `memory_export` 写出的 soul 文件、本插件之外的 DSH 会话日志与系统快照、旧的历史备份。
- **fail-closed**：缺密钥、密钥非法、密钥不匹配或数据被篡改时拒绝以空记忆/明文继续，也不会覆盖原文件；
  密钥丢失则加密数据不可恢复（请备份密钥）；目前没有自动回明文/原地轮换密钥工具。
- 详见 [ENCRYPTION.md](ENCRYPTION.md)。即使开启静态加密，仍建议：

- 开启操作系统全盘加密（BitLocker / FileVault / LUKS），收紧 dataDir 的目录 ACL；
- 备份与跨机传输使用加密介质/加密压缩包；`memory_export redact:true` 仅对导出副本脱敏，不能替代加密；
- 不要把 dataDir、`cordis.patch.yml`（本机配置）或任何 `*.bak.json` 提交进版本库。

## 6. 跨机迁移策略

**要迁移什么**

| 内容 | 建议方式 | 说明 |
| --- | --- | --- |
| 记忆卡 + 连续性（灵魂） | `memory_export` → `memory_import` | merge 保留本机同 id；replace 需 `confirm:true` + `reason`，会替换记忆卡与连续性 |
| 对话原文归档 | 手动复制 `archive.jsonl`（停插件后） | `memory_export` 明确**不含**归档；`memory_import` 不清空目标归档 |
| 表达风格画像 | 可选复制 `style-profile.json` | 派生自归档的聚合数据；不复制则在新机 `memory_style rebuild` 重算 |
| 向量缓存 | 建议不复制 | `vectors-*.bin` / 可选 `vectors.sqlite` 均由 `VectorIndex` 按需重建；模型或路径变化时自动失效 |
| 静态加密密钥 | 单独安全传递（不要放同目录明文） | 开启静态加密时必须带对应密钥，复制密文文件没有密钥无法解密；密钥丢失不可恢复 |
| SQLite 索引 | 建议不复制 | 删除后首次召回自动重建；或由 `ensureFresh` 检测归档大小后重建 |
| 审计日志 | 可选复制 `audit.jsonl` | 仅元数据，追加写；不复制不影响功能 |

**步骤（目标机）**

1. 旧机：`memory_export { redact: true }`（要分享/经不可信介质时）或普通导出（仅自己备份）到加密介质；
   若需带走原文归档，停插件后复制 `archive.jsonl`；
2. 新机：安装插件并加载一次（生成 dataDir）→ `memory_import { mode: 'merge' }`，或确认要整份覆盖时
   `mode: 'replace', confirm: true, reason: '用户原话'`；
3. 把旧机 `archive.jsonl` 放到新机对应 dataDir（停插件时覆盖/追加；合并两机的归档需自行去重 `(session_id, seq)`）；
4. 启动后运行 `memory_dashboard` / `memory_status` 核对卡片数、归档条数、索引与向量；向量/SQLite 索引首次召回会自动重建；
5. 作用域隔离：绑定作用域的 `MemoryCenter`（群/共享/人格）按作用域目录隔离，跨作用域迁移需显式 scope 文档，默认拒绝未带 scope 的旧文档导入非 private 作用域。

**不要做**：直接拷贝 `records.json` 覆盖新机文件（跨版本可能跳过迁移/备份）；只拷 `vectors-*.bin` / `vectors.sqlite` 或
`archive-index.sqlite` 而不拷归档；在公开渠道分享未脱敏的 soul 或归档副本。

## 7. 测试与回归

- `tests/privacy-audit.test.mjs` 9 项：识别各敏感类型与不误报、脱敏（含不修改入参）、卡片扫描、体检 `sensitive_data`
  不回显原值、审计白名单字段与坏行处理、`memory_forget delete` / `archive purge` / `style clear` / `export redact:true` 审计、
  看板审计汇总。
- `tests/encryption.test.mjs` 10 项：密钥解析/环境变量与密钥文件、信封与二进制篡改/缺密钥、MemoryStore 加密与 fail-closed 不覆盖、
  明文→加密迁移与混合归档、迁移备份加密、style 画像（含从加密归档 rebuild）、审计、向量缓存、归档重标（加密备份）、`resolveConfig` 合并。
- 既有回归：`npm test`（selfcheck 75、checkup 17、output-schema 32、archive-sqlite 5、style-profile 23、encryption 10 等）、
  `eval/dynamics-eval.mjs --strict`、`scripts/cache-audit.mjs`、`scripts/token-benchmark.mjs`。
- CI 隐私闸：`git ls-files` 不得包含 `archive.jsonl` / `archive-index.sqlite` / `vectors.sqlite` / `records.json` /
  `state.json` / `style-profile.json` / `audit.jsonl` / `node_modules`。
