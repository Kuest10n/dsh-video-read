/**
 * Transcript transparency: turn an ASR/OCR result into something a reader can
 * trust and act on, instead of a wall of text with no caveats.
 *
 * Two distinct signals exist and they must not be conflated:
 *  - token probability (whisper.cpp -ojf): a real per-token number;
 *  - heuristic flags (SenseVoice / OCR): no confidence is available, so we only
 *    point at the kinds of words that ASR most often gets wrong (numbers,
 *    Latin abbreviations, proper-noun markers) and say plainly that the text
 *    was not proofread.
 */

const VERIFY_RULES = [
  { id: 'digit', label: '数字', re: /[0-9０-９]/ },
  { id: 'latin', label: '英文/缩写', re: /[A-Za-z]/ },
  { id: 'proper-noun', label: '专有名词', re: /(?:某[零一二三四五六七八九十百千万两0-9０-９]|《[^》]+》|“[^”]+”)/ },
  { id: 'percent-or-unit', label: '单位/百分比', re: /[%％]|(?:亿|万亿|万|千|百|十)(?:元|人|次|条|个)/ },
]

export const LOW_CONFIDENCE = 0.62

/** Reasons a cue is worth a human check, from its surface form alone. */
export function verifyReasons(text) {
  const reasons = []
  for (const rule of VERIFY_RULES) {
    if (rule.re.test(String(text ?? ''))) reasons.push(rule.label)
  }
  return reasons
}

function cueLabel(cue) {
  const sec = Math.max(0, Math.floor(Number(cue?.from ?? 0)))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/**
 * Score cues and build a quality summary.
 *
 * @param {Array<{from:number,to:number,text:string,confidence?:number}>} cues
 * @param {{engineId?:string,model?:string|null,lowConfidence?:number}} [opts]
 * @returns {{cues:Array, summary:object}}
 */
export function assessTranscript(cues, opts = {}) {
  const list = Array.isArray(cues) ? cues : []
  const engineId = opts.engineId === 'sensevoice' ? 'sensevoice' : opts.engineId === 'whisper' ? 'whisper' : (opts.engineId ?? 'unknown')
  const threshold = Number.isFinite(opts.lowConfidence) ? opts.lowConfidence : LOW_CONFIDENCE
  const withConfidence = list.some((cue) => Number.isFinite(cue?.confidence))
  const annotated = list.map((cue) => {
    const reasons = verifyReasons(cue.text)
    const confidence = Number.isFinite(cue?.confidence) ? cue.confidence : undefined
    const low = confidence !== undefined && confidence < threshold
    const out = { ...cue }
    if (reasons.length) out.verify = reasons
    if (confidence !== undefined) out.confidence = confidence
    if (low) out.lowConfidence = true
    return out
  })
  const scored = annotated.filter((cue) => Number.isFinite(cue.confidence))
  const meanConfidence = scored.length ? scored.reduce((sum, cue) => sum + cue.confidence, 0) / scored.length : null
  const lowCues = annotated.filter((cue) => cue.lowConfidence)
  const verifyCues = annotated.filter((cue) => cue.verify?.length)
  const summary = {
    engineId,
    model: opts.model ?? null,
    confidenceLevel: withConfidence ? 'token-probability' : 'heuristic',
    meanConfidence: meanConfidence === null ? null : Number(meanConfidence.toFixed(3)),
    unproofread: true,
    threshold,
    counts: { total: annotated.length, lowConfidence: lowCues.length, verify: verifyCues.length },
    lowConfidence: lowCues.slice(0, 8).map((cue) => ({
      time: cue.from,
      label: cueLabel(cue),
      text: cue.text,
      confidence: cue.confidence,
    })),
    verify: verifyCues.slice(0, 8).map((cue) => ({
      time: cue.from,
      label: cueLabel(cue),
      text: cue.text,
      reasons: cue.verify,
    })),
  }
  return { cues: annotated, summary }
}

/** Short human-readable caveat block prepended to transcript text. */
export function renderQualityHeader(summary) {
  if (!summary || !summary.counts?.total) return ''
  const lines = []
  if (summary.confidenceLevel === 'token-probability') {
    const mean = summary.meanConfidence !== null ? `，平均词置信度 ${summary.meanConfidence}` : ''
    lines.push(`[转写质量] 引擎 ${summary.engineId}${summary.model ? `(${summary.model})` : ''}${mean}；低于 ${summary.threshold} 的片段 ${summary.counts.lowConfidence} 处。仍属机器转写，未经人工校对。`)
  } else {
    lines.push(`[转写质量] 引擎 ${summary.engineId} 不输出置信度，以下内容为机器转写、未经人工校对；同音错字常见（尤其数字、英文缩写、成语、专有名词），引用前请核对原片。`)
  }
  if (summary.lowConfidence?.length) {
    lines.push(`[低置信] ${summary.lowConfidence.map((item) => `${item.label} ${item.text.slice(0, 24)}（${item.confidence}）`).join('；')}`)
  }
  if (summary.verify?.length) {
    lines.push(`[建议核对] ${summary.verify.map((item) => `${item.label} ${item.text.slice(0, 24)}（${item.reasons.join('/')}）`).join('；')}`)
  }
  if (summary.counts.verify > summary.verify.length) {
    lines.push(`[建议核对] 另有 ${summary.counts.verify - summary.verify.length} 处含数字/英文/专有名词的片段未列出`)
  }
  return lines.join('\n')
}
