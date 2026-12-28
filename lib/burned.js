/**
 * Cheap burned-in subtitle hint.
 *
 * The probe used to look only at API subtitle tracks: a Chinese talk with no
 * track but big captions burned into the lower third looked exactly like a
 * subtitle-less talk, so the advice pointed at ASR. This detector samples a
 * few frames, crops the lower band and looks for high-contrast glyph strokes
 * (bright pixels with a sharp horizontal edge). It is a HINT with a confidence
 * label, not proof: OCR or a vision look at the strip confirms it.
 *
 * It only runs on an already-local/cached file; probing a remote source still
 * performs no download.
 */
import { spawn } from 'node:child_process'
import { platform } from 'node:os'
import { killProcessTree } from './ffmpeg.js'

const IS_WIN = platform() === 'win32'
const BAND_TOP = 0.74
const BAND_HEIGHT = 0.24

function readBand(ffmpeg, mediaFile, timeSec, { signal, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(
        ffmpeg,
        [
          '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-ss', String(timeSec), '-i', mediaFile,
          '-frames:v', '1',
          '-vf', `crop=iw:ih*${BAND_HEIGHT}:0:ih*${BAND_TOP},scale=320:96,format=gray`,
          '-f', 'rawvideo', 'pipe:1',
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      )
    } catch {
      resolve(null)
      return
    }
    const chunks = []
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => {
      killProcessTree(child)
      finish(null)
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      finish(null)
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.on('error', () => finish(null))
    child.on('close', () => {
      const buffer = Buffer.concat(chunks)
      finish(buffer.length >= 320 * 96 ? buffer : null)
    })
  })
}

/** Score one 320x96 grayscale band: fraction of bright pixels that form sharp strokes. */
export function scoreSubtitleBand(gray) {
  const width = 320
  const height = 96
  if (!gray || gray.length < width * height) return { score: 0, brightRatio: 0, strokeRatio: 0 }
  let bright = 0
  let strokes = 0
  let rowsWithStrokes = 0
  for (let y = 1; y < height - 1; y += 1) {
    let rowStrokes = 0
    for (let x = 1; x < width - 1; x += 1) {
      const value = gray[y * width + x]
      if (value < 150) continue
      bright += 1
      const horizontal = Math.abs(gray[y * width + x + 1] - gray[y * width + x - 1])
      const vertical = Math.abs(gray[(y + 1) * width + x] - gray[(y - 1) * width + x])
      if (horizontal >= 60 && vertical >= 20) {
        strokes += 1
        rowStrokes += 1
      }
    }
    if (rowStrokes >= 4) rowsWithStrokes += 1
  }
  const total = width * height
  return {
    score: strokes / total,
    brightRatio: bright / total,
    strokeRatio: strokes / Math.max(1, bright),
    strokeRows: rowsWithStrokes,
  }
}

/**
 * @returns {Promise<{detected:boolean|null, confidence:'low'|'medium'|'high', score:number,
 *   samples:number, note:string}>}
 */
export async function detectBurnedSubtitles(ff, mediaFile, options = {}) {
  // Probing the same file again (probe → read → probe) used to re-decode the
  // same six subtitle-band frames every time. The verdict depends only on the
  // file and its duration, so it is memoized for a few minutes.
  const key = `${ff?.ffmpeg ?? ''}|${mediaFile}|${Number(options.durationSec) || 0}`
  const hit = burnedMemo.get(key)
  if (hit && Date.now() - hit.at < BURNED_MEMO_MS) return hit.value
  const value = await detectBurnedSubtitlesRaw(ff, mediaFile, options)
  if (!options.signal?.aborted && value.detected !== null) {
    if (burnedMemo.size >= 32) burnedMemo.clear()
    burnedMemo.set(key, { at: Date.now(), value })
  }
  return value
}

const BURNED_MEMO_MS = 10 * 60 * 1000
const burnedMemo = new Map()

async function detectBurnedSubtitlesRaw(ff, mediaFile, { durationSec, signal, samples = 6, timeoutMs = 60_000 } = {}) {
  if (!ff?.ffmpeg || !mediaFile) {
    return { detected: null, confidence: 'low', score: 0, samples: 0, note: 'no local file to sample' }
  }
  const duration = Number(durationSec) || 0
  if (!(duration > 2)) {
    return { detected: null, confidence: 'low', score: 0, samples: 0, note: 'video is too short to sample subtitle bands' }
  }
  // Captions drop out on transitions, full-screen slides and during non-speech
  // segments; three fixed points (0.2/0.45/0.7) missed a real captioned video
  // whose 0.2 and 0.45 frames were busy slides/transitions. Six spread points
  // keep the check cheap (one ffmpeg frame each) while surviving those gaps.
  const count = Math.max(1, Math.min(12, Math.round(samples) || 6))
  const times = Array.from({ length: count }, (_, index) => {
    const fraction = count === 1 ? 0.5 : 0.12 + (0.8 * index) / (count - 1)
    return Math.round(duration * fraction * 10) / 10
  })
  const results = []
  const started = Date.now()
  for (const time of times) {
    if (signal?.aborted) break
    if (Date.now() - started > timeoutMs) break
    const band = await readBand(ff.ffmpeg, mediaFile, time, { signal, timeoutMs: 15_000 })
    if (!band) continue
    results.push(scoreSubtitleBand(band))
  }
  if (!results.length) {
    return { detected: null, confidence: 'low', score: 0, samples: 0, note: 'subtitle-band frames could not be read; burned-in subtitles were not checked' }
  }
  // A caption line produces a dense cluster of sharp bright strokes; random
  // bright scene detail is usually smooth or fills the whole band. Require the
  // signal on at least two frames and on at least a third of the read frames,
  // and keep the median to resist one flashy white frame. Captions are
  // intermittent, so demanding every frame would false-negative talks whose
  // slides or transitions hide the caption for a moment.
  const sorted = [...results].sort((a, b) => a.score - b.score)
  const median = sorted[Math.floor(sorted.length / 2)]
  // Calibrated on real Chinese talk frames: a caption line scores ~0.006-0.013
  // with a high stroke ratio (0.15-0.45) and 14-33 active stroke rows; a
  // textless frame is 0 and a bright busy frame scores similar but with a low
  // stroke ratio (~0.04).
  const positive = results.filter((item) => item.score >= 0.004 && item.strokeRatio >= 0.15 && item.strokeRows >= 6).length
  const needed = Math.max(2, Math.ceil(results.length * 0.34))
  const detected = positive >= needed && positive / results.length >= 0.34 && median.score >= 0.004
  const strong = detected && positive / results.length >= 0.6 && median.score >= 0.006
  const confidence = strong ? 'high' : detected ? 'medium' : results.length < 2 ? 'low' : 'medium'
  return {
    detected,
    confidence,
    score: Number(median.score.toFixed(4)),
    samples: results.length,
    note: detected
      ? `bright sharp strokes found in the lower subtitle band on ${positive}/${results.length} sampled frame(s); likely burned-in captions`
      : `no strong burned-in caption signal in the lower band on ${results.length} sampled frame(s) (heuristic; confirm with OCR when in doubt)`,
  }
}
