/**
 * Hard-subtitle OCR — the text channel for videos whose words are burned into
 * the pixels (the normal case for Chinese teaching videos).
 *
 * Two engines, same contract:
 *  - `vision` (default): crop the bottom subtitle band, tile frames into one
 *    contact sheet, and ask an image-capable model to transcribe it line by
 *    line. No extra install, works for any language the model knows.
 *  - `local`: run a local OCR binary (tesseract/paddleocr) when the user has
 *    one; faster and free, but requires an install and language packs.
 *
 * The output is cue-shaped so digest/ask treat OCR text exactly like subtitles
 * — with an explicit `source` so nobody mistakes OCR for an official track.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildGrid } from './grid.js'
import { extractFrames, run } from './ffmpeg.js'
import { resolveVisionRoute, streamVisionText, visionRouteProblem } from './vision.js'

/** Fraction of the frame height that typically holds burned-in subtitles. */
const SUBTITLE_BAND = { height: 0.24, top: 0.74 }
const DEFAULT_OCR_FPS = 0.5
const MAX_OCR_FRAMES = 24
const OCR_MAX_TOKENS = 2_400
const OCR_TIMEOUT_MS = 180_000

/**
 * Crop filter that keeps only the bottom subtitle band.
 * Scaling to a fixed width keeps glyph size stable across sources, which
 * matters far more for OCR accuracy than keeping the original resolution.
 */
export function subtitleCropFilter({ width = 1280 } = {}) {
  const top = SUBTITLE_BAND.top
  const height = SUBTITLE_BAND.height
  return `crop=iw:ih*${height}:0:ih*${top},scale=${width}:-2`
}

/** Frame times for OCR sampling: evenly spaced, capped, band-cropped. */
export function ocrSampleTimes(durationSec, { fps = DEFAULT_OCR_FPS, maxFrames = MAX_OCR_FRAMES } = {}) {
  const duration = Number(durationSec) || 0
  if (duration <= 0) return []
  const count = Math.max(1, Math.min(maxFrames, Math.ceil(duration * fps)))
  const step = duration / count
  return Array.from({ length: count }, (_, index) => Math.min(duration - 0.05, index * step + step / 2))
}

const OCR_PROMPT = `This contact sheet contains %COUNT% frames sampled from a video, in order, each labeled with its timestamp (top-left corner).
These frames are cropped from the bottom of the picture, so they contain only burned-in subtitles or captions when the video has them.
Transcribe the subtitle text visible in each cell, in order.

Rules:
- Output one JSON array and nothing else. No prose, no code fence.
- One object per cell that actually shows text: {"t": <timestamp in seconds, number>, "text": "<transcribed text>"}
- Transcribe in the original language. Preserve the original wording; do not translate, summarize or correct.
- Skip cells with no readable text (blank, blurred, or a logo only). Never invent text.
- If no cell contains readable text, output [].`

/**
 * Parse a model reply that should be a JSON array of {t, text}.
 * Models sometimes wrap it in prose or a code fence, so extract defensively.
 */
export function parseOcrReply(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return []
  const candidates = []
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) candidates.push(fenced[1])
  const bracket = raw.indexOf('[')
  const lastBracket = raw.lastIndexOf(']')
  if (bracket >= 0 && lastBracket > bracket) candidates.push(raw.slice(bracket, lastBracket + 1))
  candidates.push(raw)
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (!Array.isArray(parsed)) continue
      const cues = []
      for (const item of parsed) {
        const text = String(item?.text ?? item?.content ?? '').replace(/\s+/g, ' ').trim()
        if (!text || !/[\p{L}\p{N}]/u.test(text)) continue
        const t = Number(item?.t ?? item?.time ?? item?.from)
        cues.push({ from: Number.isFinite(t) ? t : 0, to: (Number.isFinite(t) ? t : 0) + 2, text })
      }
      return cues.sort((a, b) => a.from - b.from)
    } catch {}
  }
  // Last resort: timestamped plain lines like "0:12 some text".
  const lines = []
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*[[(]?(\d{1,2}):(\d{2})(?::(\d{2}))?[\])]?\s*[:\-–]?\s*(.+)$/)
    if (!match) continue
    const seconds = match[3]
      ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
      : Number(match[1]) * 60 + Number(match[2])
    const body = match[4].replace(/\s+/g, ' ').trim()
    if (body && /[\p{L}\p{N}]/u.test(body)) lines.push({ from: seconds, to: seconds + 2, text: body })
  }
  return lines.sort((a, b) => a.from - b.from)
}

/** Collapse OCR repeats: the same line often survives across adjacent frames. */
export function dedupeOcrCues(cues, { minGapSec = 0.8 } = {}) {
  const out = []
  for (const cue of cues) {
    const normalized = cue.text.replace(/\s+/g, '')
    let duplicate = false
    // Look back a few entries: a scrolling caption may repeat with other text
    // interleaved, and a hard cap keeps this linear in practice.
    for (let index = out.length - 1; index >= Math.max(0, out.length - 6); index -= 1) {
      const previous = out[index]
      if (previous.normalized === normalized && Math.abs(cue.from - previous.from) <= Math.max(2, minGapSec)) {
        previous.to = Math.max(previous.to, cue.to)
        duplicate = true
        break
      }
      // A line that fully contains an earlier one is the same caption with more
      // of the scroll visible: keep the longer version, drop the shorter.
      if (normalized.length > previous.normalized.length && normalized.includes(previous.normalized)) {
        previous.text = cue.text
        previous.normalized = normalized
        previous.to = Math.max(previous.to, cue.to)
        duplicate = true
        break
      }
    }
    if (!duplicate) out.push({ ...cue, normalized })
  }
  return out.map(({ normalized, ...rest }) => rest)
}

function findLocalOcrBinary() {
  const names = process.platform === 'win32' ? ['tesseract.exe'] : ['tesseract']
  for (const name of names) {
    if (existsSync(name)) return name
  }
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const candidate = join(programFiles, 'Tesseract-OCR', 'tesseract.exe')
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Run a local tesseract over extracted subtitle-band crops.
 * Returns null when no local engine is installed, so the caller can fall back.
 */
async function localOcr(ff, mediaFile, times, outDir, { signal, languages, log = () => {} }) {
  const binary = findLocalOcrBinary()
  if (!binary) return null
  const dir = join(outDir, 'ocr-frames')
  await mkdir(dir, { recursive: true })
  const frames = await extractFrames(ff, mediaFile, times, dir, {
    width: 1280,
    extraFilters: [subtitleCropFilter({ width: 1280 })],
    signal,
  })
  const lang = String(languages ?? 'chi_sim+eng')
  const cues = []
  for (const frame of frames) {
    try {
      const { stdout } = await run(binary, [frame.path, 'stdout', '-l', lang, '--psm', '6'], { signal, timeoutMs: 60_000 })
      const text = String(stdout ?? '')
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter((line) => line && /[\p{L}\p{N}]/u.test(line))
        .join(' ')
      if (text) cues.push({ from: frame.time, to: frame.time + 2, text })
    } catch (error) {
      log(`local OCR failed on frame at ${frame.time}s: ${error.message}`)
    }
  }
  return dedupeOcrCues(cues)
}

/**
 * Transcribe burned-in subtitles.
 *
 * @returns {Promise<{cues:Array, engine:string, note:string|null, frames:number,
 *   elapsedMs:number, sheetPath:string|null}>}
 */
export async function transcribeHardSubs({ ctx, cfg = {}, ff, mediaFile, durationSec, outDir, route = null, signal, log = () => {}, fps, maxFrames, engine }) {
  const started = Date.now()
  const wantedEngine = String(engine ?? cfg.ocrEngine ?? 'auto').toLowerCase()
  if (!ff?.available) {
    const error = new Error('ffmpeg is required to sample frames for OCR')
    error.code = 'E_FFMPEG_MISSING'
    throw error
  }
  const times = ocrSampleTimes(durationSec, {
    fps: Number(fps) || Number(cfg.ocrFps) || DEFAULT_OCR_FPS,
    maxFrames: Math.max(1, Math.min(MAX_OCR_FRAMES, Number(maxFrames) || Number(cfg.maxOcrFrames) || MAX_OCR_FRAMES)),
  })
  if (!times.length) {
    return { cues: [], engine: 'none', note: 'the video duration is unknown, so no frames could be sampled for OCR', frames: 0, elapsedMs: 0, sheetPath: null }
  }

  if (wantedEngine === 'local' || wantedEngine === 'tesseract') {
    const local = await localOcr(ff, mediaFile, times, outDir, { signal, languages: cfg.ocrLanguages, log })
    if (local) {
      return { cues: local, engine: 'local-tesseract', note: null, frames: times.length, elapsedMs: Date.now() - started, sheetPath: null }
    }
    if (wantedEngine !== 'auto') {
      return {
        cues: [],
        engine: 'none',
        note: 'ocrEngine=local was requested but no local tesseract binary was found; install tesseract or set ocrEngine=vision',
        frames: 0,
        elapsedMs: Date.now() - started,
        sheetPath: null,
      }
    }
  }

  const resolved = resolveVisionRoute({ cfg, route })
  if (!resolved) {
    return { cues: [], engine: 'none', note: visionRouteProblem({ cfg, route }), frames: 0, elapsedMs: Date.now() - started, sheetPath: null }
  }

  const dir = join(outDir, 'ocr-frames')
  await mkdir(dir, { recursive: true })
  log(`sampling ${times.length} subtitle-band frames for OCR`)
  const frames = await extractFrames(ff, mediaFile, times, dir, {
    width: 1280,
    extraFilters: [subtitleCropFilter({ width: 1280 })],
    signal,
  })
  if (!frames.length) {
    return { cues: [], engine: 'none', note: 'no frames could be extracted for OCR', frames: 0, elapsedMs: Date.now() - started, sheetPath: null }
  }

  // One contact sheet per request keeps the token cost flat as the video grows,
  // and burned-in labels give the model the timestamps it must report.
  const sheet = await buildGrid(ff, frames, {
    outDir: join(outDir, 'ocr-sheets'),
    columns: 4,
    cellWidth: Number(cfg.gridCellWidth) || 320,
    cellHeight: Number(cfg.gridCellHeight) || 240,
    signal,
    labelWith: (frame) => formatStamp(frame.time),
  })
  let attachment = null
  try {
    const data = await readFile(sheet.path)
    attachment = await ctx.attachments.saveImage({ data, mediaType: 'image/jpeg', name: 'ocr-sheet.jpg' })
  } catch (error) {
    return {
      cues: [],
      engine: 'vision',
      note: `the OCR contact sheet could not be attached: ${error.message}`,
      frames: frames.length,
      elapsedMs: Date.now() - started,
      sheetPath: sheet.path ?? null,
    }
  }
  const prompt = OCR_PROMPT.replace('%COUNT%', String(frames.length))
  const system =
    'You are a precise OCR engine for video subtitles. You output only a JSON array. You never invent text that is not visible in the image.'
  let reply
  try {
    reply = await streamVisionText({
      ctx,
      route: resolved,
      system,
      prompt,
      imageAttachments: [attachment],
      maxTokens: OCR_MAX_TOKENS,
      signal,
      timeoutMs: OCR_TIMEOUT_MS,
    })
  } catch (error) {
    return {
      cues: [],
      engine: 'vision',
      note: `the OCR vision call failed: ${error.message}`,
      frames: frames.length,
      elapsedMs: Date.now() - started,
      sheetPath: sheet.path ?? null,
    }
  }
  const parsed = parseOcrReply(reply.text)
  const cues = dedupeOcrCues(parsed)
  return {
    cues,
    engine: 'vision',
    note: cues.length
      ? null
      : reply.text.trim()
        ? 'the OCR model returned no usable subtitle lines'
        : `the OCR model returned no text (chunks: ${reply.chunks.join(',') || 'none'}; finish: ${reply.finishReason ?? 'unknown'})`,
    frames: frames.length,
    elapsedMs: Date.now() - started,
    sheetPath: sheet.path ?? null,
    rawReply: cues.length ? undefined : reply.text.slice(0, 2_000),
  }
}

function formatStamp(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** Persist an OCR transcript next to the ASR one so both are reusable. */
export async function writeOcrTranscript(outDir, cues, meta = {}) {
  const dir = join(outDir, 'transcript')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'ocr.json')
  await writeFile(file, JSON.stringify({ ...meta, cues }, null, 2), 'utf8')
  return file
}

/** Cheap check: did a previous run already leave an OCR transcript? */
export async function readCachedOcr(outDir) {
  try {
    const file = join(outDir, 'transcript', 'ocr.json')
    const info = await stat(file)
    if (info.size < 20) return null
    const payload = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(payload?.cues) ? payload : null
  } catch {
    return null
  }
}
