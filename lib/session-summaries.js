/**
 * 会话摘要层（LiCoMemory 灵感）：归档原文 → 会话级摘要/关键词 → 线索路由 → 回到原文。
 *
 * 现有召回是「memory cards + archive chunks」；这里补的是中间层：
 * 每个会话先压成 {session_id, summary, keys, first_at, last_at, turn_count, source_ids}，
 * 线索先命中会话摘要（确定性的字词匹配，不用 LLM、不用向量），再把命中会话的原文条目交回调用方。
 * 摘要本身是可丢弃的派生数据：随时可以从 archive.jsonl 重建，不新增事实来源。
 *
 * ---------------------------------------------------------------------------
 * API（除持久化两个函数外全部纯函数，无 I/O、无时钟、无随机、不修改入参）
 * ---------------------------------------------------------------------------
 * - groupBySession(entries) -> Map<session_id, entry[]>
 *     只收「对话轮次」：kind 缺省或 'turn'（ArchiveIndex.entries 没有 kind 字段，按对话处理；
 *     memory card 等 kind !== 'turn' 会被排除）、speaker 为 user/assistant、有非空 text、
 *     system_context !== true 且不以注入上下文标记开头（复用 archive.js 的 looksLikeInjectedContext）。
 *     组内按 (at, seq) 升序；同一 session#seq 重复条目只保留第一条；没有 session_id 的条目跳过。
 * - buildSessionSummary(sessionId, entries, opts) -> summary
 *     返回 { session_id, summary, keys, first_at, last_at, turn_count, source_ids }。
 *     summary 为抽取式：按时间取用户发言首句拼接，剩余空间再补助手首句，总长 ≤ summaryMaxChars（默认 200）。
 *     keys 为 3-8 个（内容不足时更少）：拉丁词与中文词（按词频/用户权重加权，拉丁词再乘 latinBoost）；
 *     中文用运行时自带的 Intl.Segmenter 按词切分，相邻单字词两两合并（如 硅+基、插+件），避免同一词在不同上下文里切法漂移；
 *     运行时没有 Intl.Segmenter 时退回「拉丁整词 + 中文二元组」（与 engine.tokenList 同思路）。
 *     只取 2..maxKeyChars 字，过滤高频停用词（SUMMARY_STOP_TOKENS）以及数字/代码碎片：
 *     纯数字（10、1.4815、2026-01-10…）、只含符号/下划线的 token、含下划线的标识符（end_if、my_var…）、
 *     以及 true/false/null/undefined 等代码关键字都不进 keys，也不参与线索覆盖率计算。
 *     turn_count = 参与摘要的可用对话条目数（含 user 与 assistant）；source_ids 形如 `${session_id}#${seq}`
 *     （与 ArchiveIndex 的 entry.id 一致），按时间顺序。
 *     只收 session_id 与 sessionId 相同的条目；没有 session_id 的条目不属于任何会话，跳过。
 *     没有可用条目时返回 { summary: '', keys: [], first_at: null, last_at: null, turn_count: 0, source_ids: [] }。
 * - buildSessionSummaries(entries, opts) -> summary[]
 *     分组后逐个建摘要，按 last_at 降序（同时间按 session_id 升序）；opts.maxSessions（默认 0 = 不限）。
 *     既抽不出正文也抽不出关键词的会话（如只有标点）不输出。
 *     opts.maxEntriesPerWindow（默认 0 = 不切窗，输出与旧版完全一致）：>0 时等价于
 *     buildWindowSummaries(entries, opts)，一个会话按连续条目切成多个窗口摘要，同会话多条一起返回。
 * - buildWindowSummaries(entries, opts) -> windowSummary[]（新增，超长综合会话用）
 *     每个会话按 groupBySession 过滤/去重/排序后的可用条目，按 opts.maxEntriesPerWindow 切连续、不重叠窗口
 *     （<=0 时每个会话只出一个窗口）。每条摘要保留原始 session_id，并多带：
 *       window_index（会话内从 0 开始的时间序）、window_count（该会话窗口总数）、
 *       entry_ids（本窗口原始条目 id，与 source_ids 相同，形如 `${session_id}#${seq}`，与 ArchiveIndex.byId 对齐）。
 *     keys/summary 只从本窗口条目抽取，所以长会话里「民宿/发票」这类局部话题不会再被全局高频词淹没。
 *     排序：last_at 降序、session_id 升序、window_index 升序；opts.maxSessions 限制会话数（同一会话的窗口都保留）。
 *     长综合会话（几百到几千轮）建议 maxEntriesPerWindow 取 30-60；窗口只影响摘要/路由，返回给用户的
 *     items 仍是原始条目。
 * - scoreSessionSummary(summary, cue, opts?) -> { score, matchedKeys, keyCoverage, summaryCoverage, phraseHit, strong, cueTokens }
 *     确定性匹配：中文按词（Intl.Segmenter 或降级二元组）、拉丁按整词；cue 只保留非停用词 token。
 *     score = 0.7*keyCoverage + 0.3*summaryCoverage（按 cue 内容 token 权重归一：拉丁 2、中文词 1、单字 0.5）；
 *     任一 key 作为词/短语原文出现在 cue 中时 phraseHit = true，score 不低于 0.6（高精度证据）；
 *     纯拉丁 key 要求整词出现在 cue 的拉丁 token 里（"api" 不会命中 "rapid"）。
 *     strong = 至少命中 1 个 key，且（phraseHit 或 keyCoverage ≥ minKeyCoverage）。
 *     空 cue 或只有停用词的 cue 返回 score 0 / strong false。
 * - routeSessions(summaries, cue, opts?) -> { accepted, acceptedBy, matched, candidates, bestScore, scored, total, limit, cueTokens, reason }
 *     门控（与 ArchiveIndex.search 的 accepted 风格一致，宁缺毋滥）：
 *       matched 里的每个会话必须 strong && score ≥ minScore && matchedKeys ≥ 1。
 *     弱匹配（有命中但不过门控）只进 candidates，不注入。candidates 是全部 score>0 的候选（含已过门控的，
 *     便于调用方做融合/展示），按 score 降序、last_at 降序、session_id 升序、window_index 升序。
 *     accepted 反映「是否有会话过门控」，matched 才受 limit 限制；limit=0 时 accepted 仍可能为 true。
 *     同一 session 的多个窗口（window summary）只保留分数最高的那一条（同分取 last_at 更晚的窗口），
 *     matched 与 candidates 都按 session_id 去重，limit 按会话计数；窗口行额外带 window_index / window_count，
 *     matched 行还带 entry_ids。普通（不切窗）摘要的输出字段与旧版一致。
 *     reason：'empty_cue' | 'no_cue_tokens' | 'no_summaries' | 'no_match' | 'weak_only' | null。
 *     opts: { limit=3, minScore=0.5, minKeyCoverage=0.35, maxCandidates=12 }。
 * - recallViaSessions(entries, cue, opts?) -> { accepted, cue, matched, candidates, items, truncated, reason }
 *     端到端：buildSessionSummaries → routeSessions → 取命中会话的原文条目。
 *     opts 同时接受 route 与 recall 选项：{ limit=3, minScore, minKeyCoverage, maxCandidates,
 *       maxItemsPerSession=4, maxItems=12, maxItemChars=240, summaries?, maxEntriesPerWindow=0 }。
 *     items 优先取与 cue 词面重叠的原文条目（按条目相关性降序、同分按时间升序），没有相关条目时退回最早条目；
 *     命中窗口摘要（行带 window_index）时只从该窗口的 entry_ids/source_ids 里取原文，不会带出同会话其他窗口；
 *     命中的条目 id 始终是原始 `${session_id}#${seq}`（与 ArchiveIndex.byId 一致）。
 *     每条为 { id, session_id, seq, at, speaker, score, session_score, text, text_truncated }，
 *     score 是条目与 cue 的权重覆盖率（0..1），session_score 是会话路由分。
 *     maxItemChars=0 表示不截断 text；maxItemsPerSession / maxItems 为 0 表示不返回条目。
 *     opts.summaries 可传入已建好的摘要，避免每轮重算。
 * - saveSessionSummaries(path, summaries) / loadSessionSummaries(path)
 *     JSON 文档 { version: 1, updated_at, summaries }；save 建父目录、串行队列 + 临时文件 + rename 重试
 *     （与 store.js 的原子写策略一致），只依赖 node:fs/promises。load 遇到 ENOENT 或损坏 JSON 返回 []
 *     （摘要可重建，不阻塞启动），其余 IO 错误照常抛出；返回数组内保留原字段，顺序不变。
 *
 * ---------------------------------------------------------------------------
 * 给 lead 的集成建议（memory_recall 第三通道 / 加权）
 * ---------------------------------------------------------------------------
 * 1. 数据源：可直接传 `archiveIndex.entries`（形状 {idx,id,session_id,seq,at,speaker,text,len,tf}，没有 kind，
 *    已由 ArchiveIndex 滤掉注入上下文——本模块对缺少 kind 的条目按普通对话处理），也可传
 *    `store.readArchiveLines()` 的原始条目（kind:'turn'）。两者都兼容，不会修改入参数组。
 * 2. 何时接入：仅在 `recallViaSessions(...).accepted === true` 时，把 `items` 作为「会话摘要通道」的补充证据，
 *    与 cards / archive 通道分栏合并；`candidates` 里 strong=false 的行只进候选卡，不注入正文。
 *    如果 memory_recall 已有 archive 通道，建议顺序：cards 强命中 → archive 命中 → 会话摘要命中补充
 *    （同一 session#seq 去重，摘要通道只补充 archive 未覆盖的条目）。
 * 3. 防「confidently wrong」：
 *    - 摘要是抽取式的，只证明「这个会话在聊这些词」，不证明任何事实；注入时必须保留原文条目/出处，
 *      不要把 summary 或 keys 当成事实陈述写给用户。
 *    - 第一版建议只在 phraseHit（key 原文出现在线索里）且 items ≥ 1 时注入；按 minScore 调高到 0.6 更保守。
 *    - 注意中文同词歧义：只要线索原样含有会话的某个关键词（如「流动」「处理」），就会被判 phraseHit；
 *      因此线索很短或关键词本身很泛时，宁可只展示 candidates，不要直接注入正文。
 *    - 不要仅凭 candidates（弱匹配）生成「你上次说……」句式；命中多条且分数接近时，按现有 ambiguous 风格处理，
 *      宁可让用户补一句线索。
 *    - 线索是纯停用词（如「什么」「那个」）时 routeSessions 会返回 reason='no_cue_tokens'，必须当作未命中，不要退回全量候选。
 * 4. 预算：items 受 maxItems / maxItemsPerSession / maxItemChars 控制；渲染进 recalledTokens 预算时仍应
 *    用 engine.estimateTokens 合并计数，并给渲染行留 +8 token 余量（与现有快照一致）。
 * 5. 持久化：可把 buildSessionSummaries 的结果存到数据目录（例如 session-summaries.json），归档变更时重建；
 *    也可以完全不持久化——每次对 archiveIndex.entries 重建的开销是 O(entries)，条目数万时仍可接受但建议按变更缓存。
 *    超长综合会话（主会话几百上千轮）建议改用 buildWindowSummaries(entries, { maxEntriesPerWindow: 30~60 })
 *    或给 recallViaSessions / buildSessionSummaries 传 maxEntriesPerWindow；窗口摘要可同样持久化。
 *    未切窗（默认 maxEntriesPerWindow=0）时所有输出与旧版字段、排序、召回完全一致。
 * 6. 核心摘要/路由函数不落盘、不读环境变量、不联网、不调用模型（只有 save/load 碰文件系统）；
 *    停用词表与默认参数对象见下方导出常量。
 *    lead 若想统一配置，可把 SUMMARY_DEFAULTS / ROUTE_DEFAULTS 的字段并入 engine 的 archiveIndex 配置段，
 *    但当前实现不依赖 engine 的配置解析：中文按词（Intl.Segmenter，降级为 engine.tokenList 同思路的二元组）、
 *    拉丁按整词，注入标记判断复用 lib/archive.js 的 looksLikeInjectedContext。
 *    已知边界：Intl.Segmenter 的词边界随 Node 内置 ICU 版本略有差异；同一运行环境内完全确定，
 *    不同 Node 版本的结果可能有少量差异，换环境后请以测试与真实归档复核。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { looksLikeInjectedContext } from './archive.js'

/** 会话摘要生成参数（buildSessionSummary / buildSessionSummaries 可用同名 opts 覆盖）。 */
export const SUMMARY_DEFAULTS = Object.freeze({
  summaryMaxChars: 200,
  maxSummaryClauses: 4,
  clauseMaxChars: 80,
  includeAssistant: true,
  minKeys: 3,
  maxKeys: 8,
  maxKeyChars: 24,
  userWeight: 1,
  assistantWeight: 0.5,
  latinBoost: 1.6,
  maxSessions: 0,
  // 0 = 不切窗（一个会话一条摘要，保持原行为）；>0 = 每个会话按可用条目顺序切成连续窗口。
  maxEntriesPerWindow: 0,
})

/** 会话路由门控参数（宁缺毋滥，弱匹配只进 candidates）。 */
export const ROUTE_DEFAULTS = Object.freeze({
  limit: 3,
  minScore: 0.5,
  minKeyCoverage: 0.35,
  maxCandidates: 12,
})

/** 端到端召回参数。 */
export const RECALL_DEFAULTS = Object.freeze({
  maxItemsPerSession: 4,
  maxItems: 12,
  maxItemChars: 240,
})

/**
 * 关键词/线索共用的停用词表：高频框架词、代词、语气词与泛词。
 * 只过滤 token（拉丁整词 / 中文词 / 中文二元组 / 单字），不做同义改写或模糊匹配；
 * 表内也包含若干对话框架词（记得、上次、那个、看看、顺便、今天…），避免它们抢关键词与拉低线索覆盖率。
 */
export const SUMMARY_STOP_TOKENS = new Set([
  // 中文单字（分词器可能产出单字词；降级二元组模式下仅片段长度为 1 时才会产出单字）
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '我', '你', '他', '她', '它', '们',
  '是', '在', '有', '和', '就', '不', '也', '都', '很', '还', '要', '会', '能', '把', '被', '给',
  '让', '对', '向', '从', '与', '及', '或', '但', '而', '又', '再', '才', '只', '个', '这', '那',
  '哪', '谁', '什', '么', '怎', '样', '好', '去', '来', '到', '上', '下', '里', '中', '时', '后',
  '前', '些', '点', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十',
  // 中文高频二元组 / 对话框架词
  '什么', '怎么', '怎样', '如何', '为什么', '这个', '那个', '哪个', '这些', '那些', '一下', '一个',
  '一些', '一点', '我们', '你们', '他们', '她们', '它们', '自己', '可以', '可能', '应该', '需要',
  '已经', '正在', '还是', '或者', '但是', '因为', '所以', '如果', '然后', '就是', '不是', '没有',
  '知道', '记得', '上次', '之前', '以后', '时候', '现在', '今天', '明天', '昨天', '事情', '东西',
  '问题', '情况', '感觉', '觉得', '帮忙', '帮我', '请问', '告诉', '出来', '起来', '这样', '那样',
  '这里', '那里', '一直', '有点', '真的', '其实', '比较', '非常', '我想', '想去', '想要', '看看',
  '说说', '问问', '顺便', '麻烦',
  // 英文停用词（长度 1 的拉丁片段在分词阶段已丢弃）
  'the', 'and', 'for', 'with', 'that', 'this', 'these', 'those', 'have', 'has', 'had', 'was', 'were',
  'are', 'you', 'your', 'how', 'what', 'when', 'where', 'which', 'about', 'from', 'into', 'can',
  'will', 'would', 'should', 'could', 'please', 'just', 'really', 'very', 'not', 'but', 'then',
  'than', 'there', 'here', 'they', 'them', 'his', 'her', 'its', 'our', 'out', 'all', 'any', 'some',
  'one', 'two', 'did', 'does', 'doing', 'done', 'get', 'got', 'let', 'ok', 'okay', 'yes', 'yeah',
  'hi', 'hello', 'hey', 'to', 'is', 'it', 'of', 'on', 'in', 'at', 'by', 'or', 'as', 'be', 'me',
  'my', 'we', 'us', 'no', 'so', 'up', 'do', 'if', 'an', 'am', 'pm', 'oh', 'ah', 'well', 'also',
  'too', 'more', 'most', 'much', 'many', 'been', 'being', 'shall', 'may', 'might', 'must', 'need',
  'want', 'like', 'know', 'think', 'say', 'said', 'make', 'made', 'take', 'took', 'see', 'saw',
  'come', 'came', 'go', 'went', 'good', 'great', 'nice', 'sure', 'thanks', 'thank', 'pls', 'im',
  'ive', 'dont', 'cant', 'wont', 'thats', 'youre',
  // 布尔/空值/常见代码关键字（避免 true/false/end_if 之类占据关键词）
  'true', 'false', 'null', 'undefined', 'void', 'none', 'nan', 'return', 'const', 'let', 'var',
  'function', 'class', 'import', 'export', 'async', 'await', 'this', 'self', 'new', 'try', 'catch',
  'finally', 'throw', 'typeof', 'instanceof', 'switch', 'case', 'break', 'continue', 'while',
  'else', 'elif', 'endif', 'end_if', 'end_for', 'done', 'todo', 'fixme',
])

const CJK_RUN_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]+/g
const CJK_CHAR_PATTERN = /^[\u3400-\u9fff\uf900-\ufaff]$/
const SENTENCE_SPLIT_PATTERN = /[。！？!?；;\n\r]+/
/**
 * 中文虚词/指代词：只用来剪掉「的X」「X吗」「X什么」这类跨词边界的二元组碎片，
 * 不包含「上/下/中/时/好/去/来/到/和/在/有/会/能」等常出现在实义词里的字。
 */
const PARTICLE_CHARS = new Set('的了吗呢吧啊呀哦嗯哈我你他她它们这那哪谁什么怎'.split(''))
const PURE_NUMBER_PATTERN = /^\d+(?:[.,:/-]\d+)*$/

/** 运行时自带的词切分器（ICU 词典）；部分精简 ICU 构建没有时退回二元组。 */
let wordSegmenter = null
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    wordSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
  }
} catch {
  wordSegmenter = null
}

function clampInt(value, fallback, min, max) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.floor(num)))
}

function clampNumber(value, fallback, min, max) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

function isLatinToken(token) {
  return /[a-z0-9]/.test(token)
}

function tokenWeight(token) {
  if (isLatinToken(token)) return 2
  return token.length <= 1 ? 0.5 : 1
}

function normalizeCue(cue) {
  return String(cue ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 数字/代码碎片判定（对关键词、线索与摘要 token 统一生效，避免噪声占据 keys 或稀释覆盖率）：
 * - 纯数字（含 10、1.4815、2026-01-10、08:30、3/4 这类只有数字与分隔符的片段）；
 * - 只由下划线/符号组成、没有任何字母或汉字的片段；
 * - 含下划线的标识符（end_if、my_var、snake_case 等代码碎片）。
 * 混合字母数字的短词（v2、3d、node22）不算噪声，保留。
 */
function isNoiseToken(token) {
  if (PURE_NUMBER_PATTERN.test(token)) return true
  if (!/[a-z\u3400-\u9fff]/.test(token)) return true
  if (token.includes('_')) return true
  return false
}

function isParticleBigram(token) {
  return token.length === 2 && (PARTICLE_CHARS.has(token[0]) || PARTICLE_CHARS.has(token[1]))
}

/**
 * 一个连续汉字段里「可当关键词」的二元组及其起始位置：
 * 去掉停用二元组、紧邻停用二元组的跨界碎片（如「那个硅基」里的「个硅」）与含虚词的碎片。
 */
function runBigrams(run) {
  const out = []
  const n = run.length - 1
  if (n <= 0) return out
  const stopAt = new Array(n).fill(false)
  for (let k = 0; k < n; k += 1) {
    if (SUMMARY_STOP_TOKENS.has(run.slice(k, k + 2))) stopAt[k] = true
  }
  for (let k = 0; k < n; k += 1) {
    if (stopAt[k]) continue
    if (k > 0 && stopAt[k - 1]) continue
    if (k + 1 < n && stopAt[k + 1]) continue
    const bigram = run.slice(k, k + 2)
    if (isParticleBigram(bigram)) continue
    out.push({ token: bigram, index: k })
  }
  return out
}

function segmentWords(text) {
  if (!wordSegmenter) return null
  const out = []
  try {
    for (const part of wordSegmenter.segment(text)) {
      if (!part.isWordLike) continue
      const raw = String(part.segment)
      out.push({ text: raw.toLowerCase(), index: part.index, single: raw.length === 1 && CJK_CHAR_PATTERN.test(raw) })
    }
  } catch {
    return null
  }
  return out
}

/**
 * 内容 token：拉丁整词（长度 ≥2）+ 中文词（Intl.Segmenter；相邻单字词两两合并，最多 2 字）。
 * 无 Intl.Segmenter 时退回中文二元组；两种模式都过滤停用词与边界碎片。
 */
function contentTokens(text) {
  const lower = String(text ?? '').toLowerCase()
  const out = []
  const segments = segmentWords(lower)
  if (segments) {
    let pending = ''
    let pendingEnd = -1
    const flush = () => {
      if (pending) {
        out.push(pending)
        pending = ''
        pendingEnd = -1
      }
    }
    for (const seg of segments) {
      if (SUMMARY_STOP_TOKENS.has(seg.text)) {
        flush()
        continue
      }
      if (seg.single) {
        if (pending && seg.index === pendingEnd && pending.length < 2) {
          pending += seg.text
          pendingEnd = seg.index + seg.text.length
        } else {
          flush()
          pending = seg.text
          pendingEnd = seg.index + seg.text.length
        }
        continue
      }
      flush()
      if (seg.text.length >= 2 && !isNoiseToken(seg.text)) out.push(seg.text)
    }
    flush()
    return out
  }
  // 降级：拉丁整词 + 中文二元组（去掉停用二元组、紧邻停用词的碎片与含虚词的碎片）。
  const words = lower.match(/[a-z0-9]{2,}/g)
  if (words) {
    for (const word of words) {
      if (!SUMMARY_STOP_TOKENS.has(word) && !isNoiseToken(word)) out.push(word)
    }
  }
  for (const run of lower.match(CJK_RUN_PATTERN) ?? []) {
    if (run.length === 1) {
      if (!SUMMARY_STOP_TOKENS.has(run)) out.push(run)
      continue
    }
    for (const item of runBigrams(run)) out.push(item.token)
  }
  return out
}

function lastAtMs(summary) {
  const ms = Date.parse(summary && summary.last_at)
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
}

function sessionIdOf(entry) {
  const raw = entry && entry.session_id
  if (raw === null || raw === undefined) return null
  const sid = String(raw)
  return sid.length > 0 ? sid : null
}

/** 与 ArchiveIndex 的 entry.id 对齐：优先 `${session_id}#${seq}`，其次条目自带的 id。 */
function sourceIdOf(entry, sid) {
  const seq = entry && entry.seq
  if (seq !== null && seq !== undefined && Number.isFinite(Number(seq))) return `${sid}#${seq}`
  if (entry && typeof entry.id === 'string' && entry.id) return entry.id
  return `${sid}#?`
}

function dedupeKeyOf(entry, sid) {
  const seq = entry && entry.seq
  if (seq !== null && seq !== undefined && Number.isFinite(Number(seq))) return `${sid}#${seq}`
  if (entry && typeof entry.id === 'string' && entry.id) return entry.id
  return null
}

/** 一条归档记录是否是可参与摘要的对话轮次。 */
export function isDialogueEntry(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.kind !== undefined && entry.kind !== null && entry.kind !== 'turn') return false
  if (entry.system_context === true) return false
  if (entry.speaker !== 'user' && entry.speaker !== 'assistant') return false
  const text = typeof entry.text === 'string' ? entry.text.trim() : ''
  if (!text) return false
  if (looksLikeInjectedContext(text)) return false
  return true
}

function compareEntries(a, b) {
  const atA = Date.parse(a.at)
  const atB = Date.parse(b.at)
  const timeA = Number.isFinite(atA) ? atA : 0
  const timeB = Number.isFinite(atB) ? atB : 0
  if (timeA !== timeB) return timeA - timeB
  const seqA = Number.isFinite(Number(a.seq)) ? Number(a.seq) : Number.POSITIVE_INFINITY
  const seqB = Number.isFinite(Number(b.seq)) ? Number(b.seq) : Number.POSITIVE_INFINITY
  if (seqA !== seqB) return seqA - seqB
  const idA = sourceIdOf(a, sessionIdOf(a) ?? '')
  const idB = sourceIdOf(b, sessionIdOf(b) ?? '')
  return idA < idB ? -1 : idA > idB ? 1 : 0
}

/** 按 session_id 分组、组内按时间/seq 升序；过滤非对话条目与注入上下文，同 session#seq 去重。 */
export function groupBySession(entries) {
  const groups = new Map()
  if (!Array.isArray(entries)) return groups
  const seen = new Set()
  for (const entry of entries) {
    if (!isDialogueEntry(entry)) continue
    const sid = sessionIdOf(entry)
    if (!sid) continue
    const dedupe = dedupeKeyOf(entry, sid)
    if (dedupe) {
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
    }
    let list = groups.get(sid)
    if (!list) {
      list = []
      groups.set(sid, list)
    }
    list.push(entry)
  }
  for (const list of groups.values()) list.sort(compareEntries)
  return groups
}

function resolveSummaryOptions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const summaryMaxChars = clampInt(source.summaryMaxChars, SUMMARY_DEFAULTS.summaryMaxChars, 16, 2000)
  const maxKeys = clampInt(source.maxKeys, SUMMARY_DEFAULTS.maxKeys, 1, 32)
  const minKeys = Math.min(maxKeys, clampInt(source.minKeys, SUMMARY_DEFAULTS.minKeys, 1, 32))
  return {
    summaryMaxChars,
    maxSummaryClauses: clampInt(source.maxSummaryClauses, SUMMARY_DEFAULTS.maxSummaryClauses, 1, 20),
    clauseMaxChars: clampInt(source.clauseMaxChars, Math.min(SUMMARY_DEFAULTS.clauseMaxChars, summaryMaxChars), 8, 400),
    includeAssistant: source.includeAssistant !== false,
    minKeys,
    maxKeys,
    maxKeyChars: clampInt(source.maxKeyChars, SUMMARY_DEFAULTS.maxKeyChars, 2, 64),
    userWeight: clampNumber(source.userWeight, SUMMARY_DEFAULTS.userWeight, 0, 100),
    assistantWeight: clampNumber(source.assistantWeight, SUMMARY_DEFAULTS.assistantWeight, 0, 100),
    latinBoost: clampNumber(source.latinBoost, SUMMARY_DEFAULTS.latinBoost, 0, 100),
    maxSessions: clampInt(source.maxSessions, SUMMARY_DEFAULTS.maxSessions, 0, 100000),
    maxEntriesPerWindow: clampInt(source.maxEntriesPerWindow, SUMMARY_DEFAULTS.maxEntriesPerWindow, 0, 1000),
  }
}

function normalizeKeys(raw) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== 'string') continue
    const key = item.trim()
    if (!key) continue
    const lower = key.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(key)
  }
  return out
}

function sortedUsable(entries, sid) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isDialogueEntry(entry)) continue
    const esid = sessionIdOf(entry)
    if (esid === null) continue
    if (esid !== sid) continue
    const dedupe = dedupeKeyOf(entry, sid)
    if (dedupe) {
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
    }
    out.push(entry)
  }
  return out.sort(compareEntries)
}

/**
 * 关键词抽取：拉丁整词 + 排名靠前且相邻的中文二元组合并出的短语（如 硅基流动、明日方舟）。
 * 用户发言权重 1、助手 0.5（可调）；拉丁词乘 latinBoost；单个 token 词频封顶 3，避免长消息刷榜。
 * 只有排名前 maxKeys 的中文二元组参与合并，其余作为独立候选补位；同分按首次出现顺序，结果完全确定。
 */
function extractKeys(usable, options) {
  const tokenScores = new Map()
  const firstSeen = new Map()
  let cursor = 0
  for (const entry of usable) {
    const weight = entry.speaker === 'user' ? options.userWeight : options.assistantWeight
    const counts = new Map()
    for (const token of contentTokens(entry.text)) {
      counts.set(token, (counts.get(token) ?? 0) + 1)
    }
    for (const [token, count] of counts) {
      const boost = isLatinToken(token) ? options.latinBoost : 1
      const gain = weight * boost * Math.min(count, 3)
      tokenScores.set(token, (tokenScores.get(token) ?? 0) + gain)
      if (!firstSeen.has(token)) {
        firstSeen.set(token, cursor)
        cursor += 1
      }
    }
  }
  if (tokenScores.size === 0) return []

  const ranked = [...tokenScores.entries()]
    .filter(
      ([token]) =>
        token.length >= 2 &&
        token.length <= options.maxKeyChars &&
        !SUMMARY_STOP_TOKENS.has(token) &&
        (/[a-z0-9]/.test(token) || CJK_CHAR_PATTERN.test(token[0])),
    )
    .map(([token, score]) => ({ token, score, first: firstSeen.get(token) ?? 0 }))
    .sort((a, b) => b.score - a.score || a.first - b.first || (a.token < b.token ? -1 : a.token > b.token ? 1 : 0))

  const keys = []
  const seenKeys = new Set()
  for (const row of ranked) {
    const lower = row.token.toLowerCase()
    if (seenKeys.has(lower)) continue
    seenKeys.add(lower)
    keys.push(lower)
    if (keys.length >= options.maxKeys) break
  }
  return keys
}

function shortClause(text, maxChars) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const pieces = clean
    .split(SENTENCE_SPLIT_PATTERN)
    .map((piece) => piece.trim())
    .filter(Boolean)
  let first = pieces[0] ?? ''
  if (!first) return ''
  if (first.length > maxChars) {
    const comma = first.search(/[，,、]/)
    if (comma >= Math.min(8, Math.floor(maxChars / 2))) first = first.slice(0, comma)
    if (first.length > maxChars) first = `${first.slice(0, Math.max(1, maxChars - 1))}…`
  }
  return first
}

/** 抽取式摘要文本：用户首句优先，剩余空间再补助手首句；总长严格 ≤ summaryMaxChars。 */
function extractSummaryText(usable, options) {
  const clauses = []
  const seen = new Set()
  const add = (text, prefix) => {
    const clause = shortClause(text, options.clauseMaxChars)
    if (!clause) return false
    const line = prefix ? `${prefix}${clause}` : clause
    const lower = line.toLowerCase()
    if (seen.has(lower)) return false
    seen.add(lower)
    clauses.push(line)
    return true
  }
  let userClauses = 0
  for (const entry of usable) {
    if (entry.speaker !== 'user') continue
    if (userClauses >= options.maxSummaryClauses) break
    if (add(entry.text, '')) userClauses += 1
  }
  if (options.includeAssistant) {
    let assistantClauses = 0
    for (const entry of usable) {
      if (entry.speaker !== 'assistant') continue
      if (assistantClauses >= 2) break
      if (add(entry.text, '助手：')) assistantClauses += 1
    }
  }
  if (clauses.length === 0) return ''

  const sep = '；'
  const maxChars = options.summaryMaxChars
  let summary = ''
  for (const clause of clauses) {
    const next = summary ? `${summary}${sep}${clause}` : clause
    if (next.length <= maxChars) {
      summary = next
      continue
    }
    const room = maxChars - (summary.length + (summary ? sep.length : 0))
    if (room >= 12) {
      const cut = clause
        .slice(0, room - 1)
        .replace(/[\s，,、]+$/u, '')
      if (cut) summary = summary ? `${summary}${sep}${cut}…` : `${cut}…`
    }
    break
  }
  if (summary.length > maxChars) summary = `${summary.slice(0, maxChars - 1)}…`
  return summary
}

/**
 * 为一个会话生成确定性摘要与关键词。
 * 没有可用条目时返回空摘要（summary=''、keys=[]、count=0、时间为 null）。
 */
export function buildSessionSummary(sessionId, entries, opts = {}) {
  const options = resolveSummaryOptions(opts)
  const sid = sessionId === null || sessionId === undefined ? '' : String(sessionId)
  const usable = sortedUsable(entries, sid)

  let firstAt = null
  let lastAt = null
  let firstMs = Number.POSITIVE_INFINITY
  let lastMs = Number.NEGATIVE_INFINITY
  for (const entry of usable) {
    const ms = Date.parse(entry.at)
    if (!Number.isFinite(ms)) continue
    if (ms < firstMs) {
      firstMs = ms
      firstAt = entry.at
    }
    if (ms > lastMs) {
      lastMs = ms
      lastAt = entry.at
    }
  }

  return {
    session_id: sid,
    summary: extractSummaryText(usable, options),
    keys: extractKeys(usable, options),
    first_at: firstAt,
    last_at: lastAt,
    turn_count: usable.length,
    source_ids: usable.map((entry) => sourceIdOf(entry, sid || sessionIdOf(entry) || '')),
  }
}

function windowIndexOf(summary) {
  const value = Number(summary && summary.window_index)
  return Number.isFinite(value) ? value : 0
}

function limitSummarySessions(list, maxSessions) {
  if (!(maxSessions > 0)) return list
  const allowed = new Set()
  for (const item of list) {
    const sid = String(item.session_id)
    if (allowed.has(sid)) continue
    if (allowed.size >= maxSessions) continue
    allowed.add(sid)
  }
  return list.filter((item) => allowed.has(String(item.session_id)))
}

/**
 * 按会话内连续条目切窗并逐窗建摘要（超长综合会话的局部召回）。
 * 每条摘要保留原始 session_id，并额外带：
 * - window_index：会话内从 0 开始的时间顺序编号；
 * - window_count：该会话窗口总数；
 * - entry_ids：本窗口原始条目 id（与 source_ids 相同，形如 `${session_id}#${seq}`，与 ArchiveIndex.byId 对齐）。
 * opts.maxEntriesPerWindow：>0 时每窗至多这么多条可用对话条目；<=0（默认 0）时每个会话只出一个窗口
 * （window_index=0、window_count=1，仍带窗口字段）。若要不带窗口字段的旧形状，请用
 * buildSessionSummaries(entries)（maxEntriesPerWindow 默认 0 = 不切窗）。
 * 长综合会话建议 30-60 条/窗；窗口在 groupBySession 过滤、去重、排序后的可用对话条目上切分。
 * 排序：last_at 降序、session_id 升序、window_index 升序；opts.maxSessions 限制会话数（同一会话的窗口都保留）。
 */
export function buildWindowSummaries(entries, opts = {}) {
  const options = resolveSummaryOptions(opts)
  const size = options.maxEntriesPerWindow
  const groups = groupBySession(entries)
  const out = []
  for (const [sid, list] of groups) {
    const chunks = []
    if (size > 0) {
      for (let start = 0; start < list.length; start += size) chunks.push(list.slice(start, start + size))
    } else {
      chunks.push(list)
    }
    for (let index = 0; index < chunks.length; index += 1) {
      const summary = buildSessionSummary(sid, chunks[index], options)
      // 只有标点/停用词、既抽不出正文也抽不出关键词的窗口不输出。
      if (!summary.summary && summary.keys.length === 0) continue
      out.push({
        ...summary,
        window_index: index,
        window_count: chunks.length,
        entry_ids: [...summary.source_ids],
      })
    }
  }
  out.sort((a, b) => {
    const diff = lastAtMs(b) - lastAtMs(a)
    if (diff !== 0) return diff
    const sa = String(a.session_id)
    const sb = String(b.session_id)
    if (sa !== sb) return sa < sb ? -1 : 1
    return windowIndexOf(a) - windowIndexOf(b)
  })
  return limitSummarySessions(out, options.maxSessions)
}

/**
 * 批量建会话摘要，按 last_at 降序、session_id 升序；同会话同时间按 window_index 升序。
 * opts.maxEntriesPerWindow > 0 时等价于 buildWindowSummaries(entries, opts)（按窗口返回多条）；
 * 默认 0 时每个会话一条、不带窗口字段（与原行为一致）。
 */
export function buildSessionSummaries(entries, opts = {}) {
  const options = resolveSummaryOptions(opts)
  if (options.maxEntriesPerWindow > 0) return buildWindowSummaries(entries, options)
  const groups = groupBySession(entries)
  const out = []
  for (const [sid, list] of groups) {
    const summary = buildSessionSummary(sid, list, options)
    // 只有标点/停用词、既抽不出正文也抽不出关键词的会话不生成摘要。
    if (!summary.summary && summary.keys.length === 0) continue
    out.push(summary)
  }
  out.sort((a, b) => {
    const diff = lastAtMs(b) - lastAtMs(a)
    if (diff !== 0) return diff
    return a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0
  })
  return limitSummarySessions(out, options.maxSessions)
}

function analyzeCue(cue) {
  const text = normalizeCue(cue)
  const tokens = [...new Set(contentTokens(text))]
  const weights = new Map()
  let totalWeight = 0
  for (const token of tokens) {
    const weight = tokenWeight(token)
    weights.set(token, weight)
    totalWeight += weight
  }
  return {
    text,
    tokens,
    tokenSet: new Set(tokens),
    latinTokens: new Set(tokens.filter(isLatinToken)),
    weights,
    totalWeight,
  }
}

function isPureLatin(text) {
  return /^[a-z0-9]+$/.test(text)
}

/**
 * 线索与单条会话摘要的确定性匹配分。
 * 中文按二元组/短语、拉丁按整词；弱命中（只有 token 部分重叠）不会 strong。
 */
export function scoreSessionSummary(summary, cue, opts = {}) {
  const info = analyzeCue(cue)
  const empty = {
    score: 0,
    matchedKeys: [],
    keyCoverage: 0,
    summaryCoverage: 0,
    phraseHit: false,
    strong: false,
    cueTokens: info.tokens,
  }
  if (!info.text || info.tokens.length === 0) return empty

  const source = summary && typeof summary === 'object' ? summary : {}
  const keys = normalizeKeys(source.keys)
  const summaryText = typeof summary === 'string' ? summary : typeof source.summary === 'string' ? source.summary : ''
  const summaryNorm = summaryText.toLowerCase()
  const summaryTokens = new Set(contentTokens(summaryNorm))

  const keyTokens = new Set()
  for (const key of keys) {
    for (const token of contentTokens(key.toLowerCase())) keyTokens.add(token)
  }

  let keyHitWeight = 0
  let summaryHitWeight = 0
  for (const token of info.tokens) {
    const weight = info.weights.get(token) ?? 0
    if (keyTokens.has(token)) keyHitWeight += weight
    if (summaryTokens.has(token) || (token.length === 1 && summaryNorm.includes(token))) summaryHitWeight += weight
  }

  const matchedKeys = []
  let phraseHit = false
  for (const key of keys) {
    const norm = key.toLowerCase()
    const keyTokenSet = contentTokens(norm)
    if (keyTokenSet.length === 0) continue
    const byToken = keyTokenSet.some((token) => info.tokenSet.has(token))
    // 短语命中：中文/混合 key 原文出现在线索文本中；纯拉丁 key 要求整词出现（避免 "api" 命中 "rapid"）。
    const byPhrase = isPureLatin(norm) ? info.latinTokens.has(norm) : norm.length >= 2 && info.text.includes(norm)
    if (!byToken && !byPhrase) continue
    matchedKeys.push(key)
    if (byPhrase) phraseHit = true
  }

  const keyCoverage = info.totalWeight > 0 ? Math.min(1, keyHitWeight / info.totalWeight) : 0
  const summaryCoverage = info.totalWeight > 0 ? Math.min(1, summaryHitWeight / info.totalWeight) : 0
  let score = 0.7 * keyCoverage + 0.3 * summaryCoverage
  if (phraseHit) score = Math.max(score, 0.6)
  score = Number(Math.min(1, Math.max(0, score)).toFixed(4))
  const minKeyCoverage = clampNumber(opts && opts.minKeyCoverage, ROUTE_DEFAULTS.minKeyCoverage, 0, 1)
  const strong = matchedKeys.length > 0 && (phraseHit || keyCoverage >= minKeyCoverage)

  return {
    score,
    matchedKeys,
    keyCoverage: Number(keyCoverage.toFixed(4)),
    summaryCoverage: Number(summaryCoverage.toFixed(4)),
    phraseHit,
    strong,
    cueTokens: info.tokens,
  }
}

function resolveRouteOptions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    limit: clampInt(source.limit, ROUTE_DEFAULTS.limit, 0, 50),
    minScore: clampNumber(source.minScore, ROUTE_DEFAULTS.minScore, 0, 1),
    minKeyCoverage: clampNumber(source.minKeyCoverage, ROUTE_DEFAULTS.minKeyCoverage, 0, 1),
    maxCandidates: clampInt(source.maxCandidates, ROUTE_DEFAULTS.maxCandidates, 0, 100),
  }
}

function isSummaryLike(summary) {
  if (!summary || typeof summary !== 'object') return false
  const sid = summary.session_id
  return (typeof sid === 'string' && sid.length > 0) || (typeof sid === 'number' && Number.isFinite(sid))
}

function candidateRow(row, full) {
  const summary = row.summary
  const out = {
    session_id: String(summary.session_id),
    summary: typeof summary.summary === 'string' ? summary.summary : '',
    keys: normalizeKeys(summary.keys),
    score: row.scored.score,
    matchedKeys: [...row.scored.matchedKeys],
    keyCoverage: row.scored.keyCoverage,
    summaryCoverage: row.scored.summaryCoverage,
    phraseHit: row.scored.phraseHit,
    strong: row.scored.strong,
    first_at: typeof summary.first_at === 'string' ? summary.first_at : null,
    last_at: typeof summary.last_at === 'string' ? summary.last_at : null,
    turn_count: Number.isFinite(Number(summary.turn_count)) ? Number(summary.turn_count) : 0,
  }
  if (full) out.source_ids = Array.isArray(summary.source_ids) ? [...summary.source_ids] : []
  // 窗口摘要（buildWindowSummaries）才带窗口字段；旧形状的摘要不额外增加字段。
  if (summary.window_index !== undefined && Number.isFinite(Number(summary.window_index))) {
    out.window_index = Number(summary.window_index)
    if (Number.isFinite(Number(summary.window_count))) out.window_count = Number(summary.window_count)
    if (full && Array.isArray(summary.entry_ids)) out.entry_ids = [...summary.entry_ids]
  }
  return out
}

/**
 * 线索 → 会话路由。强匹配（过门控）进 matched（受 limit 限制）；弱匹配只进 candidates。
 */
export function routeSessions(summaries, cue, opts = {}) {
  const options = resolveRouteOptions(opts)
  const info = analyzeCue(cue)
  const result = {
    accepted: false,
    acceptedBy: null,
    matched: [],
    candidates: [],
    bestScore: 0,
    scored: 0,
    total: Array.isArray(summaries) ? summaries.length : 0,
    limit: options.limit,
    cueTokens: info.tokens,
    reason: null,
  }
  if (!info.text) {
    result.reason = 'empty_cue'
    return result
  }
  if (info.tokens.length === 0) {
    result.reason = 'no_cue_tokens'
    return result
  }
  const list = Array.isArray(summaries) ? summaries.filter(isSummaryLike) : []
  result.scored = list.length
  if (list.length === 0) {
    result.reason = 'no_summaries'
    return result
  }

  const rows = []
  for (const summary of list) {
    const scored = scoreSessionSummary(summary, cue, { minKeyCoverage: options.minKeyCoverage })
    if (scored.score <= 0 && scored.matchedKeys.length === 0) continue
    const pass = scored.strong && scored.matchedKeys.length > 0 && scored.score >= options.minScore
    rows.push({ summary, scored, pass })
  }
  if (rows.length === 0) {
    result.reason = 'no_match'
    return result
  }
  rows.sort((a, b) => {
    if (b.scored.score !== a.scored.score) return b.scored.score - a.scored.score
    const diff = lastAtMs(b.summary) - lastAtMs(a.summary)
    if (diff !== 0) return diff
    const sa = String(a.summary.session_id)
    const sb = String(b.summary.session_id)
    if (sa !== sb) return sa < sb ? -1 : sa > sb ? 1 : 0
    return windowIndexOf(a.summary) - windowIndexOf(b.summary)
  })

  result.bestScore = rows[0].scored.score
  const passing = rows.filter((row) => row.pass)
  // 同一会话的多个窗口只保留分数最高的那个（排序后第一条）；limit 按会话计数。
  const dedupeBySession = (list) => {
    const seen = new Set()
    const out = []
    for (const row of list) {
      const sid = String(row.summary.session_id)
      if (seen.has(sid)) continue
      seen.add(sid)
      out.push(row)
    }
    return out
  }
  const passingSessions = dedupeBySession(passing)
  result.accepted = passingSessions.length > 0
  result.acceptedBy = result.accepted ? 'session_summary' : null
  result.candidates = dedupeBySession(rows)
    .slice(0, options.maxCandidates)
    .map((row) => candidateRow(row, false))
  result.matched = passingSessions.slice(0, options.limit).map((row) => candidateRow(row, true))
  if (!result.accepted) result.reason = 'weak_only'
  return result
}

function cueEntryScore(text, info) {
  if (!text || info.tokens.length === 0) return { score: 0, matched: [] }
  const lower = String(text).toLowerCase()
  const tokens = new Set(contentTokens(lower))
  let hitWeight = 0
  const matched = []
  for (const token of info.tokens) {
    const hit = tokens.has(token) || (token.length === 1 && lower.includes(token))
    if (!hit) continue
    hitWeight += info.weights.get(token) ?? 0
    matched.push(token)
  }
  const score = info.totalWeight > 0 ? Number(Math.min(1, hitWeight / info.totalWeight).toFixed(4)) : 0
  return { score, matched }
}

function resolveRecallOptions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    maxItemsPerSession: clampInt(source.maxItemsPerSession, RECALL_DEFAULTS.maxItemsPerSession, 0, 50),
    maxItems: clampInt(source.maxItems, RECALL_DEFAULTS.maxItems, 0, 200),
    maxItemChars: clampInt(source.maxItemChars, RECALL_DEFAULTS.maxItemChars, 0, 100000),
  }
}

/**
 * 端到端：归档条目 + 线索 → 命中会话的原文条目。
 * 摘要只用于选会话；返回的 items 永远来自归档原文，并带上 session_id / 分数 / 截断标记。
 */
export function recallViaSessions(entries, cue, opts = {}) {
  const source = opts && typeof opts === 'object' ? opts : {}
  const routeOptions = resolveRouteOptions(source)
  const recallOptions = resolveRecallOptions(source)
  const info = analyzeCue(cue)
  const summaries = Array.isArray(source.summaries) ? source.summaries : buildSessionSummaries(entries, source)
  const routed = routeSessions(summaries, cue, routeOptions)
  const groups = groupBySession(entries)
  const items = []
  let truncated = false

  outer: for (const row of routed.matched) {
    let list = groups.get(row.session_id) ?? []
    // 窗口摘要（带 window_index）只从本窗口的原始条目取原文；旧形状摘要仍按整个会话取。
    // entry_ids / source_ids 都是原始 `${session_id}#${seq}`，与 ArchiveIndex.byId 对得上。
    const windowIds =
      row.window_index !== undefined
        ? Array.isArray(row.entry_ids) && row.entry_ids.length > 0
          ? row.entry_ids
          : Array.isArray(row.source_ids) && row.source_ids.length > 0
            ? row.source_ids
            : null
        : null
    if (windowIds) {
      const allowed = new Set(windowIds)
      list = list.filter((entry) => allowed.has(sourceIdOf(entry, row.session_id)))
    }
    const scored = list.map((entry) => {
      const relevance = cueEntryScore(entry.text, info)
      return { entry, relevance }
    })
    scored.sort((a, b) => b.relevance.score - a.relevance.score || compareEntries(a.entry, b.entry))
    const relevant = scored.filter((row2) => row2.relevance.score > 0)
    const pool = relevant.length > 0 ? relevant : scored
    const chosen = recallOptions.maxItemsPerSession > 0 ? pool.slice(0, recallOptions.maxItemsPerSession) : []
    if (pool.length > chosen.length) truncated = true
    if (recallOptions.maxItemsPerSession === 0) {
      truncated = pool.length > 0
      continue
    }
    for (const picked of chosen) {
      if (items.length >= recallOptions.maxItems) {
        truncated = true
        break outer
      }
      const entry = picked.entry
      const fullText = typeof entry.text === 'string' ? entry.text : ''
      const clipped = recallOptions.maxItemChars > 0 && fullText.length > recallOptions.maxItemChars
      items.push({
        id: sourceIdOf(entry, row.session_id),
        session_id: row.session_id,
        seq: entry.seq ?? null,
        at: entry.at ?? null,
        speaker: entry.speaker,
        score: picked.relevance.score,
        session_score: row.score,
        text: clipped ? `${fullText.slice(0, Math.max(1, recallOptions.maxItemChars - 1))}…` : fullText,
        text_truncated: clipped,
      })
    }
  }

  const accepted = routed.accepted && items.length > 0
  let reason = routed.reason
  if (accepted) reason = null
  else if (routed.accepted) {
    reason = recallOptions.maxItems === 0 || recallOptions.maxItemsPerSession === 0 ? 'items_limited' : 'no_source_entries'
  }
  return {
    accepted,
    cue: String(cue ?? '').trim(),
    matched: routed.matched,
    candidates: routed.candidates,
    items,
    truncated,
    reason,
  }
}

// ---------------------------------------------------------------------------
// 持久化辅助：JSON 文档 + 原子写（临时文件 + rename，带串行队列与短暂占用重试）。
// 只在下面两个函数里碰文件系统；核心摘要/路由函数保持纯计算。
// ---------------------------------------------------------------------------

let tmpSequence = 0
const writeQueues = new Map()

function runExclusive(file, task) {
  const previous = writeQueues.get(file) ?? Promise.resolve()
  const run = previous.then(task, task)
  writeQueues.set(
    file,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

/** 只做临时文件 + rename（调用方负责串行）；Windows 上目标文件短暂被占用时重试。 */
async function writeFileAtomic(file, text) {
  tmpSequence = (tmpSequence + 1) % 1000000000
  const tmp = `${file}.${process.pid}.${tmpSequence}.tmp`
  await fs.writeFile(tmp, text, 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.rename(tmp, file)
      return
    } catch (error) {
      lastError = error
      const code = error && error.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOENT') break
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
  await fs.rm(tmp, { force: true }).catch(() => {})
  throw lastError
}

function assertPath(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new TypeError('session summaries: filePath 必须是非空字符串')
  }
}

/** 保存会话摘要数组（JSON 文档 { version: 1, updated_at, summaries }）。返回写入条数。 */
export async function saveSessionSummaries(filePath, summaries) {
  assertPath(filePath)
  if (!Array.isArray(summaries)) {
    throw new TypeError('saveSessionSummaries: summaries 必须是数组')
  }
  const doc = { version: 1, updated_at: new Date().toISOString(), summaries }
  const text = JSON.stringify(doc, null, 2)
  const target = path.resolve(filePath)
  // 建目录与写文件一起排队：同一路径的并发保存按调用顺序落盘，最后一次调用胜出。
  return runExclusive(target, async () => {
    await fs.mkdir(path.dirname(target), { recursive: true })
    await writeFileAtomic(target, text)
    return summaries.length
  })
}

/**
 * 读取会话摘要数组。文件不存在或 JSON 损坏时返回 []（摘要可重建，不阻塞启动）；
 * 其他 IO 错误照常抛出。兼容直接存数组的旧文件；只保留有非空字符串 session_id 的条目。
 */
export async function loadSessionSummaries(filePath) {
  assertPath(filePath)
  let text = ''
  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  let doc = null
  try {
    doc = JSON.parse(text)
  } catch {
    return []
  }
  const list = Array.isArray(doc) ? doc : doc && Array.isArray(doc.summaries) ? doc.summaries : []
  return list.filter((item) => item && typeof item === 'object' && typeof item.session_id === 'string' && item.session_id.length > 0)
}
