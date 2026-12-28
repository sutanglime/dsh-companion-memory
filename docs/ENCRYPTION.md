# 静态加密（P2-4，可选）

> 状态：**已实现（2026-12-28，v0.9.0 后未发布；默认关闭）**。AES-256-GCM 加密本地记忆文件；`tests/encryption.test.mjs` 10 项。
> 相关：[PRIVACY.md](PRIVACY.md) §5、[ROADMAP.md](ROADMAP.md) P2-4、[EMBEDDING.md](EMBEDDING.md) 存储后端。

## 开启方式

```yaml
security:
  encryption:
    enabled: true
    keyEnv: COMPANION_MEMORY_KEY   # 默认：从该环境变量读取 32 字节密钥
    keyFile: ''                    # 可选：密钥文件（相对 dataDir 或绝对路径；keyEnv 优先）
```

- 密钥格式：32 字节，支持 **64 位十六进制** 或 **base64**（例如 `randomBytes(32).toString('base64')`）。
- 建议用环境变量或权限受限的 `keyFile`（如 `enc.key`，不要提交到版本库）。
- 配置后**重启/重新加载插件**生效；不要把密钥写进公开仓库或 `cordis.patch.yml`。

## 覆盖范围

| 文件 | 启用后 | 说明 |
| --- | --- | --- |
| `records.json` | AES-256-GCM 文本信封 | 整份文档 JSON 加密 |
| `state.json` | 同上 | 连续性/计数器/水印 |
| `style-profile.json` | 同上 | 偏好、反馈、few-shot 文本 |
| `archive.jsonl` | 逐行文本信封 | 旧明文行仍可读，启用后自动重写为加密行 |
| `audit.jsonl` | 逐行文本信封 | 元数据也加密；启动时自动迁移旧明文行 |
| `vectors-*.bin` | `CME1` 二进制信封 | 向量缓存整体加密；旧明文缓存首次载入后自动改写 |
| `records.pre-v2.bak.json` | 文本信封 | 开启加密后新建的迁移前备份以密文保存 |

**不覆盖（如实说明）**：

- **SQLite 后端**（`archive-index.sqlite` / `vectors.sqlite`）是明文 SQLite 文件：开启加密时会**跳过并回退**内存索引 / 加密二进制向量缓存，并告警；
  旧的 SQLite 文件不会自动删除，需要手动清理（里面可能含原文/向量）。
- `memory_export` 写出的 soul 文件、以及任何手动 `/export` 或备份副本，不自动加密（soul 可用 `redact: true` 脱敏，但不是加密）。
- DSH 自己的会话日志（harness 存储）不在本插件控制内；系统快照/页面文件等由操作系统负责。
- 已存在的旧 `records.pre-v2.bak.json` 等历史备份不会自动重写；如为明文请自行删除或加密保存。

## 加密格式

- 算法：AES-256-GCM；每次写入随机 12 字节 IV；16 字节认证标签；AAD = `dsh-companion-memory:encrypted:v1`。
- 文本信封（单行 JSON，JSON/JSONL 文件通用）：
  `{"enc":"aes-256-gcm","v":1,"iv":"<base64>","tag":"<base64>","data":"<base64>"}`
- 二进制信封：`CME1` + 12 字节 IV + 16 字节 tag + 密文（用于 `vectors-*.bin`）。
- 认证加密：密钥不对或内容被改动会抛 `DECRYPT_FAILED`；缺密钥抛 `ENCRYPTION_KEY_REQUIRED`。

## 启用 / 迁移 / 回滚

1. **先备份** dataDir（尤其是密钥相关状态），停止插件/客户端写入；
2. 生成并安全保存 32 字节密钥（环境变量或 keyFile）；
3. 配置 `security.encryption.enabled: true` 后启动：
   - `MemoryStore.load()` 读取旧明文后，把仍是明文的 `records.json` / `state.json` / `archive.jsonl` 立即改写为加密信封；
   - 表达风格服务把旧明文 `style-profile.json` 改写为加密；
   - 启动时把旧明文 `audit.jsonl` 行重写为加密行；
   - `VectorIndex.load()` 读到旧明文向量缓存后改写为加密文件（不重新 embedding）；
   - 旧明文归档行与新加密行可混合读取（迁移友好），`purge` 时保留原行格式。
4. 若之前启用了 SQLite 后端：加密开启时它们会被跳过（回退内存索引 / 加密文件向量缓存）；确认索引已重建后手动删除旧 `archive-index.sqlite` / `vectors.sqlite`。

**fail-closed**：启用加密但未提供密钥、密钥非法、密钥不匹配或文件被篡改时，插件**拒绝以空记忆或明文继续**（抛错，不覆盖原文件）；
无密钥读取加密数据也会抛错，不会静默当成损坏而跳过/清空。

**回滚 / 换密钥注意**：当前没有自动「解密回明文」或「原地轮换密钥」工具。直接去掉密钥或换新密钥会导致旧数据无法解密（`DECRYPT_FAILED` 拒绝启动）；
请保留原密钥与备份；如需回明文或轮换，先用带密钥的环境导出/读取数据再重新写入（后续可加维护脚本）。

## 与其它安全措施的关系

- 静态加密是**纵深防御**，仍建议开启操作系统全盘加密（BitLocker / FileVault / LUKS）、收紧 dataDir ACL、使用加密备份/传输介质；
- 敏感信息检测/脱敏与删除审计见 [PRIVACY.md](PRIVACY.md)；
- `memory_export` 的 soul 文件仍可能含私密人格与记忆：分享前用 `redact: true` 并注意传输介质。

## 测试

`tests/encryption.test.mjs` 10 项：密钥生成/解析/环境变量与密钥文件、信封与二进制篡改/缺密钥、MemoryStore 加密与 fail-closed 不覆盖、
明文→加密迁移与混合归档、迁移备份加密、style 画像（含从加密归档 rebuild）、审计、向量缓存、归档重标（加密备份）、`resolveConfig` 合并。
