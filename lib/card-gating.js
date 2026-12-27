/**
 * 记忆卡召回门控（纯计算，不碰 IO、不读时钟、不修改入参）。
 *
 * 背景：`recallByCue` 旧行为对普通（非 strong）记忆卡没有接受门槛。记忆卡摘要几乎都以
 * 「用户」开头，线索里也常出现「用户 / 现在 / 什么」这类泛词；只共享泛词时 Jaccard 仍 > 0，
 * 于是弱卡以 matchScore≈0.03 混进 items。纯分数阈值（例如 0.12）又会误杀合法的低重叠改写
 * （「我现在住在哪个城市？」↔「用户已从杭州搬到成都…现在住在成都」约 0.10；
 * 「我现在早上喝什么？」↔「…每天早上喝热豆浆」约 0.07）。
 *
 * 因此采用分层接受规则，而不是单一分数阈值：
 *   1. strong（两个以上维度命中 / ≥6 字原文引用 / ≥2 个实体命中）→ 接受；
 *      其中 quote 与多实体命中本身就是强证据，不受分数与泛词过滤限制。
 *   2. 维度命中（facets / keywords 至少一个维度命中）→ 只要同时有「实词重合」就接受；
 *      仅靠「用户 / 什么」等泛词命中的关键词不算证据（如 keywords:['用户']）。
 *   3. 纯词面（只在摘要正文里字面重合）→ 必须同时满足：
 *        a) 至少有一个「实词 token」重合（排除停用词、记忆卡领域泛词、虚词跨界碎片）；
 *        b) matchScore ≥ minCardMatchScore（默认 0.065，可由 config.selection 覆盖）。
 *   4. 其余 → 拒绝。
 *
 * 实词判定 `meaningfulTokens`：沿用 engine.tokenize 的「拉丁整词 + 中文二元组」思路，
 * 额外过滤：中文停用二元组、含虚词/指代的跨界碎片、紧邻停用二元组的碎片、记忆卡领域泛词。
 * 「用户」不属于通用停用词表（摘要正文常用），但在记忆卡里它只是主语占位，故列入领域泛词。
 *
 * 为什么默认阈值是 0.065：合成校准集中泛词噪声最高约 0.0615（live 泛词噪声约 0.0258），
 * 合法低重叠最低是 cu-pref 约 0.0696；0.065 落在两者之间，给合法用例留出余量。
 * 由于纯阈值的间隔很窄（噪声与合法用例仅差约 0.008），阈值只是第二道闸；第一道是实词重合，
 * 它才是把「只共享用户」挡在外面的主规则（合成里 0.0727 的纯「用户」噪声也能被它拒绝）。
 *
 * 配置（config.selection）：
 *   minCardMatchScore  纯词面层的 matchScore 下限，默认 0.065；非数字/NaN 回退默认，夹取到 [0, 1]；
 *                      设为 0 表示「有实词重合的纯词面匹配一律接受」。
 *
 * API：
 *   CARD_GATING_DEFAULTS          { minCardMatchScore: 0.065 }（冻结）
 *   CARD_GENERIC_TOKENS           记忆卡领域泛词 Set（与 session-summaries 的停用词表同风格，请勿修改）
 *   meaningfulTokens(text)        -> Set<string>：可作召回证据的实词 token
 *   countSharedTokens(a, b)       -> number：两个 token 集合的交集大小
 *   evaluateCardGate(signal, selection) -> { accepted, tier, reason, contentOverlap, threshold }
 *       signal: { strong, quote, entityCount, matchedCount, matchScore, contentOverlap }
 *       tier:   'strong' | 'dimension' | 'lexical' | 'rejected'
 */

/** 记忆卡召回门控的可配置默认值（config.selection 同名键可覆盖）。 */
export const CARD_GATING_DEFAULTS = Object.freeze({
  minCardMatchScore: 0.065,
})

const CJK_RUN_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]+/g
const LATIN_RUN_PATTERN = /[a-z0-9]{2,}/g

/**
 * 中文虚词 / 指代词：只用来剪掉「户之」「前说」「喝什」这类跨词边界或含虚词的二元组碎片，
 * 不包含「住 / 早 / 装 / 依 / 赖 / 城 / 市」等实义词用字（沿用 session-summaries 的保守口径）。
 */
const PARTICLE_CHARS = new Set('的了吗呢吧啊呀哦嗯哈我你他她它们这那哪谁什么怎'.split(''))

/**
 * 只在「单字成段」（如单字 keyword）时使用的泛词表：单字虚词/代词/数词与单字口语词。
 * 不并入 PARTICLE_CHARS，避免把「好累」「早上」这类含常见字的实义词二元组误剪掉。
 */
const SINGLE_CHAR_GENERIC = new Set(
  '的了吗呢吧啊呀哦嗯哈我你他她它们这那哪谁什么怎是在有和就不也都还很要会能把被给让对向从与及或但而又再才只个好去来到上下里中时后前些点一二三四五六七八九十'.split(''),
)

/**
 * 记忆卡领域泛词：只共享这些 token 不构成召回证据。
 * 以通用中文停用词/对话框架词为主，另加「用户」「user」这类摘要主语占位词；
 * 刻意不收「喜欢」「工作」「早上」等可能承载线索的实义词，避免误杀合法低重叠匹配。
 */
export const CARD_GENERIC_TOKENS = new Set([
  // 记忆卡领域泛词（摘要主语 / 记录动作）
  '用户', '使用者', 'user', 'users',
  // 中文高频二元组 / 对话框架词
  '什么', '怎么', '怎样', '如何', '为什么', '这个', '那个', '哪个', '这些', '那些', '一下', '一个',
  '一些', '一点', '我们', '你们', '他们', '她们', '它们', '自己', '可以', '可能', '应该', '需要',
  '已经', '正在', '还是', '或者', '但是', '因为', '所以', '如果', '然后', '就是', '不是', '没有',
  '知道', '记得', '上次', '之前', '之后', '之间', '以后', '时候', '现在', '今天', '明天', '昨天',
  '事情', '东西', '问题', '情况', '感觉', '觉得', '帮忙', '帮我', '请问', '告诉', '出来', '起来',
  '这样', '那样', '这里', '那里', '一直', '有点', '真的', '其实', '比较', '非常', '我想', '想去',
  '想要', '看看', '说说', '问问', '顺便', '麻烦', '来着', '说过', '说了', '讲过',
  // 英文停用词（长度 1 的拉丁片段在分词阶段已被丢弃）
  'the', 'and', 'for', 'with', 'that', 'this', 'these', 'those', 'have', 'has', 'had', 'was',
  'were', 'are', 'you', 'your', 'how', 'what', 'when', 'where', 'which', 'about', 'from', 'into',
  'can', 'will', 'would', 'should', 'could', 'please', 'just', 'really', 'very', 'not', 'but',
  'then', 'than', 'there', 'here', 'they', 'them', 'his', 'her', 'its', 'our', 'out', 'all', 'any',
  'some', 'one', 'two', 'did', 'does', 'doing', 'done', 'get', 'got', 'let', 'ok', 'okay', 'yes',
  'yeah', 'hi', 'hello', 'hey', 'to', 'is', 'it', 'of', 'on', 'in', 'at', 'by', 'or', 'as', 'be',
  'me', 'my', 'we', 'us', 'no', 'so', 'up', 'do', 'if', 'an', 'am', 'pm', 'oh', 'ah', 'well',
  'also', 'too', 'more', 'most', 'much', 'many', 'been', 'being', 'shall', 'may', 'might', 'must',
  'need', 'want', 'like', 'know', 'think', 'say', 'said', 'make', 'made', 'take', 'took', 'see',
  'saw', 'come', 'came', 'go', 'went', 'good', 'great', 'nice', 'sure', 'thanks', 'thank', 'pls',
  'im', 'ive', 'dont', 'cant', 'wont',
])

/**
 * 实词 token：拉丁整词（长度 ≥2）+ 中文二元组（单字成段时保留单字）。
 * 过滤记忆卡领域泛词、中文停用二元组、含虚词的碎片、紧邻停用二元组的跨界碎片。
 * 保持确定性：不依赖 Intl.Segmenter，结果与运行环境无关（与 engine.tokenList 同源）。
 * 不修改入参；空值/非字符串返回空集合。
 */
export function meaningfulTokens(text) {
  const out = new Set()
  if (text === null || text === undefined) return out
  const lower = String(text).toLowerCase()
  const words = lower.match(LATIN_RUN_PATTERN)
  if (words) {
    for (const word of words) {
      if (!CARD_GENERIC_TOKENS.has(word)) out.add(word)
    }
  }
  const runs = lower.match(CJK_RUN_PATTERN)
  if (runs) {
    for (const run of runs) {
      const n = run.length
      if (n === 1) {
        if (!CARD_GENERIC_TOKENS.has(run) && !SINGLE_CHAR_GENERIC.has(run) && !PARTICLE_CHARS.has(run)) out.add(run)
        continue
      }
      // 先标出通用停用/领域泛词二元组的位置，再丢掉紧邻它们的跨界碎片。
      const stopAt = new Array(n - 1).fill(false)
      for (let k = 0; k + 1 < n; k += 1) {
        if (CARD_GENERIC_TOKENS.has(run.slice(k, k + 2))) stopAt[k] = true
      }
      for (let k = 0; k + 1 < n; k += 1) {
        if (stopAt[k]) continue
        if (k > 0 && stopAt[k - 1]) continue
        if (k + 1 < n - 1 && stopAt[k + 1]) continue
        const bigram = run.slice(k, k + 2)
        if (PARTICLE_CHARS.has(bigram[0]) || PARTICLE_CHARS.has(bigram[1])) continue
        out.add(bigram)
      }
    }
  }
  return out
}

/** 两个 token 集合的交集大小；非 Set 视为空集合。 */
export function countSharedTokens(left, right) {
  if (!(left instanceof Set) || !(right instanceof Set) || left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) if (right.has(token)) shared += 1
  return shared
}

function normalizeThreshold(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return CARD_GATING_DEFAULTS.minCardMatchScore
  return Math.min(1, Math.max(0, num))
}

/**
 * 分层门控判定（纯函数）。
 * 入参 signal 的 strong/quote/entityCount 等为 engine.recallByCue 已算好的信号；
 * selection 为 config.selection（只读 minCardMatchScore）。缺省/非法值安全回退。
 */
export function evaluateCardGate(signal, selection) {
  const source = signal && typeof signal === 'object' ? signal : {}
  const opts = selection && typeof selection === 'object' ? selection : {}
  const threshold = normalizeThreshold(opts.minCardMatchScore ?? CARD_GATING_DEFAULTS.minCardMatchScore)
  const strong = source.strong === true
  const quote = source.quote === true
  const entityCount = Number.isFinite(Number(source.entityCount)) ? Number(source.entityCount) : 0
  const matchedCount = Number.isFinite(Number(source.matchedCount)) ? Number(source.matchedCount) : 0
  const matchScore = Number.isFinite(Number(source.matchScore)) ? Number(source.matchScore) : 0
  const contentOverlap = Number.isFinite(Number(source.contentOverlap)) ? Number(source.contentOverlap) : 0
  const base = { contentOverlap, threshold }

  // 1) 原文引用与多实体命中：不依赖字面实词重合。
  if (quote) return { ...base, accepted: true, tier: 'strong', reason: 'quote_hit' }
  if (entityCount >= 2) return { ...base, accepted: true, tier: 'strong', reason: 'multi_entity_hit' }
  // 2) 没有任何实词重合 → 只共享泛词，拒绝（即使 strong 或分数很高）。
  if (contentOverlap <= 0) return { ...base, accepted: false, tier: 'rejected', reason: 'generic_only_overlap' }
  // 3) strong：有实词重合就接受，不受分数阈值限制。
  if (strong) return { ...base, accepted: true, tier: 'strong', reason: 'strong_signal' }
  // 4) 维度命中（facets / keywords）：有实词重合就接受；仅泛词关键词命中已在上面被拒。
  if (matchedCount > 0) return { ...base, accepted: true, tier: 'dimension', reason: 'dimension_match' }
  // 5) 纯词面：有实词重合且达到分数下限。
  if (matchScore >= threshold) return { ...base, accepted: true, tier: 'lexical', reason: 'content_overlap_above_threshold' }
  return { ...base, accepted: false, tier: 'rejected', reason: 'below_min_card_match_score' }
}
