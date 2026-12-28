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
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildGrid } from './grid.js'
import { extractFrames, resolveOnPath, run } from './ffmpeg.js'
import { resolveVisionRoute, streamVisionText, visionRouteProblem } from './vision.js'
import { transcriptRangeKey } from './transcript.js'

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

export function findLocalOcrBinary() {
  const names = process.platform === 'win32' ? ['tesseract.exe'] : ['tesseract']
  // PATH is searched without the working directory: a tesseract.exe dropped
  // into the workspace must not be executed as the OCR engine.
  for (const name of names) {
    const onPath = resolveOnPath(name)
    if (onPath) return onPath
  }
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env.LOCALAPPDATA ?? ''
    const dirs = []
    for (const dir of [join(programFiles, 'Tesseract-OCR'), join(programFilesX86, 'Tesseract-OCR'), localAppData && join(localAppData, 'Programs', 'Tesseract-OCR')]) {
      if (dir) dirs.push(dir)
    }
    for (const name of names) {
      for (const dir of dirs) {
        const candidate = join(dir, name)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return null
}

/**
 * Do not promise OCR until an engine that can actually run is present: a local
 * tesseract binary WITH the needed language pack, or an image-capable route.
 */
export async function ocrReadiness(cfg = {}, route = null) {
  const binary = findLocalOcrBinary()
  const wanted = String(cfg.ocrLanguages ?? 'chi_sim+eng').split('+').map((item) => item.trim()).filter(Boolean)
  let langs = []
  let langProbeError = null
  if (binary) {
    try {
      const { stdout, stderr } = await run(binary, ['--list-langs'], { timeoutMs: 10_000, allowNonZero: true })
      const listed = `${stdout}\n${stderr}`.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('List of'))
      langs = listed
      langProbeError = null
    } catch (error) {
      langProbeError = error.message
    }
  }
  const missingLangs = wanted.filter((lang) => langs.length > 0 && !langs.includes(lang))
  const localReady = Boolean(binary) && (!langs.length ? !langProbeError : missingLangs.length === 0)
  const resolved = route ? resolveVisionRoute({ cfg, route }) : null
  const visionReady = Boolean(resolved)
  const requested = String(cfg.ocrEngine || 'auto').toLowerCase()
  let engine = null
  if (requested === 'local' || requested === 'tesseract') engine = localReady ? 'tesseract' : null
  else if (requested === 'vision') engine = visionReady ? 'vision' : null
  else engine = localReady ? 'tesseract' : visionReady ? 'vision' : null
  const localNote = localReady
    ? `tesseract ready (${langs.length ? langs.slice(0, 6).join(', ') : wanted.join(', ')})`
    : !binary
      ? 'tesseract is not installed (no binary on PATH or in Program Files)'
      : langProbeError
        ? `tesseract exists but its language packs could not be checked: ${langProbeError}`
        : `tesseract is missing language pack(s): ${missingLangs.join(', ')} (installed: ${langs.join(', ') || 'none'})`
  const visionNote = visionReady ? 'vision OCR route ready' : visionRouteProblem({ cfg, route })
  return {
    ready: Boolean(engine),
    engine,
    local: { available: localReady, binary: binary ?? null, languages: langs, missingLanguages: missingLangs, note: localNote },
    vision: { available: visionReady, route: resolved ? `${resolved.provider}/${resolved.model}` : null, note: visionNote },
    note: requested === 'local' || requested === 'tesseract'
      ? localNote
      : requested === 'vision'
        ? visionNote
        : engine ? `OCR ready: ${engine === 'tesseract' ? localNote : visionNote}` : `OCR is not runnable: ${localNote}; ${visionNote}`,
  }
}

/**
 * Run a local tesseract over extracted subtitle-band crops.
 * Returns null when no local engine is installed, so the caller can fall back.
 */
async function localOcr(ff, mediaFile, times, outDir, { signal, languages, log = () => {}, intervalSec = 2 }) {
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
      if (text) cues.push({ from: frame.time, to: frame.time + intervalSec, text })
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
export async function transcribeHardSubs({ ctx, cfg = {}, ff, mediaFile, durationSec, outDir, route = null, signal, log = () => {}, fps, maxFrames, engine, range = null }) {
  const started = Date.now()
  const wantedEngine = String(engine ?? cfg.ocrEngine ?? 'auto').toLowerCase()
  if (!ff?.available) {
    const error = new Error('ffmpeg is required to sample frames for OCR')
    error.code = 'E_FFMPEG_MISSING'
    throw error
  }
  const spanStart = Math.max(0, Number(range?.start ?? 0) || 0)
  const spanEnd = Math.min(Number(durationSec) || 0, Number(range?.end ?? durationSec) || Number(durationSec) || 0)
  const span = Math.max(0, spanEnd - spanStart)
  const fpsUsed = Number(fps) || Number(cfg.ocrFps) || DEFAULT_OCR_FPS
  // A caption read off a frame stays on screen until the next sampled frame:
  // the cue length follows the sampling interval instead of a fixed 2s.
  const intervalSec = Math.min(10, Math.max(0.2, 1 / fpsUsed))
  const times = ocrSampleTimes(span, {
    fps: fpsUsed,
    maxFrames: Math.max(1, Math.min(MAX_OCR_FRAMES, Number(maxFrames) || Number(cfg.maxOcrFrames) || MAX_OCR_FRAMES)),
  }).map((time) => Math.min(spanEnd - 0.05, time + spanStart))
  if (!times.length) {
    return { cues: [], engine: 'none', note: 'the video duration is unknown, so no frames could be sampled for OCR', frames: 0, elapsedMs: 0, sheetPath: null }
  }

  if (wantedEngine === 'local' || wantedEngine === 'tesseract' || wantedEngine === 'auto') {
    const local = await localOcr(ff, mediaFile, times, outDir, { signal, languages: cfg.ocrLanguages, log, intervalSec })
    // In auto mode a local run that read nothing (missing language pack, blank
    // band) still falls through to the vision model; an explicit local request
    // keeps the honest "tesseract ran and found nothing" answer.
    if (local && (local.length > 0 || wantedEngine !== 'auto')) {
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

  // Subtitle-band strips are wide and short: tile them one per row at full
  // width (8 per sheet). The old 4x4 sheet shrank a 1280px strip into a
  // 320x240 cell, which made Chinese captions unreadable. Long ranges are
  // split across several sheets instead of one unreadable wall.
  const sheetPaths = []
  const allCues = []
  const notes = []
  const rawReplies = []
  let lastError = null
  const batchSize = 8
  for (let offset = 0; offset < frames.length; offset += batchSize) {
    if (signal?.aborted) {
      const error = new Error('OCR was cancelled')
      error.code = 'E_ABORTED'
      throw error
    }
    const group = frames.slice(offset, offset + batchSize)
    let sheet
    try {
      sheet = await buildGrid(ff, group, {
        outDir: join(outDir, 'ocr-sheets'),
        columns: 1,
        cellWidth: 1280,
        cellHeight: 184,
        labelFontSize: 24,
        signal,
        labelWith: (frame) => formatStamp(frame.time),
      })
    } catch (error) {
      lastError = error
      notes.push(`OCR sheet ${Math.floor(offset / batchSize) + 1} could not be built: ${error.message}`)
      continue
    }
    sheetPaths.push(sheet.path)
    let attachment = null
    try {
      const data = await readFile(sheet.path)
      const sheetIndex = sheetPaths.length
      attachment = await ctx.attachments.saveImage({ data, mediaType: 'image/jpeg', name: sheetIndex === 1 ? 'ocr-sheet.jpg' : `ocr-sheet-${sheetIndex}.jpg` })
    } catch (error) {
      lastError = error
      notes.push(`OCR sheet ${sheetPaths.length} could not be attached: ${error.message}`)
      continue
    }
    const prompt = OCR_PROMPT.replace('%COUNT%', String(group.length))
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
      lastError = error
      notes.push(`OCR vision batch ${sheetPaths.length} failed: ${error.message}`)
      continue
    }
    rawReplies.push(reply.text)
    const parsed = parseOcrReply(reply.text)
    if (!parsed.length) {
      notes.push(
        `OCR batch ${sheetPaths.length} returned no text (${reply.text.trim() ? 'unparseable reply' : `empty reply; finish: ${reply.finishReason ?? 'unknown'}`})`,
      )
    }
    allCues.push(...parsed)
  }
  const cues = dedupeOcrCues(allCues)
  return {
    cues,
    engine: 'vision',
    note: cues.length
      ? notes.length ? `partial OCR coverage: ${notes.join('; ')}` : null
      : notes.join('; ') || 'the OCR model returned no usable subtitle lines',
    frames: frames.length,
    elapsedMs: Date.now() - started,
    sheetPath: sheetPaths[0] ?? null,
    sheetPaths,
    errorCode: lastError?.code ?? (lastError ? 'E_OCR_BATCH' : null),
    rawReply: cues.length ? undefined : rawReplies.join('\n---\n').slice(0, 2_000),
  }
}
function formatStamp(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * Cache-key component covering every OCR setting that changes the words:
 * switching engine, sampling rate, frame cap or language pack must not hand
 * back the previous run's transcript.
 */
export function ocrCacheVariant(cfg = {}, engine = null) {
  const parts = [
    String(engine ?? cfg.ocrEngine ?? 'auto').toLowerCase(),
    String(cfg.ocrFps ?? ''),
    String(cfg.maxOcrFrames ?? ''),
    String(cfg.ocrLanguages ?? ''),
  ]
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 8)
}

function ocrCachePath(outDir, range, variant) {
  const key = transcriptRangeKey(range)
  const suffix = variant ? `-${variant}` : ''
  return join(outDir, 'transcript', key ? `ocr-${key}${suffix}.json` : `ocr${suffix}.json`)
}

/** Persist an OCR transcript next to the ASR one so both are reusable. */
export async function writeOcrTranscript(outDir, cues, meta = {}, range = null, variant = null) {
  const dir = join(outDir, 'transcript')
  await mkdir(dir, { recursive: true })
  const file = ocrCachePath(outDir, range, variant)
  await writeFile(file, JSON.stringify({ ...meta, cues }, null, 2), 'utf8')
  return file
}

/** Cheap check: did a previous run already leave an OCR transcript? */
export async function readCachedOcr(outDir, range = null, variant = null) {
  try {
    const file = ocrCachePath(outDir, range, variant)
    const info = await stat(file)
    if (info.size < 20) return null
    const payload = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(payload?.cues) ? payload : null
  } catch {
    return null
  }
}
