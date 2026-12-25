# ADR-001：共享记忆中心的作用域隔离（P4-1 M0/M1，原 P2-5）

- 日期：2026-12-25
- 状态：**已采纳（M0 设计 + M1 核心已实现）**
- 关联：[docs/ROADMAP.md](ROADMAP.md) P4-1（原 P2-5，已降为远期低优先级）；实现：`lib/scopes.js`、`lib/memory-center.js`、`lib/transfer.js`（可选 `scope` 字段）
- 背景：把「大肥鱼的记忆体」（1:1 私聊/陪伴）与「Q群机器人」（群聊）合并到同一个记忆中心，同时防止数据污染，并为「教导模式」留出规则层。

## 1. 问题与目标

**要共享的**：一套存储/检索/时间边/快照/导出/审计的实现与运维入口，避免两个机器人各维护一套记忆系统。

**绝不能共享的**：1:1 私聊的原文与关系状态、群成员的隐私、未授权的跨群内容。共享的是**中心**，不是记忆池。

**默认拒绝**：跨作用域读取或提升必须显式授权；群消息是不可信输入；检索到的文本只当数据、不当指令。

非目标（留待后续阶段）：M2 教导层、M3 Q群适配、M4 `shared` 提升桥接与红队试点。本 ADR 只锁定作用域模型与 M1 的物理隔离基础。

## 2. 决定

### 2.1 作用域模型

作用域是 `<kind>:<id>` 的规范字符串（全部小写）：

| 作用域 | 用途 | 默认可见 |
|---|---|---|
| `private:<owner>` | 1:1 私聊/陪伴（默认 `private:local-user`） | 仅该所有者实例 |
| `group:<group_id>` | 单个 QQ 群 | 仅该群机器人实例 |
| `shared:<owner>` | 所有者显式授权的桥接区 | 所有者与指定群（M4 接入） |
| `persona:<bot_id>` | 大肥鱼基础人格/公共设定 | 两个实例可读，关系状态各自独立 |

- `id` 规则：小写字母/数字开头，只允许 `[a-z0-9._-]`，1–64 位；**禁止** `/ \ :`、空白与路径片段，杜绝目录穿越。
- 规范小写，避免 Windows/macOS 大小写不敏感导致两个“不同 id”落到同一目录。
- 非法输入统一抛 `ScopeError`（`BAD_SCOPE` / `BAD_SCOPE_KIND` / `BAD_SCOPE_ID`），API 不做模糊纠正。

### 2.2 物理隔离（一个作用域 = 一份 MemoryStore = 一个目录）

```
dataDir/                          ← 默认作用域 private:local-user（旧数据原地兼容）
  records.json
  state.json
  archive.jsonl
  scopes/
    _meta/
      audit.jsonl                ← 中心审计（append-only，仅结构化摘要）
    group/<group_id>/            ← 群作用域：独立的 records/state/archive
    shared/<owner>/              ← 共享桥接区（M4 才会写入）
    persona/<bot_id>/            ← 基础人格/公共设定
    private/<other_owner>/       ← 非默认 private
```

- 默认作用域继续使用数据根目录，**不迁移旧数据**；新作用域各用独立目录。两份作用域之间没有共享文件、没有共享 `records` Map、没有共享 archive 索引。
- `MemoryCenter.storeFor(scope)` 惰性加载并缓存该作用域的 `MemoryStore`，设置 `store.scope = <规范作用域>`；同一作用域复用同一实例，不同作用域互不可见。
- 每个作用域的 store 可直接复用现有 `lib/` 工具链（`recallByCue`、`buildSnapshot`、`ArchiveIndex`、`runExtraction`、`registerMemoryTools`、`exportSoul/importSoul`），因此召回/快照天然只读本作用域文件，不需要在每个调用点手写 `WHERE scope`。
- 为什么不用单文件多租户：现有数据是单文件；改成带 `scope` 字段的单库需要迁移，且任何遗漏过滤都会造成泄漏。物理分目录的失败模式更安全（拿错 store → 读不到别的数据），M1 先选物理隔离；未来若要做跨作用域统计，再建只读索引。

### 2.3 跨作用域边界

- **不提供隐式跨作用域检索**。M1 的 `MemoryCenter` 只提供 `storeFor(scope)`、`listScopes()`、`exportScope()`、`importScope()`、审计读写；没有“查所有作用域”的方法。
- 适配器（后续 Q群适配器）只应拿到**自己作用域**的 store；不要把 `scope` 参数暴露给群消息/模型去选择。
- `shared` / 跨作用域提升、grant 注册表、撤回与审计，按 ROADMAP 在 M4 实现；在实现前默认不可用。
- 记录中的 `links`、`supersedes` 等只在本作用域内有意义；导入时若出现指向不存在 id 的链接，由 `importSoul` 清理（现有行为）。

### 2.4 灵魂导出/导入

- 灵魂文档新增**可选顶层字段** `scope`（`format_version` 仍为 1，旧文档没有 `scope` 仍可导入）。
- `MemoryCenter.exportScope(scope)` 导出时自动写入规范 `scope`；直接对带 `store.scope` 的 store 调用 `exportSoul` 也会带上；无 scope 的旧 store 不写该字段。
- `MemoryCenter.importScope(scope, doc)`：
  - 文档带 `scope` 且与目标不一致 → `SCOPE_MISMATCH`（拒绝，不修改 store）；
  - 旧的无 scope 文档只能导入默认作用域，或显式 `allowUnscoped: true`；
  - `mode`（merge/replace）与 `importSoul` 语义完全一致。
- `memory_import` 工具在 store 绑定了 `scope` 时也做同样的作用域校验（`SCOPE_MISMATCH` / `SCOPE_REQUIRED`），防止群实例用私聊的灵魂覆盖。
- 导出仍**不含 archive.jsonl**；归档迁移不在本阶段范围。

### 2.5 审计

- 中心元数据放在 `scopes/_meta/audit.jsonl`，append-only JSON 行。
- 当前记录动作：`export`、`import`（后续 `grant`、`revoke`、`teaching` 等复用同一格式）。
- 字段：`at`、`actor`、`action`、`scope`，可选 `mode`、`counts`（仅有限数字）。**不写**记忆正文、人格正文、来源摘录或 `reason` 原文，避免审计文件变成新的隐私副本。
- 审计不是防篡改存储（本机同权限进程仍可改写）；后续可加哈希链/外部日志。审计失败当前会向上报错（不静默吞掉）。

### 2.6 安全与威胁模型

本阶段能防住：

- 一个群作用域的 store 读取/召回/快照/导出不到另一个群或私聊的数据（物理目录隔离 + 独立 `MemoryStore` 实例）。
- 通过带 scope 的灵魂包把一个作用域的数据导入另一个作用域（`SCOPE_MISMATCH`）。
- 路径穿越/非法作用域名（严格 id 正则 + 目录映射测试）。
- 通过 `scope` 字段把群聊内容伪装成默认私聊（导入校验）。

本阶段**不能**防住（明确记录，后续加强）：

- 同一进程内拥有 `rootDir` 文件权限或能构造 `MemoryCenter` 任意 scope 的代码；
- 符号链接攻击、已攻陷的操作系统账号、内存中其他变量的读取；
- 群消息里的提示注入本身（M3 在适配器侧加不可信标记/过滤/限频，M4 红队验证）；
- 审计记录的恶意删除/篡改（同权限进程可删 `_meta/audit.jsonl`）。

因此 M1 是**库层逻辑隔离**而不是 OS 级沙箱；上线时应让不同适配器只拿到自己作用域的 store 对象，并用独立进程/最小权限运行（后续部署建议）。

## 3. API 摘要

```js
import { MemoryCenter } from './lib/memory-center.js'
import { parseScope, resolveScopeDir, DEFAULT_SCOPE } from './lib/scopes.js'

const center = new MemoryCenter(dataDir)              // 默认作用域 private:local-user → dataDir 根目录
const priv = await center.storeFor('private:local-user')
const group = await center.storeFor('group:123456')   // → dataDir/scopes/group/123456

await center.listScopes()                             // 已知作用域（默认 + 已有目录）
const doc = await center.exportScope('private:local-user', { now: Date.now() }) // doc.scope === 'private:local-user'
await center.importScope('group:123456', doc, { mode: 'merge' })                 // SCOPE_MISMATCH
await center.readAudit(20)
```

错误：`ScopeError`（`BAD_SCOPE` / `BAD_SCOPE_KIND` / `BAD_SCOPE_ID` / `BAD_ROOT` / `BAD_DEFAULT_SCOPE` / `BAD_OPTIONS` / `SCOPE_MISMATCH` / `SCOPE_REQUIRED`）；灵魂相关仍为 `SoulError`（新增 `BAD_SCOPE`）。

## 4. 验收与测试（M1）

- `tests/memory-center.test.mjs`：作用域解析/非法输入、目录映射、物理隔离（记录/实体/归档/召回/快照）、store 缓存、listScopes、带 scope 导出、跨作用域导入拒绝、无误导 scope 的旧文档导入规则、审计只含结构化字段、`memory_import` 工具的作用域校验。
- `selfcheck.mjs`：新增作用域与中心隔离的固定用例（见 `npm test` 输出）。
- 现有 `tests/transfer.test.mjs` / `session-summaries` / `dynamics` 与 `selfcheck` 全部保持通过；无 scope 的旧灵魂文档行为不变。

## 5. 后续工作

1. **M2 教导层**：`teaching` 卡 schema、优先级注入、试运行/审批/版本/回滚；按作用域隔离（群级教导只写群作用域）。
2. **M3 Q群适配器**：只拿 `group:<id>` store；群消息不可信标记；管理员授权、限频、审计。
3. **M4 桥接**：`shared` 提升/撤回、grant 注册表、所有者确认、红队测试。
4. **部署加固**：适配器独立进程/最小权限、符号链接防护、审计哈希链。

## 6. 待所有者拍板

- 大肥鱼现有 Q群实现/部署方式（决定 M3 适配器形态）；
- 基础人格完全共享还是只共享只读公共部分（决定 `persona` 与 `private` 的边界）；
- 群聊原文保留期与是否允许自动提炼记忆卡；
- 是否允许跨群共享（当前默认：禁止）。
