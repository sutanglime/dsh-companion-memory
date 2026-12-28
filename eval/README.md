# eval —— 召回评测

评测分两部分：

- `recall-eval.mjs`：纯 BM25（v0.3.1 行为）的基线评测，可对比门控方案；
- `vector-eval.mjs`：v0.4.0 实现链路（ArchiveIndex + VectorIndex + Python sidecar）评测。
- `dynamics-eval.mjs`：Dynamics / Generalization 合成评测（状态更新 + 跨会话迁移 + 记忆卡 supersede + 自动提炼冲突），
  结果见 `DYNAMICS-RESULTS.md`；`node eval/dynamics-eval.mjs --strict` 是 P1-1 的回归门禁（P1-1 修复后已通过）。
- **CI 门限**：`npm test` 与 GitHub Actions 会运行 `node eval/dynamics-eval.mjs --strict`，只依赖仓库内的合成
  `dynamics-fixtures.json` / `dynamics-cases.json`；本机真实快照（`eval-snapshot-*.jsonl`，不入仓）只做本地只读诊断，
  不参与严格指标。

## 说明

- 评测用例（`cases.json` / `paraphrase.json`）、BM25 排序导出（`bm25-*.json`）、
  向量缓存（`.vector-cache/`）和冻结快照（`companion-memory/eval-snapshot-*.jsonl`）
  **包含真实对话线索**，已被 `.gitignore` 排除，不随仓库发布。
- 要在本地复现：准备自己的 `cases.json`（格式 `{ "positives": [{id,cue,expect}], "negatives": [...] }`），
  其中 `expect` 是 `session_id#seq` 的数组；快照请从自己的归档做一份冻结副本。
- 运行向量评测前要准备 Python + fastembed：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install fastembed onnxruntime
$env:EMBED_PYTHON = "$PWD\.venv\Scripts\python.exe"
$env:EMBED_CACHE = "$PWD\.venv-cache"   # 可选
node eval\vector-eval.mjs
```
