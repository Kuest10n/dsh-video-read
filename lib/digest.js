/**
 * Long-video text digest (path C2): compress a video's subtitle + danmaku
 * timeline into time-segmented text evidence that a text-only model can scan.
 *
 * Two honesty rules are baked in here because they were the top user
 * complaints:
 *  1. No text means NO segments. Slicing a video into ten empty blocks is a
 *     timer, not a summary, and it made the tool look like it had done work.
 *  2. Danmaku is audience reaction, not spoken content. It is always labelled
 *     as weak evidence and never counted as subtitle coverage.
 */
import { formatClock } from './frames.js'

/** How many cues a segment shows before it thins them out. */
const MAX_CUES_PER_SEGMENT = 40
const MAX_DANMAKU_PER_SEGMENT = 8

/**
 * Build fixed-length time segments with the subtitle and danmaku lines inside.
 * @param {object} options
 * @param {{from:number,to:number,text:string}[]} options.cues
 * @param {{time:number,text:string}[]} options.danmaku
 */
export function buildSegments({
  cues = [],
  danmaku = [],
  startSec = 0,
  endSec,
  segmentSeconds = 120,
  maxSegments = 12,
  maxCuesPerSegment = MAX_CUES_PER_SEGMENT,
  maxDanmakuPerSegment = MAX_DANMAKU_PER_SEGMENT,
} = {}) {
  const start = Math.max(0, Number(startSec) || 0)
  const endValue = Number(endSec)
  const span = Math.max(0.1, (Number.isFinite(endValue) && endValue > start ? endValue : start + 1) - start)
  const safeCues = (Array.isArray(cues) ? cues : []).filter((cue) => Number.isFinite(Number(cue.from)))
  const safeDanmaku = (Array.isArray(danmaku) ? danmaku : []).filter((line) => Number.isFinite(Number(line.time)))

  const inRange = (time) => Number(time) >= start - 0.05 && Number(time) <= start + span + 0.05
  const rangeCues = safeCues.filter((cue) => inRange(cue.from))
  const rangeDanmaku = safeDanmaku.filter((line) => inRange(line.time))

  // Nothing to say: return an empty segment list instead of N empty boxes.
  if (!rangeCues.length && !rangeDanmaku.length) {
    return {
      segments: [],
      segmentSeconds: 0,
      totalCues: 0,
      totalDanmaku: 0,
      coveredUntilSec: null,
      hasSubtitleEvidence: false,
      hasDanmakuEvidence: false,
    }
  }

  const cap = Math.max(1, Math.min(50, Math.round(Number(maxSegments)) || 12))
  let segmentLength = Math.max(10, Number(segmentSeconds) || 120)
  if (span / segmentLength > cap) segmentLength = span / cap
  const count = Math.min(cap, Math.max(1, Math.ceil(span / segmentLength)))

  const segments = []
  for (let i = 0; i < count; i += 1) {
    const segStart = start + i * segmentLength
    const segEnd = i === count - 1 ? start + span : segStart + segmentLength
    const inside = (time) => time >= segStart - 0.05 && time < segEnd
    const segCuesAll = rangeCues.filter((cue) => inside(Number(cue.from)))
    const segCues = segCuesAll.slice(0, maxCuesPerSegment)
    const segDanmaku = rangeDanmaku.filter((line) => inside(Number(line.time)))

    const seen = new Set()
    const picked = []
    for (const line of segDanmaku) {
      if (picked.length >= maxDanmakuPerSegment) break
      const key = line.text.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      picked.push(line)
    }

    const lines = []
    for (const cue of segCues) {
      const content = String(cue.text ?? '').trim()
      if (content) lines.push(`${formatClock(Number(cue.from))} ${content}`)
    }
    // Audience reaction, explicitly marked: a model must not quote danmaku as
    // if the speaker said it.
    for (const line of picked) lines.push(`${formatClock(Number(line.time))} [danmaku·弱证据/audience] ${line.text}`)

    segments.push({
      index: i + 1,
      start: Number(segStart.toFixed(2)),
      end: Number(segEnd.toFixed(2)),
      startLabel: formatClock(segStart),
      endLabel: formatClock(segEnd),
      cueCount: segCuesAll.length,
      shownCueCount: segCues.length,
      danmakuCount: segDanmaku.length,
      shownDanmakuCount: picked.length,
      omittedCues: Math.max(0, segCuesAll.length - segCues.length),
      omittedDanmaku: Math.max(0, segDanmaku.length - picked.length),
      // Per-segment evidence quality, so a caller can filter visual-only gaps.
      evidence: segCuesAll.length ? 'subtitle' : segDanmaku.length ? 'danmaku-only' : 'none',
      lines,
    })
  }
  return {
    segments,
    segmentSeconds: Number(segmentLength.toFixed(1)),
    totalCues: rangeCues.length,
    totalDanmaku: rangeDanmaku.length,
    coveredUntilSec: Number((start + span).toFixed(2)),
    hasSubtitleEvidence: rangeCues.length > 0,
    hasDanmakuEvidence: rangeDanmaku.length > 0,
  }
}

/**
 * Explain what the caller should do next, given what evidence exists.
 *
 * The old text always suggested "add a sidecar subtitle file", which is
 * impossible for a URL source and ignores the two text channels this plugin
 * actually has (ASR and OCR).
 */
export function digestNextAction({ sourceKind, hasSubtitle, hasDanmaku, subtitleReason, hasAudio, visionAvailable }) {
  if (hasSubtitle) return null
  const remote = sourceKind && !['local', 'direct'].includes(sourceKind) ? 'remote' : 'local'
  const options = []
  if (hasAudio !== false) options.push('video_transcript (ASR from the audio track)')
  options.push('video_transcript with mode="ocr" (hard-subtitle OCR)')
  if (visionAvailable) options.push('video_frames in grid mode (visual evidence)')
  else options.push('video_frames with a vision-capable route (visual evidence)')
  const why =
    subtitleReason === 'needs-cookie'
      ? 'the subtitle API refused the request (a cookie may unlock an official track)'
      : subtitleReason === 'risk-control'
        ? 'the subtitle API was rate-limited'
        : subtitleReason === 'fetch-failed'
          ? 'the subtitle request failed'
          : subtitleReason === 'not-checked'
            ? 'subtitles were never checked'
            : 'this video has no subtitle track'
  const sidecar = remote === 'local' && hasDanmaku === false ? ' A sidecar .srt next to the local file would also work.' : ''
  return `No subtitle text is available (${why}). Get real text with ${options.join(' or ')}.${sidecar}`
}

/** Render a digest as plain text (used by the tool result and by video_ask). */
export function renderDigestText(value) {
  // Name the real provenance of the text. Calling ASR/OCR lines "subtitle
  // cues" is the same class of lie as reporting a subtitle status the plugin
  // never verified: the caller then quotes a machine transcript as if it were
  // an official caption track.
  const source = String(value.textSource ?? '').trim()
  const provenance =
    !source ? 'text' :
    source.startsWith('asr:') ? `ASR text from ${source.slice(4)}` :
    source.startsWith('ocr:') ? `OCR text from ${source.slice(4)}` :
    `subtitle text from ${source}`
  const header = [
    `Video: ${value.source.title}`,
    `Duration: ${value.source.durationLabel} · segments: ${value.segments.length} x ~${value.segmentSeconds}s`,
    `Evidence: ${value.totalCues} line(s) of ${provenance}, ${value.totalDanmaku} danmaku line(s)` +
      (value.coveredUntilSec ? ` · time range covered through ${formatClock(value.coveredUntilSec || 0)}` : ''),
  ]
  if (value.totalDanmaku && !value.totalCues) {
    header.push('Only danmaku (audience comments) is available: treat it as weak evidence about reactions, never as what was said.')
  }
  if (Array.isArray(value.chapters) && value.chapters.length) {
    const chapterLines = value.chapters
      .slice(0, 30)
      .map((ch) => `${formatClock(ch.start)} #${ch.index}${ch.title ? ` ${ch.title}` : ''}`)
    header.push(`Chapters: ${chapterLines.join(' · ')}${value.chapters.length > 30 ? ' …' : ''}`)
  }
  if (value.evidenceNote) header.push(`Next: ${value.evidenceNote}`)
  if (value.notes?.length) header.push(`Notes: ${value.notes.join(' | ')}`)
  if (!value.segments.length) {
    return `${header.join('\n')}\n\n(no text segments: there is nothing to segment without subtitle, ASR or OCR text)`
  }
  const body = value.segments.map((segment) => {
    const lines = segment.lines.length
      ? segment.lines.join('\n')
      : '(no text in this segment; use video_frames at these timestamps to read the visuals)'
    const counts =
      `text ${segment.shownCueCount}/${segment.cueCount} shown` +
      ` · danmaku ${segment.shownDanmakuCount || 0}/${segment.danmakuCount} shown (weak evidence)`
    return `[${segment.startLabel}-${segment.endLabel}] ${counts}\n${lines}`
  })
  return `${header.join('\n')}\n\n${body.join('\n\n')}`
}
