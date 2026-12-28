/**
 * Shared transcript helpers used by both local ASR engines (whisper.cpp and
 * the shared sherpa-onnx SenseVoice engine): cue merging, cache sidecar
 * read/write and text rendering. Keeping these in one module avoids a cycle
 * between lib/asr.js and lib/sensevoice.js.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Merge consecutive ASR cues into readable lines.
 *
 * Raw whisper output is segmented by pause, not by sentence: lines of 2-5
 * characters are common in Chinese and make the digest unreadable. Merging
 * also cuts token count, which is what actually matters for a text-only model.
 */
export function mergeCues(cues, { maxGapSec = 1.2, maxChars = 60, maxDurationSec = 12 } = {}) {
  const out = []
  // Merge walks in time order; an out-of-order cue list would merge lines
  // across the wrong neighbour. Sort only when the input is not already sorted.
  let inOrder = true
  for (let i = 1; i < cues.length; i += 1) {
    if (Number(cues[i].from) < Number(cues[i - 1].from)) {
      inOrder = false
      break
    }
  }
  const ordered = inOrder ? cues : [...cues].sort((a, b) => Number(a.from) - Number(b.from))
  for (const cue of ordered) {
    const last = out[out.length - 1]
    const gap = last ? cue.from - last.to : Infinity
    const joinedLength = last ? last.text.length + cue.text.length : 0
    const mergedDuration = last ? cue.to - last.from : 0
    const sameSentence = last && !/[.!?。！？]$/.test(last.text)
    if (last && gap <= maxGapSec && sameSentence && joinedLength <= maxChars && mergedDuration <= maxDurationSec) {
      // Chinese text must not gain spaces; Latin text must keep them.
      const needsSpace = /[A-Za-z0-9]$/.test(last.text) && /^[A-Za-z0-9]/.test(cue.text)
      // Token confidence survives a merge as a length-weighted mean, so the
      // quality signal still points at the right line.
      if (Number.isFinite(cue.confidence) || Number.isFinite(last.confidence)) {
        const a = Number.isFinite(last.confidence) ? last.confidence * last.text.length : 0
        const b = Number.isFinite(cue.confidence) ? cue.confidence * cue.text.length : 0
        const w = (Number.isFinite(last.confidence) ? last.text.length : 0) + (Number.isFinite(cue.confidence) ? cue.text.length : 0)
        if (w > 0) last.confidence = Number(((a + b) / w).toFixed(3))
      }
      last.text = `${last.text}${needsSpace ? ' ' : ''}${cue.text}`
      last.to = cue.to
    } else {
      const next = { from: cue.from, to: cue.to, text: cue.text }
      if (Number.isFinite(cue.confidence)) next.confidence = cue.confidence
      out.push(next)
    }
  }
  return out
}

/**
 * Read a transcript this plugin already produced for the same media file.
 * The media mtime guard matters: a re-downloaded or replaced video must not
 * silently return the previous video's words.
 */
export function transcriptRangeKey(range) {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return null
  return `range-${Math.round(range.start * 1000)}-${Math.round(range.end * 1000)}`
}

export function transcriptCachePath(outDir, range = null) {
  const key = transcriptRangeKey(range)
  return join(outDir, 'transcript', key ? `${key}.json` : 'transcript.json')
}

export async function readCachedTranscript(outDir, mediaFile = null, { range = null } = {}) {
  try {
    const file = transcriptCachePath(outDir, range)
    const info = await stat(file)
    if (info.size < 20) return null
    if (mediaFile) {
      try {
        const media = await stat(mediaFile)
        if (media.mtimeMs > info.mtimeMs + 1000) return null
      } catch {
        return null
      }
    }
    const payload = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(payload?.cues) || !payload.cues.length) return null
    return payload
  } catch {
    return null
  }
}

export async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await rename(tmp, file)
}

/** Stable hash for cache keys that involve long paths. */
export function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12)
}

/** Human-readable transcript with timestamps, for the text channel. */
export function renderTranscriptText(cues, { maxChars = 40_000 } = {}) {
  const lines = []
  let used = 0
  for (const cue of cues) {
    const line = `[${formatClock(cue.from)}] ${cue.text}`
    if (used + line.length > maxChars) break
    lines.push(line)
    used += line.length + 1
  }
  return lines.join('\n')
}

export function formatClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** Name the engine id recorded in a transcript sidecar (0.8.0+). */
export function transcriptEngineId(payload) {
  if (!payload || typeof payload !== 'object') return 'whisper'
  if (payload.engineId === 'sensevoice' || payload.engineId === 'whisper') return payload.engineId
  if (payload.model === 'sensevoice' || /sensevoice/i.test(String(payload.engine ?? ''))) return 'sensevoice'
  return 'whisper'
}

/**
 * Does a cached sidecar satisfy the caller's explicit request?
 *
 * Only explicit parameters are compared: a caller that asked for a specific
 * model, language or translation must not silently get an earlier run's words
 * (the old check looked at the engine id alone, so switching small→large or
 * turning translation on returned the stale transcript as `cached: true`).
 */
export function cachedTranscriptMatches(cached, { engine = null, model = null, language = null, translate = false } = {}) {
  if (!cached) return false
  const engineId = transcriptEngineId(cached)
  if (engine && engineId !== engine) return false
  if (model && engineId !== 'sensevoice' && cached.model !== model) return false
  const wanted = String(language ?? '').trim().toLowerCase()
  if (wanted && wanted !== 'auto' && cached.language && String(cached.language).trim().toLowerCase() !== wanted) return false
  if (translate && cached.translated !== true) return false
  return true
}
