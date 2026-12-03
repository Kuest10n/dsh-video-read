/**
 * Local retrieval over a video's text evidence: no model call, no media
 * download. Ranked by term overlap, with the two evidence classes weighted
 * differently — a subtitle line is what the video *says*, a danmaku line is what
 * an audience member *reacted*. Conflating them makes the model quote comments
 * as if they were narration.
 */
import { formatClock } from './frames.js'

/** Words that carry no retrieval signal in either language. */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been',
  'what', 'when', 'where', 'who', 'why', 'how', 'does', 'did', 'do', 'this', 'that', 'these',
  'those', 'it', 'its', 'for', 'on', 'at', 'by', 'with', 'about', 'from', 'as', 'into',
  '的', '了', '是', '在', '和', '与', '就', '都', '也', '很', '有', '吗', '呢', '吧', '啊',
  '这', '那', '我', '你', '他', '她', '它', '们', '什么', '怎么', '为什么', '哪个', '哪些',
])

const WEAK_WEIGHT = 0.35

/**
 * Tokenize a question.
 *
 * CJK has no spaces, so a whole run like "草鞋怎么编" is one token and would
 * never match the cue "草鞋要选稻草". Bigrams alone miss single-character
 * queries ("鞋"), so CJK runs also emit single characters at reduced weight.
 * @returns {string[] & {has?: (token:string)=>boolean}}
 */
export function questionTokens(question) {
  const text = String(question ?? '').toLowerCase()
  const raw = text.match(/[\p{L}\p{N}]+/gu) ?? []
  const tokens = []
  for (const word of raw) {
    if (STOPWORDS.has(word)) continue
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(word)) {
      tokens.push(word)
      if (word.length > 1) {
        for (let i = 0; i < word.length - 1; i += 1) tokens.push(word.slice(i, i + 2))
        // Single characters are the last resort: they let "鞋" find "草鞋", at a
        // weight low enough not to drown a real multi-character match.
        for (const char of word) tokens.push(char)
      }
    } else if (word.length > 2) {
      tokens.push(word)
    } else {
      tokens.push(word)
    }
  }
  const unique = [...new Set(tokens.filter(Boolean))]
  // Preserve a Set-like membership check for callers that used the old shape.
  unique.has = (token) => unique.includes(token)
  return unique
}

/** Score one piece of text against the tokens (substring hits only). */
export function scoreTerms(text, tokens) {
  const haystack = String(text ?? '').toLowerCase()
  if (!haystack) return 0
  let score = 0
  for (const token of tokens) {
    if (!token) continue
    // A single CJK character is worth less than a real word: it matches far too
    // much on its own.
    const weight = token.length === 1 ? 0.4 : token.length === 2 ? 0.8 : 1
    if (haystack.includes(token)) score += weight
  }
  return score
}

/** Which tokens actually matched, for explainability in the result. */
export function matchedTerms(text, tokens) {
  const haystack = String(text ?? '').toLowerCase()
  if (!haystack) return []
  return tokens.filter((token) => token && haystack.includes(token))
}

/**
 * Rank subtitle cues and danmaku against a question.
 * @param {{question:string, cues?:Array, danmaku?:Array, limit?:number}} options
 */
export function rankEvidence({ question, cues = [], danmaku = [], limit = 12 } = {}) {
  const tokens = questionTokens(question)
  const max = Math.max(1, Math.min(50, Number(limit) || 12))
  if (!tokens.length) {
    return { items: [], query: tokens, note: 'the question contained no searchable terms' }
  }
  const scored = []
  for (const cue of cues) {
    const score = scoreTerms(cue.text, tokens)
    if (score <= 0) continue
    scored.push({
      kind: 'subtitle',
      weak: false,
      time: Number(cue.from) || 0,
      timeLabel: formatClock(Number(cue.from) || 0),
      text: String(cue.text ?? ''),
      score: Number(score.toFixed(2)),
      // Explain the hit: a caller debugging "why did this rank first" needs the
      // tokens that matched, not just a number.
      matched: matchedTerms(cue.text, tokens),
    })
  }
  for (const line of danmaku) {
    const score = scoreTerms(line.text, tokens) * WEAK_WEIGHT
    if (score <= 0) continue
    scored.push({
      kind: 'danmaku',
      weak: true,
      time: Number(line.time) || 0,
      timeLabel: formatClock(Number(line.time) || 0),
      text: String(line.text ?? ''),
      score: Number(score.toFixed(2)),
      matched: matchedTerms(line.text, tokens),
    })
  }
  // Subtitle evidence wins ties: same score, spoken text is worth more.
  scored.sort((a, b) => b.score - a.score || Number(a.weak) - Number(b.weak) || a.time - b.time)
  // Collapse identical text: a repeated chorus line must not fill the list.
  const seen = new Set()
  const items = []
  for (const item of scored) {
    const key = `${item.kind}|${item.text.trim().toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push(item)
    if (items.length >= max) break
  }
  const weakOnly = items.length > 0 && items.every((item) => item.weak)
  return {
    items,
    query: tokens,
    note: !items.length
      ? 'no subtitle or danmaku line matched these terms; the video may simply not discuss it, or the text may need ASR/OCR first (video_transcript)'
      : weakOnly
        ? 'every match is danmaku (audience comment), which is weak evidence about what was said'
        : items.some((item) => item.weak)
          ? 'some matches are danmaku (audience comments): weak evidence, do not quote them as narration'
          : null,
  }
}
