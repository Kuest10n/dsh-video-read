/**
 * Shared transcript helpers used by both local ASR engines (whisper.cpp and
 * the shared sherpa-onnx SenseVoice engine): cue merging, cache sidecar
 * read/write and text rendering. Keeping these in one module avoids a cycle
 * between lib/asr.js and lib/sensevoice.js.
 */
import { createHash } from 'node:crypto'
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
  for (const cue of cues) {
    const last = out[out.length - 1]
    const gap = last ? cue.from - last.to : Infinity
    const joinedLength = last ? last.text.length + cue.text.length : 0
    const mergedDuration = last ? cue.to - last.from : 0
    const sameSentence = last && !/[.!?。！？]$/.test(last.text)
    if (last && gap <= maxGapSec && sameSentence && joinedLength <= maxChars && mergedDuration <= maxDurationSec) {
      // Chinese text must not gain spaces; Latin text must keep them.
      const needsSpace = /[A-Za-z0-9]$/.test(last.text) && /^[A-Za-z0-9]/.test(cue.text)
      last.text = `${last.text}${needsSpace ? ' ' : ''}${cue.text}`
      last.to = cue.to
    } else {
      out.push({ from: cue.from, to: cue.to, text: cue.text })
    }
  }
  return out
}

/**
 * Read a transcript this plugin already produced for the same media file.
 * The media mtime guard matters: a re-downloaded or replaced video must not
 * silently return the previous video's words.
 */
export async function readCachedTranscript(outDir, mediaFile = null) {
  try {
    const file = join(outDir, 'transcript', 'transcript.json')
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
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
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
