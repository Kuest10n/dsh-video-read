/**
 * dsh-video-read — host-level bundle that gives every DSH agent the ability to
 * "read" a video: acquire media (Bilibili / local file), sample frames at a
 * chosen rate, pair them with timeline subtitles, and return image evidence.
 *
 * Host plugin (not a preset plugin), so it registers plain tools and is visible
 * to every agent preset. The image path requires a routed model that declares
 * image input; text-only models get a metadata/subtitle fallback instead.
 */
import { basename, dirname, join } from 'node:path'
import { mkdir, readFile, readdir, rm, stat as fsStat, unlink, writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'

import { persistJson, resolveSource } from './lib/sources.js'
import { extractEven, extractFrames, extractScene, resolveFfmpeg, run } from './lib/ffmpeg.js'
import { rankEvidence } from './lib/ask.js'
import { captionFrames } from './lib/caption.js'
import { fetchDanmaku } from './lib/danmaku.js'
import { buildSegments, digestNextAction, renderDigestText } from './lib/digest.js'
import { fetchVideoShots, materializeShots, pickShotIndices } from './lib/shots.js'
import { buildStoryboard, renderStoryboardText } from './lib/storyboard.js'
import { buildGrid } from './lib/grid.js'
import { detectBlackEdges } from './lib/edges.js'
import { detectBurnedSubtitles } from './lib/burned.js'
import { autoPruneCache, cacheStatus, pruneCache } from './lib/cache.js'
import { finishRun, readLatestRun, readRunLog, readSettings, runDiagnostics, runStatusNote, startRun, updateRun } from './lib/progress.js'
import { mountPanel, invalidateWorkspaceCacheMemo } from './lib/panel.js'
import { asrEngines, asrModelChoices, asrModelStatus, asrReadiness, downloadAsrModel, renderTranscriptText, transcribeWithEngine } from './lib/asr.js'
import { buildClipArgs, clipExtension, parseChapters, renderSrt, renderVtt } from './lib/export.js'
import { dedupeOcrCues, ocrCacheVariant, ocrReadiness, readCachedOcr, transcribeHardSubs, writeOcrTranscript } from './lib/ocr.js'
import { transcriptRangeKey } from './lib/transcript.js'
import { assessTranscript, renderQualityHeader } from './lib/confidence.js'
import { resolveVisionRoute } from './lib/vision.js'
import {
  clampRange,
  computeCoverage,
  formatClock,
  formatTimeline,
  frameCaption,
  nearestCue,
  planSampleTimes,
} from './lib/frames.js'

export const name = 'dsh-video-read'
export const inject = ['tools', 'fs', 'attachments', 'workingDirectory', 'llm']

const DEFAULT_CONFIG = {
  autoDownloadFfmpeg: true,
  autoDownloadYtdlp: true,
  ffmpegPath: '',
  cacheDir: '',
  cookieFile: '',
  quality: 3,
  // Bilibili qn (16=360p, 32=480p, 64=720p); separate from JPEG qscale above.
  bilibiliQuality: 64,
  maxFrames: 16,
  imageWidth: 1280,
  sceneThreshold: 0.3,
  maxTimelineCues: 300,
  keepSource: true,
  // Safety / performance budgets.
  maxAttachImages: 20,
  frameConcurrency: 0,
  maxVideoMinutes: 180,
  maxMediaBytes: 1_200_000_000,
  cacheTtlDays: 14,
  // 0 disables the capacity rule; otherwise the oldest source directories are
  // dropped until the cache fits again (TTL is applied first).
  cacheMaxBytes: 2_147_483_648,
  // Tool surface: 'reader' = the three tools a reader actually needs
  // (video_read / video_probe / video_cache); 'full' = all 12 power tools.
  toolSurface: 'reader',
  // video_read transcribes automatically when the video has no official
  // subtitle track; false keeps it frames-only.
  readAutoTranscribe: true,
  // Coverage warning threshold: an average gap above this many seconds marks
  // the frame sample as a spot check rather than a watch-through.
  coverageMaxGapSec: 30,
  pruneArtifacts: true,
  // M1.5 / M2: text evidence, captions and keyframe sprites.
  digestSegmentSeconds: 120,
  maxDigestSegments: 12,
  maxShots: 8,
  captionProvider: '',
  captionModel: '',
  captionMaxTokens: 400,
  maxCaptionFrames: 8,
  captionConcurrency: 3,
  ytdlpPath: '',
  // Text channels (0.6): local ASR and hard-subtitle OCR.
  asrEnabled: true,
  // auto = shared SenseVoice (dsh-voice-mode) when present, else whisper.cpp.
  asrEngine: 'auto',
  // '' = pick the best model already on disk, else download `small`.
  asrModel: '',
  asrLanguage: 'auto',
  asrThreads: 4,
  asrTranslate: false,
  // Silero VAD before ASR (fewer hallucinations on silence) and a decoder
  // prompt that coaxes punctuated Chinese out of whisper.cpp.
  asrVad: true,
  asrPrompt: '',
  // video_clip safety budget.
  clipMaxSeconds: 600,
  ocrEnabled: true,
  // auto = local tesseract when installed, else the vision model.
  ocrEngine: 'auto',
  ocrFps: 0.5,
  maxOcrFrames: 24,
  ocrLanguages: 'chi_sim+eng',
  // Prefer a newer system ffmpeg over the pinned 4.1.0 bundle.
  preferSystemFfmpeg: true,
  // Contact sheet ("grid") mode: one image for the whole sample.
  gridCellWidth: 320,
  gridCellHeight: 240,
  // Edge handling: skip leading/trailing black frames automatically and burn
  // the timestamp onto each contact-sheet cell so story order is unambiguous.
  skipBlackEdges: 'auto',
  trimHead: 0,
  trimTail: 0,
  burnTimestamps: true,
  // Probe-level hint: look for bright sharp strokes in the lower subtitle band
  // of a local/cached video before recommending ASR vs OCR.
  burnedHint: true,
  // Short readable lines instead of 4x4 contact sheets for vision OCR.
  ocrBatchSize: 8,
}

const text = (value) => ({ type: 'text', text: value })
const image = (attachment) => ({ type: 'image', attachment })

function jsonText(value) {
  return JSON.stringify(value, null, 2)
}

const MODES = new Set(['even', 'times', 'scene', 'grid'])
const MAX_TIMES = 4096

/**
 * Coerce a tri-state boolean coming from tool args, a persisted settings file,
 * or a bundle patch. A settings file edited by hand can contain the strings
 * "true"/"false"; those must not be treated as truthy by accident.
 * @param {unknown} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function flag(value, fallback) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true') return true
    if (normalized === 'false') return false
  }
  return fallback
}

function boundedNumber(value, fallback, min, max) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback
}

function boundedRange(args, durationSec) {
  const duration = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 ? Number(durationSec) : 0
  const start = Math.min(duration, Math.max(0, boundedNumber(args?.start, 0, 0, duration || Number.MAX_SAFE_INTEGER)))
  // A start at or past the end used to clamp into an empty 0-second window
  // that later looked like a valid (but empty) range; refuse it by name.
  if (duration && start >= duration) {
    throw new Error(`start (${formatClock(start)}) is at or past the end of the video (${formatClock(duration)})`)
  }
  const end = duration
    ? Math.min(duration, Math.max(start + 0.5, boundedNumber(args?.end, duration, 0, duration)))
    : Math.max(start + 0.5, boundedNumber(args?.end, start + 0.5, 0, Number.MAX_SAFE_INTEGER))
  return { start, end }
}

/** One schema description for every tool that takes a `source`. */
const SOURCE_DESC = 'Bilibili or YouTube page URL, a direct video media URL (.mp4/.webm/...), or a local video file path.'

/** Shared `source` validation: every tool needs the same trimmed, non-empty value. */
function requireSource(args) {
  const source = String(args?.source ?? '').trim()
  if (!source) throw new Error('source is required')
  return source
}

/**
 * Validate and normalize tool arguments before any IO (download, ffmpeg, disk).
 * Rejects impossible modes and bounds numeric inputs so a hostile or confused
 * caller cannot trigger unbounded work.
 */
function normalizeParams(raw) {
  const params = { ...(raw ?? {}) }
  const mode = params.mode === undefined ? 'even' : String(params.mode)
  if (!MODES.has(mode)) throw new Error(`mode must be one of "even", "times", "scene", "grid" (got "${mode}")`)
  const fpsInput = params.fps === undefined ? 1 : Number(params.fps)
  if (!Number.isFinite(fpsInput) || fpsInput <= 0 || fpsInput > 60) {
    throw new Error(`fps must be a finite number greater than 0 and at most 60; got ${JSON.stringify(params.fps)}`)
  }
  const fps = fpsInput
  const maxInput = params.max_frames === undefined ? undefined : Number(params.max_frames)
  if (maxInput !== undefined && (!Number.isInteger(maxInput) || maxInput < 1 || maxInput > 32)) {
    throw new Error(`max_frames must be an integer from 1 to 32; got ${JSON.stringify(params.max_frames)}`)
  }
  const maxFrames = maxInput
  const startInput = params.start === undefined ? undefined : Number(params.start)
  const endInput = params.end === undefined ? undefined : Number(params.end)
  let times
  if (params.times !== undefined) {
    if (!Array.isArray(params.times)) throw new Error('times must be an array of seconds')
    if (params.times.length > MAX_TIMES) throw new Error(`times has too many entries (max ${MAX_TIMES})`)
    times = params.times
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value >= 0)
  }
  return {
    mode,
    fps,
    max_frames: maxFrames,
    start: Number.isFinite(startInput) ? Math.max(0, startInput) : undefined,
    end: Number.isFinite(endInput) ? Math.max(0, endInput) : undefined,
    times,
    include_timeline: params.include_timeline !== false,
    include_danmaku: params.include_danmaku === true,
    captions: ['auto', 'always', 'never'].includes(String(params.captions)) ? String(params.captions) : 'auto',
    skip_black_edges: ['auto', 'always', 'never'].includes(String(params.skip_black_edges))
      ? String(params.skip_black_edges)
      : undefined,
    trim_head: Number.isFinite(Number(params.trim_head)) && Number(params.trim_head) > 0 ? Number(params.trim_head) : undefined,
    trim_tail: Number.isFinite(Number(params.trim_tail)) && Number(params.trim_tail) > 0 ? Number(params.trim_tail) : undefined,
    burn_timestamps: typeof params.burn_timestamps === 'boolean' ? params.burn_timestamps : undefined,
  }
}

/** Frame extraction workers: explicit config wins, otherwise scale to the CPU count. */
function frameConcurrency(cfg) {
  const configured = Number(cfg.frameConcurrency)
  if (Number.isFinite(configured) && configured > 0) return Math.max(1, Math.min(8, Math.round(configured)))
  return Math.max(2, Math.min(5, (cpus()?.length ?? 2) - 1))
}

function sessionCwd(ctx, exec) {
  const session = exec?.agent?.session
  if (session) {
    try {
      const dir = ctx.workingDirectory.get(session)
      if (typeof dir === 'string' && dir) return dir
    } catch {}
  }
  return process.cwd()
}

async function imageRoute(ctx, exec) {
  const session = exec?.agent?.session
  let routed = null
  try {
    routed = session?.requestHeader?.()?.config ?? null
  } catch {}
  const provider = routed?.provider ?? exec?.agent?.options?.provider
  const model = routed?.model ?? exec?.agent?.options?.model
  if (!provider || !model) return { capable: false, reason: 'no routed provider/model is attached to this call' }
  try {
    const llm = ctx.get('llm')
    if (!llm?.resolveModelInfo) {
      return { capable: false, reason: 'the llm service is unavailable, so image input cannot be verified' }
    }
    const info = await llm.resolveModelInfo(provider, model, exec?.signal)
    const declaredInputs = Array.isArray(info?.inputModalities) ? info.inputModalities : []
    const capable = declaredInputs.includes('image')
    return {
      capable,
      provider,
      model,
      declaredInputs,
      videoDeclared: declaredInputs.includes('video'),
      reason: capable ? null : `the routed model ${provider}/${model} does not declare image input`,
    }
  } catch (error) {
    return { capable: false, provider, model, reason: `could not resolve model capabilities: ${error.message}` }
  }
}

function publicSource(meta) {
  return {
    kind: meta.kind,
    input: meta.input,
    title: meta.title,
    durationSec: meta.durationSec,
    durationLabel: formatClock(meta.durationSec),
    width: meta.width ?? null,
    height: meta.height ?? null,
    hasAudio: meta.hasAudio ?? null,
    sizeBytes: meta.sizeBytes ?? null,
    webpageUrl: meta.webpageUrl ?? null,
    bvid: meta.bvid ?? null,
    owner: meta.owner ?? null,
    artifactsDir: meta.artifactsDir,
    mediaFile: meta.filePath ?? null,
  }
}

/**
 * Merge note lists without repeating the same sentence.
 *
 * Several tools built their result as `[...meta.notes, ...extra.notes]` where
 * extra already contained meta.notes, so every note printed twice.
 */
function dedupeNotes(...lists) {
  const seen = new Set()
  const out = []
  for (const list of lists) {
    for (const note of Array.isArray(list) ? list : []) {
      const text = String(note ?? '').trim()
      if (!text || seen.has(text)) continue
      seen.add(text)
      out.push(text)
    }
  }
  return out
}

function subtitleValue(meta) {
  const cues = Array.isArray(meta.subtitles?.cues) ? meta.subtitles.cues : []
  const status = meta.subtitles?.status ?? (cues.length ? 'ok' : meta.subtitles?.reason ? 'unavailable' : 'unknown')
  const source = meta.subtitles?.source ?? (meta.kind === 'bilibili' ? 'bilibili-subtitle-api' : 'sidecar-file')
  // `note` is a promise to the model: it explains WHY there is no text. A null
  // here used to read as "this video truly has no subtitles" even when the
  // request never left the process, so every branch now produces a sentence.
  const note =
    meta.subtitles?.note ??
    (cues.length
      ? `${cues.length} subtitle cue(s) from ${source}`
      : status === 'unavailable'
        ? `subtitles are unavailable from ${source}`
        : 'no subtitle track was found')
  return {
    // Never guess the origin: a Bilibili video whose subtitle call failed is not
    // served by 'bilibili-subtitle-api', it simply has no text yet.
    source,
    status,
    reason: meta.subtitles?.reason ?? (cues.length ? null : 'no-subs'),
    languages: meta.subtitles?.languages ?? [],
    count: cues.length,
    note,
  }
}

function baseValue(meta, extra) {
  return {
    ok: true,
    source: publicSource(meta),
    subtitle: subtitleValue(meta),
    notes: dedupeNotes(meta.notes, extra.notes),
    ...(extra.value ?? {}),
  }
}

function originLabel(source) {
  if (source.kind === 'bilibili') return `bilibili ${source.webpageUrl ?? ''}`
  if (source.kind === 'direct') return `direct URL ${source.webpageUrl ?? ''}`
  if (source.kind === 'youtube' || source.kind === 'yt-dlp') return `yt-dlp ${source.webpageUrl ?? ''}`
  if (kindIsLocal(source.kind)) return 'local file'
  return `${source.kind ?? 'unknown'} ${source.webpageUrl ?? ''}`.trim()
}

function kindIsLocal(kind) {
  return kind === 'local' || !kind
}

function summaryText(value) {
  const source = value.source
  const sampling = value.sampling
  const lines = [
    `Video: ${source.title}`,
    `Origin: ${originLabel(source)} · ${source.durationLabel} · ${source.width ?? '?'}x${source.height ?? '?'} · audio=${source.hasAudio === null ? 'unknown' : source.hasAudio}`,
  ]
  if (sampling) {
    lines.push(
      `Sampling: ${sampling.captured} frame(s), mode=${sampling.mode}, requested fps=${sampling.requestedFps ?? 'n/a'}, range=[${formatClock(sampling.range.start)}, ${formatClock(sampling.range.end)}]`,
    )
  }
  if (value.coverage) {
    const c = value.coverage
    lines.push(
      `Frame coverage: ${c.frames} frame(s) over ${formatClock(c.spanStartSec)}–${formatClock(c.spanEndSec)} — average gap ${Math.round(c.avgGapSec)}s, largest ${Math.round(c.maxGapSec)}s (${c.level})`,
    )
    if (c.warning) lines.push(`Coverage warning: ${c.warning}`)
  }
  lines.push(`Frames on disk: ${value.framesDir ?? value.source.artifactsDir}`)
  lines.push(`Subtitles: ${value.subtitle.count} cue(s)${value.subtitle.languages?.length ? ` (${value.subtitle.languages.join(', ')})` : ''}`)
  if (value.reader) {
    lines.push(`Reader text: ${value.reader.textSource ?? 'none'}${value.reader.autoTranscribed ? ' (auto-transcribed)' : ''} · status=${value.reader.status ?? 'unknown'}${value.reader.partial ? ' · PARTIAL RESULT' : ''}`)
    if (value.reader.chapters?.length) {
      lines.push(
        `Chapters (extractive): ${value.reader.chapters.map((chapter) => `${chapter.start}–${chapter.end} ${chapter.title}`).join(' | ')}`,
      )
    }
    const qualityHeader = value.reader.transcriptQuality ? renderQualityHeader(value.reader.transcriptQuality) : ''
    if (qualityHeader) lines.push(qualityHeader)
    if (value.reader.note) lines.push(`Reader note: ${value.reader.note}`)
  }
  if (value.notes?.length) lines.push(`Notes: ${value.notes.join(' | ')}`)
  return lines.join('\n')
}

/**
 * Render video_transcript's result. An empty transcript must never render as
 * an empty string (which the host shows as "(no output)"): failures and
 * out-of-range requests explain themselves in text.
 */
function transcriptResultText(value) {
  const body = typeof value.transcriptText === 'string' ? value.transcriptText.trim() : ''
  if (body) return body
  const notes = Array.isArray(value.notes) && value.notes.length ? `\nNotes: ${value.notes.join(' | ')}` : ''
  if (value.error) {
    const lines = [`Error ${value.error.code}: ${value.error.message}`]
    if (value.error.hint) lines.push(`Underlying: ${value.error.hint}`)
    const stages = Array.isArray(value.progress?.stages)
      ? value.progress.stages.map((entry) => entry.stage).filter(Boolean)
      : []
    if (value.progress?.runId) {
      lines.push(
        `Run: ${value.progress.runId} · ${Number(value.progress.elapsedMs ?? 0)}ms` +
          `${stages.length ? ` · stages: ${stages.join(' -> ')}` : ''}`,
      )
    }
    if (value.timeoutMs !== undefined) lines.push(`Timeout budget: ${value.timeoutMs}ms${value.timedOut ? ' (expired)' : ''}`)
    return `${lines.join('\n')}${notes}`
  }
  if (value.chosen) {
    const total = Array.isArray(value.channels)
      ? value.channels.reduce((sum, channel) => sum + Number(channel.count ?? 0), 0)
      : 0
    return (
      `No cues overlap ${formatClock(value.range.start)}-${formatClock(value.range.end)}; recovered ${value.chosen} text with ${total} cue(s) outside that range.\n` +
      `Transcript file: ${value.transcriptPath ?? 'n/a'}\n` +
      `Widen the range, or omit start/end to read the whole transcript.${notes}`
    )
  }
  return summaryText(value)
}

function frameBlocks(value, options = {}) {
  const blocks = [text(summaryText(value))]
  const frames = Array.isArray(value.frames) ? value.frames : []
  const hasCaptions = frames.some((frame) => typeof frame?.caption === 'string' && frame.caption.trim())
  if (value.textOnlyFallback) {
    const guidance = hasCaptions
      ? 'Use the per-frame captions below as second-hand visual evidence; cite their timestamps and say they came from the caption model, not from this model directly seeing the image.'
      : 'Answer only from timeline/metadata evidence and tell the user a text-only route cannot visually inspect frames.'
    blocks.push(
      text(
        `Image input is unavailable (${value.textOnlyFallbackReason}). ` +
          'Frames were captured to disk and the manifest has their paths, but they were not attached here. ' +
          guidance,
      ),
    )
  }
  const grid = value.grid && value.grid.attachment && options.includeImages !== false ? value.grid : null
  if (grid) {
    blocks.push(
      text(
        `Contact sheet: ${grid.cols}x${grid.rows} cells cover ${frames.length} sampled frame(s) in one image ` +
          `(${grid.path}); the index below is row-major, so cell 1 is top-left and cell ${grid.cells} is the last used cell.`,
      ),
    )
  }
  for (const frame of frames) {
    const caption = frame.subtitle ? frameCaption({ text: frame.subtitle }) : ''
    const visual = frame.caption ? ` | caption: ${frame.caption}` : ''
    const problem = frame.error ? ` (capture failed: ${frame.error})` : frame.attachError ? ` (image attach failed: ${frame.attachError})` : ''
    const prefix = grid ? `[cell ${frame.index}/${frames.length}]` : `[frame ${frame.index}/${frames.length}]`
    blocks.push(text(`${prefix} t=${formatClock(frame.time)}${caption}${visual}${problem} · ${frame.path}`))
    if (!grid && frame.attachment && options.includeImages !== false) blocks.push(image(frame.attachment))
  }
  if (grid) blocks.push(image(grid.attachment))
  if (Array.isArray(value.danmaku?.lines) && value.danmaku.lines.length) {
    blocks.push(text(`Danmaku (${value.danmaku.count} line(s)):\n${value.danmaku.lines.join('\n')}`))
  }
  if (Array.isArray(value.timeline?.lines) && value.timeline.lines.length) {
    const timeline = value.timeline
    // Separate "thinned for coverage" from "cut off at the end": the model must
    // know whether later speech exists in the evidence set.
    let label = 'Timeline subtitles'
    if (timeline.truncated) {
      label += ` (thinned x${timeline.stride ?? 1} from ${timeline.total}` +
        `${timeline.coversUntil ? `, covers up to ${formatClock(timeline.coversUntil)}` : ''})`
    }
    blocks.push(text(`${label}:\n${timeline.lines.join('\n')}`))
  }
  return blocks
}

async function attachFrames(ctx, frames, { maxImages = 20, concurrency = 3 } = {}) {
  const attached = new Array(frames.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, frames.length)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= frames.length) return
      const frame = frames[index]
      if (!frame.path) {
        attached[index] = { ...frame, attachment: null }
        continue
      }
      // Context protection: never attach more images than configured, even if the
      // caller asked for the 32-frame hard maximum.
      if (maxImages > 0 && frame.index > maxImages) {
        attached[index] = { ...frame, attachment: null, skipped: 'image attachment budget reached' }
        continue
      }
      try {
        const data = await readFile(frame.path)
        const ref = await ctx.attachments.saveImage({
          data,
          mediaType: 'image/jpeg',
          name: basename(frame.path),
        })
        attached[index] = { ...frame, attachment: ref }
      } catch (error) {
        attached[index] = { ...frame, attachment: null, attachError: error.message }
      }
    }
  })
  await Promise.all(workers)
  return attached
}

const MAX_RUNS_PER_ARTIFACT = 10

/** Keep only the newest N frame runs per artifact directory. */
async function pruneRuns(framesRoot, keep) {
  try {
    const entries = await readdir(framesRoot, { withFileTypes: true })
    const dirs = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(framesRoot, entry.name)
      try {
        dirs.push({ full, at: (await fsStat(full)).mtimeMs })
      } catch {}
    }
    dirs.sort((a, b) => b.at - a.at)
    for (const stale of dirs.slice(keep)) await rm(stale.full, { recursive: true, force: true })
  } catch {}
}

/**
 * Run one capture and mirror its lifecycle into the run-progress record the Web
 * panel polls (start → phases → finish/error). Progress is best effort and must
 * not fail the video call, but persistence failures are surfaced in the result.
 */
async function capture(options) {
  const progress = startRun({
    cfg: options.cfg,
    source: options.source,
    mode: options.mode ?? options.params?.mode ?? 'even',
    maxFrames: options.maxFrames ?? options.params?.max_frames,
  })
  try {
    const value = await captureInner({ ...options, progress, onEvent: runtimeReporter(progress) })
    finishRun(progress, {
      ok: true,
      partial: value?.reader?.partial === true,
      frames: value?.sampling?.captured ?? value?.frames?.length ?? 0,
      artifactsDir: value?.artifactsDir ?? null,
    })
    return attachRunDiagnostics(value, progress)
  } catch (error) {
    finishRun(progress, { ok: false, error })
    throw error
  }
}

function attachRunDiagnostics(value, progress) {
  const diagnostics = runDiagnostics(progress)
  if (!diagnostics.warnings.length) return value
  return {
    ...value,
    runDiagnostics: diagnostics,
    notes: [...(Array.isArray(value?.notes) ? value.notes : []), ...diagnostics.warnings],
  }
}

/** Map runtime bootstrap events (first-use ffmpeg/yt-dlp download) to a phase. */
function runtimeReporter(progress) {
  return (event) => {
    if (event?.type === 'runtime') updateRun(progress, 'runtime', { detail: event.detail ?? null })
  }
}

async function captureInner(options) {
  const { ctx, cfg, exec, source, params } = options
  const cwd = sessionCwd(ctx, exec)
  const notes = []
  const log = () => {}
  const wantsImages = options.includeImages !== false
  // Gate the route BEFORE any download: a text-only model must not wait minutes
  // for image evidence it will never receive.
  const route = await imageRoute(ctx, exec)
  if (!route.capable) notes.push(`no image evidence attached: ${route.reason}`)
  // C1 visual bridge: when the routed model cannot see images but a caption
  // model is configured, frames are captioned for text-only readers.
  const captionsMode = options.captions === undefined ? 'auto' : String(options.captions)
  const captionProvider = String(cfg.captionProvider ?? '').trim()
  const captionModel = String(cfg.captionModel ?? '').trim()
  const captionRouteAvailable = Boolean(captionProvider && captionModel)
  const captionRoute = captionRouteAvailable ? `${captionProvider}/${captionModel}` : null
  const wantsCaptions = captionsMode === 'always'
    ? (route.capable || captionRouteAvailable)
    : (captionsMode === 'auto' && !route.capable && captionRouteAvailable)
  if (captionsMode === 'always' && !route.capable && !captionRouteAvailable) {
    notes.push('no image-capable caption route is configured, so no visual description was produced (select a model in the Video Reader settings panel, or use an image-capable route)')
  }

  updateRun(options.progress, 'downloading')
  const meta = await resolveSource({
    ctx,
    cfg,
    cwd,
    signal: exec?.signal,
    download: true,
    source,
    log,
    onEvent: options.onEvent,
  })
  updateRun(options.progress, 'probing', {
    detail: `${meta.kind}${meta.durationLabel ? ` · ${meta.durationLabel}` : ''}`,
    artifactsDir: meta.artifactsDir ?? null,
    title: meta.title ?? null,
  })
  const ff = meta.ffmpeg ?? (await resolveFfmpeg(cfg, { signal: exec?.signal }))
  if (!ff?.available) {
    const error = new Error(
      `ffmpeg is unavailable, so frame extraction cannot run. ${ff?.note ?? ''} ` +
        'Set the plugin option ffmpegPath, install ffmpeg on PATH, or allow autoDownloadFfmpeg.',
    )
    error.code = 'E_FFMPEG_MISSING'
    throw error
  }
  if (!meta.filePath) throw new Error('media acquisition did not produce a local file')
  if (!meta.durationSec || !Number.isFinite(meta.durationSec)) {
    throw new Error('could not determine the video duration; the media may be corrupt or unsupported')
  }

  const range = clampRange(meta.durationSec, params.start, params.end)
  notes.push(...(range.notes ?? []))
  // Head/tail handling: explicit trim bounds first, then black-edge detection
  // (which analyses only ~3s at each end, never the whole video). `times` mode
  // is explicit by definition and is never auto-trimmed.
  const requestedMode = params.mode ?? 'even'
  const trimHead = Math.max(0, Number(params.trim_head ?? cfg.trimHead) || 0)
  const trimTail = Math.max(0, Number(params.trim_tail ?? cfg.trimTail) || 0)
  if (trimHead > 0) {
    range.start = Math.max(range.start, Math.min(meta.durationSec, trimHead))
    notes.push(`trim_head: sampling starts at ${formatClock(range.start)}`)
  }
  if (trimTail > 0) {
    range.end = Math.min(range.end, Math.max(0, meta.durationSec - trimTail))
    notes.push(`trim_tail: sampling ends at ${formatClock(range.end)}`)
  }
  // Head and tail trims can cross over each other; re-clamp so the range is
  // never inverted (an inverted range used to pass straight into coverage and
  // frame sampling as if it were a valid span).
  if (range.end <= range.start) {
    throw new Error(
      `trim_head (${trimHead}s) and trim_tail (${trimTail}s) leave no video to sample ` +
        `(${formatClock(meta.durationSec)} video becomes ${formatClock(range.start)}–${formatClock(range.end)})`,
    )
  }
  const skipEdges = params.skip_black_edges ?? cfg.skipBlackEdges ?? 'auto'
  let edges = null
  if (skipEdges !== 'never' && requestedMode !== 'times' && range.end - range.start >= 2) {
    try {
      edges = await detectBlackEdges(ff, meta.filePath, { signal: exec?.signal, durationSec: meta.durationSec })
      const start = Math.max(range.start, edges.contentStart)
      const end = Math.min(range.end, edges.contentEnd)
      if (end - start >= 1 && (start > range.start + 0.2 || end < range.end - 0.2)) {
        notes.push(...edges.notes)
        notes.push(
          `auto-skipped black edges: sampling ${formatClock(start)}–${formatClock(end)}` +
            ` (head black ${edges.headBlackSec}s, tail black ${edges.tailBlackSec}s)`,
        )
        range.start = start
        range.end = end
      } else if (edges.headBlackSec > 0.2 || edges.tailBlackSec > 0.2) {
        notes.push(
          `black edges detected (head ${edges.headBlackSec}s / tail ${edges.tailBlackSec}s) but the requested range was kept`,
        )
      }
    } catch (error) {
      notes.push(`black-edge analysis skipped: ${error.message}`)
    }
  }
  const mode = params.mode ?? 'even'
  // Reader auto-text: a talking-head video with no official subtitle track
  // would otherwise come back as a handful of frames and no words. When asked
  // (video_read's default), transcribe the audio for the requested range and
  // use those cues as the timeline.
  let autoCues = null
  let autoText = null
  let readerTextStatus = 'not-requested'
  let readerTextError = null
  if (
    options.autoText === true &&
    !(Array.isArray(meta.subtitles?.cues) && meta.subtitles.cues.length) &&
    meta.hasAudio !== false &&
    cfg.asrEnabled !== false
  ) {
    readerTextStatus = 'running'
    const requestedReaderBudget = Number(cfg.readAutoTranscribeTimeoutMs)
    const readerTimeoutMs = Number.isFinite(requestedReaderBudget) && requestedReaderBudget > 0
      ? Math.max(5_000, Math.min(480_000, Math.round(requestedReaderBudget)))
      : Math.min(480_000, Math.max(120_000, Math.round((Number(meta.durationSec) || 0) * 500) + 60_000))
    const readerDeadlineAt = Date.now() + readerTimeoutMs
    const readerTimeoutController = new AbortController()
    let readerTimedOut = false
    const readerTimeout = setTimeout(() => {
      readerTimedOut = true
      readerTimeoutController.abort(new Error(`timeout_ms=${readerTimeoutMs} exceeded`))
    }, readerTimeoutMs)
    readerTimeout.unref?.()
    const readerSignal = exec?.signal
      ? AbortSignal.any([exec.signal, readerTimeoutController.signal])
      : readerTimeoutController.signal
    try {
      updateRun(options.progress, 'asr', { detail: 'auto-transcribe (no subtitle track)' })
      const asrRange =
        range.end - range.start < meta.durationSec - 1 ? { start: range.start, end: range.end } : null
      const result = await transcribeWithEngine(ff, meta.filePath, {
        cfg,
        engine: cfg.asrEngine || 'auto',
        language: cfg.asrLanguage || 'auto',
        outDir: meta.artifactsDir,
        durationSec: meta.durationSec,
        range: asrRange,
        signal: readerSignal,
        deadlineAt: readerDeadlineAt,
      })
      if (Date.now() >= readerDeadlineAt) {
        const error = new Error(`reader auto-transcription exceeded timeout_ms=${readerTimeoutMs}`)
        error.code = 'E_TRANSCRIPT_TIMEOUT'
        throw error
      }
      if (result?.cues?.length) {
        readerTextStatus = 'ok'
        const assessed = assessTranscript(result.cues, {
          engineId: result.engineId ?? 'whisper',
          model: result.model ?? null,
        })
        autoCues = assessed.cues
        autoText = {
          source: result.engineId === 'sensevoice' ? 'asr:sensevoice' : `asr:whisper-${result.model}`,
          engineId: result.engineId ?? 'whisper',
          model: result.model ?? null,
          cues: assessed.cues.length,
          elapsedMs: result.elapsedMs ?? null,
          quality: assessed.summary,
        }
        notes.push(
          `auto-transcribed ${assessed.cues.length} line(s) with ${autoText.engineId} (no official subtitle track; machine text, not proofread)`,
        )
      } else {
        readerTextStatus = 'empty'
        notes.push('auto-transcription produced no cues; continuing with frames only')
      }
    } catch (error) {
      const timedOut = readerTimedOut || Date.now() >= readerDeadlineAt || error?.code === 'E_TRANSCRIPT_TIMEOUT'
      readerTextStatus = timedOut ? 'timed-out' : error?.name === 'AbortError' || error?.code === 'E_ABORTED' ? 'aborted' : 'failed'
      readerTextError = {
        code: /^[A-Z0-9_]{1,64}$/.test(String(error?.code ?? '')) ? String(error.code) : timedOut ? 'E_TRANSCRIPT_TIMEOUT' : 'E_ASR',
        retryable: readerTextStatus === 'timed-out' || readerTextStatus === 'failed',
        timeoutMs: readerTimeoutMs,
      }
      notes.push(`auto-transcription ${readerTextStatus} (${readerTextError.code}); continuing with frames only`)
    } finally {
      clearTimeout(readerTimeout)
    }
  } else if (options.autoText === true) {
    readerTextStatus = cfg.asrEnabled === false ? 'disabled' : meta.hasAudio === false ? 'no-audio' : 'skipped'
  }
  const isGrid = mode === 'grid'
  // Reader mode picks a frame count from the duration (~1 frame per minute,
  // clamped to the 20-image attach budget) instead of a fixed 8.
  const readerFrames = Math.max(8, Math.min(20, Math.ceil(meta.durationSec / 60)))
  const maxFrames = Math.max(1, Math.min(32, Number(params.max_frames ?? (options.autoText ? readerFrames : cfg.maxFrames ?? 16)) || 16))
  // The reader never asks for 1 fps: it asks for N frames spread over the
  // span, so the reported "requested fps" is that density (not a phantom 1 fps
  // that the cap then contradicts in the notes).
  const spanSec = Math.max(1, (range?.end ?? meta.durationSec ?? 1) - (range?.start ?? 0))
  const readerFps = Math.max(0.001, Number((maxFrames / spanSec).toFixed(4)))
  const requestedFps = mode === 'even' ? Number(params.fps ?? (options.autoText ? readerFps : 1)) : null
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${mode}`
  const framesDir = join(meta.artifactsDir, 'frames', runId)
  const quality = Number(cfg.quality) || 3
  const extractOptions = {
    width: Math.max(320, Math.min(2560, Number(cfg.imageWidth) || 1280)),
    quality,
    concurrency: frameConcurrency(cfg),
    signal: exec?.signal,
  }

  let plan
  let captured
  if (mode === 'scene') {
    // One pass detects the cuts AND saves exactly those frames. Detect a wider
    // candidate set than the caller asked for, then thin it evenly so a long
    // video is represented end-to-end instead of by its first N cuts.
    const candidates = await extractScene(ff, meta.filePath, framesDir, {
      threshold: Number(cfg.sceneThreshold) || 0.3,
      start: range.start,
      end: range.end,
      maxFrames: Math.min(32, maxFrames * 4),
      width: extractOptions.width,
      quality,
      signal: exec?.signal,
    })
    if (!candidates.length) {
      notes.push('no scene change was detected in the requested range; used a frame from the middle of the range instead')
      const middle = Math.round((range.start + (range.end - range.start) / 2) * 10) / 10
      captured = await extractFrames(ff, meta.filePath, [middle], framesDir, extractOptions)
    } else if (candidates.length > maxFrames) {
      const picked = new Set()
      for (let i = 0; i < maxFrames; i += 1) {
        picked.add(Math.round((i * (candidates.length - 1)) / Math.max(1, maxFrames - 1)))
      }
      const kept = [...picked].sort((a, b) => a - b).map((index) => candidates[index])
      for (const frame of candidates) {
        if (!kept.includes(frame) && frame.path) {
          try {
            await unlink(frame.path)
          } catch {}
        }
      }
      notes.push(`scene detection found ${candidates.length} cut(s); kept ${kept.length} spread across the range`)
      captured = kept
    } else {
      notes.push(`scene detection returned ${candidates.length} cut(s) as the frame set`)
      captured = candidates
      // A "single long shot" (a slide deck, a static camera) would otherwise
      // yield one scene covering minutes. Pad the sparse cut list with evenly
      // spaced frames so the storyboard still samples the whole span.
      const span = range.end - range.start
      if (captured.length < 3 && span > 90) {
        const target = Math.min(maxFrames, Math.max(captured.length, Math.ceil(span / 30)))
        const existing = new Set(captured.map((frame) => Math.round(frame.time)))
        const paddedTimes = []
        for (let i = 0; i < target && paddedTimes.length < target - captured.length; i += 1) {
          const time = Math.round((range.start + ((i + 0.5) * span) / target) * 10) / 10
          const rounded = Math.round(time)
          if (existing.has(rounded) || existing.has(rounded - 1) || existing.has(rounded + 1)) continue
          paddedTimes.push(time)
        }
        if (paddedTimes.length) {
          const padded = await extractFrames(ff, meta.filePath, paddedTimes, framesDir, extractOptions)
          const merged = [...captured, ...padded].sort((a, b) => a.time - b.time)
          captured = merged
          notes.push(
            `only ${candidates.length} scene cut(s) in a ${Math.round(span)}s span; padded to ${captured.length} evenly spaced frame(s) so the storyboard covers the whole range`,
          )
        }
      }
    }
    plan = { mode, times: captured.map((frame) => frame.time), notes: [] }
  } else {
    plan = planSampleTimes({
      durationSec: meta.durationSec,
      range,
      mode,
      fps: requestedFps ?? 1,
      maxFrames,
      requestedTimes: params.times,
    })
    notes.push(...plan.notes)
    captured =
      mode === 'times'
        ? await extractFrames(ff, meta.filePath, plan.times, framesDir, extractOptions)
        : await extractEven(ff, meta.filePath, plan.times, framesDir, extractOptions)
  }
  if (!captured.length) throw new Error('no frame could be captured from the requested range')

  const failed = captured.filter((frame) => !frame.path)
  if (failed.length) notes.push(`${failed.length} frame(s) failed to extract`)
  const adjusted = captured.filter((frame) => frame.adjusted)
  if (adjusted.length) {
    notes.push(
      `${adjusted.length} frame(s) were captured slightly earlier than requested because the timestamp sat past the last decodable frame`,
    )
  }
  // Optional disk hygiene: frames + manifest are enough evidence, so the cached
  // Bilibili mezzanine file can be dropped when the user opts out of keepSource.
  if (cfg.keepSource === false && meta.kind === 'bilibili' && meta.filePath) {
    try {
      await unlink(meta.filePath)
      notes.push('cached source video removed (keepSource=false); frames and manifest remain')
    } catch (error) {
      notes.push(`could not remove cached source video: ${error.message}`)
    }
  }

  const officialCues = Array.isArray(meta.subtitles?.cues) ? meta.subtitles.cues : []
  const cues = autoCues ?? officialCues
  const frames = captured.map((frame, index) => {
    const cue = nearestCue(cues, frame.time)
    return {
      index: index + 1,
      time: Number(frame.time.toFixed(3)),
      timeLabel: formatClock(frame.time),
      requestedTime: frame.requestedTime ?? Number(frame.time.toFixed(3)),
      adjusted: Boolean(frame.adjusted),
      path: frame.path ?? null,
      bytes: frame.bytes ?? null,
      subtitle: cue?.text ?? null,
      error: frame.error ?? null,
    }
  })
  updateRun(options.progress, 'frames', { frames: frames.length })

  // DSH's attachment store caps one message at 20 images; going past that only
  // spends token budget on images the request projection then drops.
  const maxAttach = Math.max(1, Math.min(20, Number(cfg.maxAttachImages) || 20))
  const captionsRequested = wantsCaptions && !isGrid
  if (wantsCaptions && isGrid) {
    notes.push('captions are ignored in grid mode; call video_frames with mode="times" for captioned frames')
  }
  const attachBudget = captionsRequested
    ? Math.min(maxAttach, Math.max(1, Math.min(8, Number(cfg.maxCaptionFrames) || 8)))
    : maxAttach
  // Grid mode renders ONE contact-sheet image, so attaching each cell as well
  // would only spend image budget twice; the grid attachment is done later.
  const wantsFrameAttachments = (route.capable || captionsRequested) && wantsImages && !isGrid
  if (wantsFrameAttachments && frames.length > attachBudget) {
    const budgetReason = captionsRequested ? 'caption frame budget' : 'maxAttachImages'
    notes.push(`only the first ${attachBudget} of ${frames.length} frames were attached as images (${budgetReason})`)
  }
  const withAttachments = wantsFrameAttachments
    ? await attachFrames(ctx, frames, { maxImages: attachBudget, concurrency: frameConcurrency(cfg) })
    : frames.map((frame) => ({ ...frame, attachment: null }))
  if (captionsRequested) {
    updateRun(options.progress, 'captions', { frames: withAttachments.length })
    const captioned = await captionFrames({
      ctx,
      cfg,
      frames: withAttachments,
      route,
      signal: exec?.signal,
      maxFrames: Number(cfg.maxCaptionFrames) || 8,
    })
    if (captioned.note) notes.push(captioned.note)
    const byIndex = new Map(captioned.captions.map((entry) => [entry.index, entry.text]))
    for (const frame of withAttachments) {
      if (byIndex.has(frame.index)) frame.caption = byIndex.get(frame.index)
    }
    if (captioned.captions.length) notes.push(`${captioned.captions.length} frame(s) captioned by ${captionRoute || `${route.provider}/${route.model}`}`)
  }

  let grid = null
  if (options.grid === true && withAttachments.length) {
    const burnTimestamps = flag(params.burn_timestamps, flag(cfg.burnTimestamps, true))
    try {
      grid = await buildGrid(ff, withAttachments, {
        outDir: framesDir,
        signal: exec?.signal,
        cellWidth: Math.max(160, Math.min(640, Number(cfg.gridCellWidth) || 320)),
        cellHeight: Math.max(120, Math.min(480, Number(cfg.gridCellHeight) || 240)),
        labels: burnTimestamps ? withAttachments.map((frame) => frame.timeLabel) : [],
      })
      if (route.capable) {
        try {
          const data = await readFile(grid.path)
          grid.attachment = await ctx.attachments.saveImage({ data, mediaType: 'image/jpeg', name: `grid-${runId}.jpg` })
        } catch (error) {
          notes.push(`contact sheet attach failed: ${error.message}`)
        }
      }
      const labelNote = grid.labelsBurned
        ? ' with burned-in timestamps (row-major)'
        : grid.labels
          ? ` with timestamps on ${grid.labels}/${withAttachments.length} cells (row-major)`
          : ''
      notes.push(
        `contact sheet: ${withAttachments.length} frame(s) tiled into one ${grid.cols}x${grid.rows} image` +
          `${labelNote} (${grid.path})`,
      )
      // The grid replaces per-frame images; keep per-frame text (time/subtitle).
      // Only drop them when the contact sheet really attached — otherwise the
      // caller would receive zero images for a failed grid attach.
      if (grid.attachment) {
        for (const frame of withAttachments) if (frame.path) frame.attachment = null
      }
    } catch (error) {
      notes.push(`contact sheet unavailable: ${error.message}`)
      grid = null
    }
  }

  let danmaku = null
  if (options.includeDanmaku && meta.kind === 'bilibili' && meta.cid) {
    try {
      updateRun(options.progress, 'danmaku')
      const fetched = await fetchDanmaku({ cid: meta.cid, signal: exec?.signal })
      const lines = fetched.lines.slice(0, 200).map((line) => `${formatClock(line.time)} ${line.text}`)
      danmaku = { count: fetched.count, lines, note: fetched.note }
      if (fetched.count > lines.length) notes.push(`danmaku timeline truncated to the first ${lines.length} of ${fetched.count} line(s)`)
    } catch (error) {
      notes.push(`danmaku timeline unavailable: ${error.message}`)
    }
  }

  const timeline =
    options.includeTimeline === false
      ? { lines: [], truncated: false, total: cues.length, stride: 1, coversUntilSec: null }
      : formatTimeline(cues, { maxCues: Number(cfg.maxTimelineCues) || 300, maxChars: 24_000 })
  // Honest coverage: what the sampled frames can and cannot support.
  const coverage = computeCoverage({
    times: withAttachments.filter((frame) => frame.path).map((frame) => frame.time),
    spanStart: range.start,
    spanEnd: range.end,
    maxGapSec: Number(cfg.coverageMaxGapSec) > 0 ? Number(cfg.coverageMaxGapSec) : 30,
  })
  // Reader digest: when video_read is the entry point, add an extractive
  // chapter list so the caller gets a ready-made timeline instead of raw
  // frames. Titles are first lines, never invented summaries.
  let reader = null
  if (options.autoText === true) {
    const textSource = autoText
      ? autoText.source
      : cues.length
        ? meta.subtitles?.source ?? 'subtitle'
        : null
    const segmentSeconds = Math.max(30, Math.min(180, Math.ceil((range.end - range.start) / 8)))
    const segments = cues.length
      ? buildSegments({ cues, startSec: range.start, endSec: range.end, segmentSeconds, maxSegments: 8 }).segments
      : []
    reader = {
      status: textSource ? (autoText ? 'ok' : 'subtitles') : readerTextStatus,
      partial: !textSource && readerTextStatus !== 'not-requested',
      error: readerTextError,
      textSource,
      transcriptQuality: autoText?.quality ?? null,
      autoTranscribed: Boolean(autoText),
      chapters: segments.map((segment) => ({
        start: segment.startLabel,
        end: segment.endLabel,
        title: String(segment.lines?.[0] ?? '').slice(0, 80) || '(no words)',
        cues: segment.cueCount,
      })),
      note: textSource
        ? `text from ${textSource}; chapters are extractive (first line of each ~${segmentSeconds}s block), not a summary`
        : `no text track and no ASR cues (textStatus=${readerTextStatus}): this result is visual evidence only`,
    }
  }
  const manifestPath = join(meta.artifactsDir, 'manifest.json')
  const value = baseValue(meta, {
    notes,
    value: {
      ...(reader ? { reader } : {}),
      ...(autoText
        ? {
            subtitle: {
              source: autoText.source,
              status: 'asr',
              reason: null,
              languages: autoText.model ? [autoText.model] : [],
              count: autoText.cues,
              note: `no official subtitle track: ${autoText.cues} machine-transcribed line(s) from ${autoText.engineId} (not proofread)`,
            },
          }
        : {}),
      framesDir,
      manifestPath,
      coverage,
      sampling: {
        mode: plan.mode,
        requestedFps,
        maxFrames,
        range,
        captured: withAttachments.filter((frame) => frame.path).length,
      },
      frames: withAttachments,
      timeline,
      danmaku,
      grid: grid
        ? { path: grid.path, bytes: grid.bytes, cols: grid.cols, rows: grid.rows, cells: grid.cells, attachment: grid.attachment ?? null }
        : null,
      textOnlyFallback: !route.capable && wantsImages,
      textOnlyFallbackReason: route.reason ?? null,
      edges: edges
        ? {
            contentStart: edges.contentStart,
            contentEnd: edges.contentEnd,
            headBlackSec: edges.headBlackSec,
            tailBlackSec: edges.tailBlackSec,
          }
        : null,
      route: { provider: route.provider ?? null, model: route.model ?? null, imageInput: Boolean(route.capable) },
    },
  })
  const storyboard = plan.mode === 'scene' ? buildStoryboard(value) : null
  if (storyboard) value.storyboard = storyboard
  await persistJson(manifestPath, {
    manifestVersion: 2,
    generatedAt: new Date().toISOString(),
    runId,
    source: value.source,
    sampling: value.sampling,
    subtitle: value.subtitle,
    route: value.route,
    notes: value.notes,
    ...(storyboard ? { storyboard: storyboard.scenes } : {}),
    ...(edges ? { edges } : {}),
    coverage: {
      ...coverage,
      timelineTruncated: Boolean(timeline.truncated),
      timelineTotal: timeline.total,
      timelineStride: timeline.stride ?? 1,
      coversUntil: timeline.coversUntil ?? null,
    },
    frames: withAttachments.map(({ attachment: _attachment, ...frame }) => frame),
    grid: grid ? { path: grid.path, cols: grid.cols, rows: grid.rows, cells: grid.cells } : null,
    timeline: timeline.lines,
    timelineIncluded: options.includeTimeline !== false,
  })
  await pruneRuns(join(meta.artifactsDir, 'frames'), MAX_RUNS_PER_ARTIFACT)
  await maybeAutoPrune(cfg, meta, notes)
  return value
}

/**
 * Keep the workspace cache bounded without asking: TTL first, then capacity
 * (oldest source directories go first). The directory this run is writing to
 * is protected so a long read never deletes its own evidence.
 */
async function maybeAutoPrune(cfg, meta, notes = null) {
  if (!meta?.artifactsDir) return null
  const rootDir = dirname(meta.artifactsDir)
  if (basename(rootDir) !== '.video-read') return null
  const report = await autoPruneCache(rootDir, {
    ttlDays: Number(cfg?.cacheTtlDays) || 0,
    maxBytes: Number(cfg?.cacheMaxBytes) || 0,
    protect: [basename(meta.artifactsDir)],
  })
  if (report?.removedCount) {
    notes?.push(
      `cache auto-prune removed ${report.removedCount} old source dir(s), freed ${report.removedBytes} byte(s); the current run's directory was kept`,
    )
    invalidateWorkspaceCacheMemo()
  }
  return report
}

/**
 * Build a recommendation that reflects *this* video and *this* route.
 *
 * A static template that suggests 1 fps sampling for a subtitle-less talk is
 * advice that cannot work: the model follows it, burns 32 image slots, and
 * learns nothing. Every branch below is a decision the caller can act on.
 */
function buildRecommendation({ meta, route, cfg, subtitle, ffmpeg, burned = null, readiness = null }) {
  const cues = subtitle.count
  const hasAudio = meta.hasAudio ?? meta.streams?.hasAudio ?? null
  const hasVideo = meta.hasVideo ?? meta.streams?.hasVideo ?? null
  const vision = Boolean(route.capable)
  const captionRoute = resolveVisionRoute({ cfg, route })
  const asrReady = Boolean(cfg.asrEnabled !== false) && hasAudio !== false
  const asrRunnable = asrReady && (readiness?.asr ? readiness.asr.ready !== false : true)
  const ocrRunnable = Boolean(cfg.ocrEnabled !== false) && (readiness?.ocr ? readiness.ocr.ready !== false : true)
  const burnedDetected = burned?.detected === true
  const lowRes = Number(meta.height ?? 0) > 0 && Number(meta.height) < 480

  const steps = []
  let nextTool = null
  let kind = 'visual'

  if (cues > 0) {
    kind = 'text+visual'
    steps.push(`This video has ${cues} subtitle cue(s): call video_digest first (cheap text timeline), then video_ask to jump to specific moments.`)
    nextTool = 'video_digest'
    if (vision) steps.push('For anything the words do not cover, call video_frames mode="grid" with 8-16 samples instead of 1 fps.')
    else steps.push('Your route is text-only: stay on video_digest/video_ask, or configure a vision model for visual questions.')
  } else if (Array.isArray(meta.chapters) && meta.chapters.length > 0) {
    kind = 'chapters'
    steps.push(
      `This video exposes ${meta.chapters.length} chapter(s): call video_digest to get the chapter timeline, ` +
        'then video_frames mode="times" at chapter starts you care about.',
    )
    nextTool = 'video_digest'
  } else if (hasVideo === false) {
    kind = 'audio-only'
    steps.push('playurl returned no video stream (VIP/purchase/region lock), so frame sampling cannot work here.')
    if (asrReady) {
      steps.push('Use video_transcript to transcribe the audio track instead.')
      nextTool = 'video_transcript'
    } else if (ocrRunnable && burnedDetected) {
      steps.push('Use video_transcript mode="ocr" to read the burned-in captions instead.')
      nextTool = 'video_transcript'
    }
  } else if (burnedDetected && ocrRunnable) {
    kind = 'burned-captions'
    steps.push(
      'No subtitle track, but the sampled lower band shows burned-in caption strokes: call video_transcript with mode="ocr" ' +
        '(or mode="both" to merge ASR+OCR). Do not start by sampling frames from the upper picture for the words.',
    )
    nextTool = 'video_transcript'
    if (lowRes) steps.push('The frame is under 480p, so the caption strip is small: OCR (wide strips) or ASR is far more reliable than reading it off full frames.')
  } else if (asrReady && subtitle.reason !== 'not-checked') {
    // The common case the old template got wrong: a talk with no subtitle track.
    kind = 'needs-text-channel'
    steps.push(
      (asrRunnable
        ? 'No subtitle track: call video_transcript (ASR) to get a real timestamped transcript before sampling frames. '
        : 'No subtitle track, and no ASR engine is runnable right now (see textChannel.readiness.asr): set up SenseVoice/whisper, or call video_transcript mode="ocr". ') +
        'For burned-in captions use video_transcript with mode="ocr".',
    )
    nextTool = 'video_transcript'
    if (lowRes) steps.push('The frame is under 480p: caption text in full frames is likely unreadable, so let OCR use the 1280px subtitle strip or use ASR.')
    if (vision) steps.push('After the transcript, use video_frames mode="times" only at the moments you actually need to see.')
    else steps.push('Your route is text-only, so the transcript is the whole answer; do not spend calls on frames.')
  } else if (!hasAudio && vision) {
    kind = 'visual-only'
    steps.push('This video has no audio track: read it visually with video_frames mode="grid" (or video_storyboard for shots).')
    nextTool = 'video_frames'
  } else {
    steps.push('Call video_probe again after configuring a cookie or a vision route, or pass a local file that already has subtitles.')
    nextTool = vision ? 'video_frames' : 'video_digest'
  }

  if (!ffmpeg.available) steps.push('ffmpeg is unavailable, so no frame can be sampled: set ffmpegPath or allow autoDownloadFfmpeg.')
  if (hasVideo === false) steps.push('Frame tools will fail on this source; prefer the text channels.')

  // The reader surface registers only video_cache/video_probe/video_read, so a
  // recommendation naming an unregistered tool is a dead end. Rewrite the
  // advice for that surface instead of handing out a tool the model cannot call.
  const readerSurface = String(cfg.toolSurface ?? 'reader') !== 'full'
  if (readerSurface) {
    const alias = (name) => (!name || ['video_cache', 'video_probe', 'video_read'].includes(name) ? name : 'video_read')
    nextTool = alias(nextTool)
    const rewrite = (text) => String(text).replace(/\bvideo_(digest|ask|transcript|frames|storyboard|danmaku|scenes)\b/g, 'video_read')
    for (let i = 0; i < steps.length; i += 1) steps[i] = rewrite(steps[i])
    for (let i = 0; i < steps.length; i += 1) {
      steps[i] = steps[i]
        .replace(/video_read mode="times"[^.]*\./g, 'video_read with start/end around the moments you care about and max_frames 1–3.')
        .replace(/video_read mode="grid"[^.]*\./g, 'video_read with max_frames set to 8–16 for a wider visual sample.')
    }
    steps.unshift(
      'This session registers only the reader surface (video_cache, video_probe, video_read): call video_read once — it picks the text/visual route itself. ' +
        'The controllable tools named below (video_frames, video_transcript, video_digest, video_ask) are not available here.',
    )
  }

  return {
    kind,
    nextTool,
    steps,
    fpsHint: readerSurface
      ? 'video_read samples evenly by default. To focus on a moment, set start/end around it and lower max_frames; increase max_frames (or fps) only for fast visual action.'
      : cues > 0
        ? 'Prefer the transcript; when you do sample, 0.5-1 fps with mode="grid" is enough for context.'
        : 'Default 1 fps is right for speech content; use 2-5 fps only for fast visual action, and mode="times" for targeted moments.',
    note: readerSurface
      ? 'Max 32 frames per call. Use video_read with start/end and max_frames to focus the sample.'
      : 'Max 32 frames per call. video_read is the one-shot wrapper; video_frames is the controllable one.',
    modelFit: vision
      ? {
          kind: 'image+text',
          use: readerSurface
            ? 'The routed model can see frames: call video_read — it samples frames and returns them with the text channels.'
            : 'The routed model can see frames: video_read for a short clip, video_frames mode="grid" to sample many moments into one image, video_storyboard for a shot-by-shot view.',
          captionModel: captionRoute ? `${captionRoute.provider}/${captionRoute.model}` : null,
        }
      : {
          kind: 'text-only',
          use: readerSurface
            ? 'The routed model cannot see images: call video_read — it returns the transcript/digest text, and frames are written to disk as diagnostics only. ' +
              'Select an image-capable model in the Video Reader settings panel to enable the caption bridge.'
            : 'The routed model cannot see images. Use video_digest and video_transcript (ASR/OCR) first; frames are still written to disk but returned as text diagnostics only. ' +
              'Select an image-capable model in the Video Reader settings panel to enable the caption bridge.',
          captionModel: captionRoute ? `${captionRoute.provider}/${captionRoute.model}` : null,
          captionBridgeEnabled: Boolean(captionRoute),
        },
    textChannel: {
      asrAvailable: asrReady,
      ocrAvailable: Boolean(captionRoute) || Boolean(cfg.ocrEngine === 'local'),
      asrRunnable,
      ocrRunnable: ocrRunnable || vision,
      readiness: readiness ?? null,
      // Say what the user gets, not what the plugin wishes it had.
      hint: cues
        ? null
        : asrReady
          ? 'video_transcript runs whisper.cpp locally on the audio track; no upload, no extra cost.'
          : 'No audio track was detected, so ASR cannot help; OCR reads burned-in captions instead.',
    },
    edgesHint:
      'Leading/trailing black frames are skipped automatically (skipBlackEdges="auto"); pass trim_head/trim_tail to override.',
    resolutionHint: lowRes
      ? `This video is ${meta.width ?? '?'}x${meta.height}: under 480p. Spoken text (ASR) and the 1280px subtitle OCR strip beat reading captions off tiny full frames; full-frame sampling is still fine for layout/scene questions.`
      : null,
    burnedSubtitles: burned ?? null,
  }
}

function probeValue(meta, route, cfg = {}, extras = {}) {
  const cues = Array.isArray(meta.subtitles?.cues) ? meta.subtitles.cues : []
  const burned = extras.burned ?? null
  const readiness = extras.readiness ?? null
  const sample = formatTimeline(cues, { maxCues: 20, maxChars: 4_000 })
  const subtitle = subtitleValue(meta)
  const ffmpeg = meta.ffmpeg
    ? {
        available: Boolean(meta.ffmpeg.available),
        version: meta.ffmpeg.version ?? null,
        origin: meta.ffmpeg.origin ?? null,
        note: meta.ffmpeg.note ?? null,
      }
    : { available: false, version: null, origin: null, note: 'ffmpeg status unknown' }
  return {
    ok: true,
    source: {
      ...publicSource(meta),
      // A probe on an already-downloaded video must expose the cached file, or
      // the caller has no way to know it can skip the download.
      mediaFile: meta.filePath ?? meta.cachedFile ?? null,
      cached: meta.cached ?? false,
    },
    probe: {
      kind: meta.kind,
      durationSec: meta.durationSec,
      durationLabel: formatClock(meta.durationSec),
      width: meta.width ?? null,
      height: meta.height ?? null,
      hasAudio: meta.hasAudio ?? meta.streams?.hasAudio ?? null,
      hasVideo: meta.hasVideo ?? meta.streams?.hasVideo ?? null,
      lowResolution: Number(meta.height ?? 0) > 0 && Number(meta.height) < 480,
      lowResolutionHint: Number(meta.height ?? 0) > 0 && Number(meta.height) < 480
        ? `${meta.width ?? '?'}x${meta.height} is below 480p: prefer ASR or the 1280px OCR subtitle strip over reading captions from full frames`
        : null,
      burnedSubtitles: burned,
      streams: meta.streams ?? null,
      chapters: Array.isArray(meta.chapters) ? meta.chapters : null,
      artwork: meta.cover ?? null,
      page: meta.page ?? null,
      pageCount: meta.pageCount ?? null,
      part: meta.part ?? null,
      publishedAt: meta.publishedAt ?? null,
      mediaFile: meta.filePath ?? meta.cachedFile ?? null,
      resolvedAt: meta.resolvedAt ?? null,
      cached: meta.cached ?? false,
      sizeBytes: meta.sizeBytes ?? null,
    },
    subtitle: {
      ...subtitle,
      firstLines: sample.lines,
    },
    ffmpeg,
    route: {
      provider: route.provider ?? null,
      model: route.model ?? null,
      imageInput: Boolean(route.capable),
      declaredInputs: route.declaredInputs ?? null,
      note: route.reason ?? null,
      videoNote:
        route.videoDeclared === true
          ? 'the routed model declares video input, but DSH content blocks still have no video type; dsh-video-read returns sampled frames instead, which is the honest fallback'
          : null,
    },
    textChannels: readiness,
    recommended: buildRecommendation({ meta, route, cfg, subtitle, ffmpeg, burned, readiness }),
    notes: meta.notes ?? [],
  }
}

function probeTool(ctx, cfg) {
  return {
    name: 'video_probe',
    description:
      'Inspect a video before reading it. Call this FIRST whenever the user gives a video link (bilibili BV…/b23.tv, YouTube, or a direct mp4 URL) or a local video file and asks anything about its content. Returns metadata (title, duration, resolution, audio, subtitle languages and a short subtitle preview), the artifact directory, ffmpeg availability, which reading path fits the current routed model (image+text vs text-only), a readiness check for ASR (SenseVoice/whisper) and OCR (local tesseract or vision), and — for a local/cached video with no subtitle track — a heuristic burned-in-caption hint plus a low-resolution warning. For Bilibili this does not download the media; it only calls the public APIs (a cookie file improves quality and subtitle access).',
    parameters: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description:
            'Bilibili video URL (bilibili.com/video/BV..., av..., b23.tv short link), a YouTube page URL, a direct video media URL (.mp4/.webm/...), or a local video file path (absolute, or relative to the workspace).',
        },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [text(jsonText(value))] },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const source = requireSource(args)
      const progress = startRun({ cfg, source, mode: 'probe', maxFrames: null })
      try {
        updateRun(progress, 'resolving')
        const meta = await resolveSource({
          ctx,
          cfg,
          cwd: sessionCwd(ctx, exec),
          signal: exec?.signal,
          download: false,
          source,
          onEvent: runtimeReporter(progress),
        })
        updateRun(progress, 'probing', {
          detail: `${meta.kind}${meta.durationLabel ? ` · ${meta.durationLabel}` : ''}`,
          artifactsDir: meta.artifactsDir ?? null,
          title: meta.title ?? null,
        })
        const route = await imageRoute(ctx, exec)
        // Root-cause hint BEFORE recommending a text channel: burned captions
        // make OCR the right first call, and a low-res frame warns against
        // reading subtitles off full frames. Only local/cached bytes are read.
        const localFile = meta.filePath ?? meta.cachedFile ?? null
        const hasCues = Array.isArray(meta.subtitles?.cues) && meta.subtitles.cues.length > 0
        const wantBurned = cfg.burnedHint !== false && localFile && !hasCues && meta.hasVideo !== false
        const burned = wantBurned
          ? await detectBurnedSubtitles(meta.ffmpeg, localFile, { durationSec: meta.durationSec, signal: exec?.signal }).catch((error) => ({
              detected: null, confidence: 'low', score: 0, samples: 0, note: `burned-caption check failed: ${error.message}`,
            }))
          : null
        const [asrReady, ocrReady] = await Promise.all([
          asrReadiness(cfg).catch((error) => ({ ready: null, note: `ASR readiness check failed: ${error.message}` })),
          ocrReadiness(cfg, route).catch((error) => ({ ready: null, note: `OCR readiness check failed: ${error.message}` })),
        ])
        const value = probeValue(meta, route, cfg, { burned, readiness: { asr: asrReady, ocr: ocrReady } })
        finishRun(progress, { ok: true, artifactsDir: meta.artifactsDir ?? null })
        return value
      } catch (error) {
        finishRun(progress, { ok: false, error })
        throw error
      }
    },
  }
}

function framesTool(ctx, cfg) {
  return {
    name: 'video_frames',
    description:
      'Sample frames from a video for visual inspection. Call this when the user asks what a video looks like, what happens in it, or at specific moments. Acquires the media when needed (Bilibili DASH download + ffmpeg mux; ffmpeg is auto-downloaded on first use), then samples frames and returns them in time order, each labeled with its timestamp and nearest subtitle, plus a manifest under <workspace>/.video-read/. Frames are attached as images only when the routed model declares image input (or a caption route is configured for text-only models); otherwise they are written to disk and returned as text diagnostics. In grid mode a single contact-sheet image replaces per-frame images, so the 20-image cap is not wasted. Use mode="even" with fps over a time range, mode="times" for explicit seconds, mode="scene" for scene-change detection, or mode="grid" to tile the sample into ONE image with burned-in timestamps (best token/coverage tradeoff when you want many frames). For words, prefer video_transcript/video_digest — burned captions in a contact sheet shrink to unreadable size. Leading/trailing black frames are skipped automatically. Max 32 frames per call.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_DESC },
        fps: {
          type: 'number',
          description: 'Frames per second for even sampling (default 1). Any value in (0, 60] is accepted; distance between frames is 1/fps, and if duration*fps exceeds max_frames the samples are spread evenly and a note reports the cap.',
        },
        max_frames: { type: 'integer', minimum: 1, maximum: 32, description: 'Frame cap (default 16, hard max 32).' },
        mode: {
          type: 'string',
          enum: ['even', 'times', 'scene', 'grid'],
          description:
            'Sampling strategy. Default even = evenly spaced by fps; times = exact timestamps; scene = scene-change detection; grid = even sampling tiled into ONE contact-sheet image (token-cheap way to raise fps).',
        },
        times: {
          type: 'array',
          items: { type: 'number', minimum: 0 },
          maxItems: MAX_TIMES,
          description:
            'Explicit timestamps in seconds; only with mode="times". Up to 4096 entries are accepted; lists longer than the frame cap are thinned evenly with a note.',
        },
        start: { type: 'number', description: 'Optional start of the sampled range in seconds (default 0).' },
        end: { type: 'number', description: 'Optional end of the sampled range in seconds (default video duration).' },
        include_timeline: { type: 'boolean', description: 'Include the subtitle timeline text in the result (default true).' },
        include_danmaku: { type: 'boolean', description: 'Also return a short Bilibili danmaku timeline (default false).' },
        captions: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description:
            'Caption frames with an image-capable model for text-only readers: auto (default) only when the routed model cannot see images and a complete captionProvider/captionModel pair is configured; always = caption regardless (requires an image-capable route); never = skip.',
        },
        skip_black_edges: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description:
            'Skip leading/trailing black frames by analysing the first/last ~3s (default auto = on). Use "never" to keep the exact range.',
        },
        trim_head: { type: 'number', minimum: 0, description: 'Skip this many seconds from the start of the video (absolute).' },
        trim_tail: { type: 'number', minimum: 0, description: 'Skip this many seconds from the end of the video (absolute).' },
        burn_timestamps: {
          type: 'boolean',
          description: 'Burn the timestamp into each contact-sheet cell (default true; only affects mode="grid").',
        },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => frameBlocks(value),
    },
    timeoutMs: 600_000,
    async execute(args, exec) {
      const source = requireSource(args)
      const params = normalizeParams(args)
      if (params.mode === 'grid') {
        // Grid = even sampling (+ optional danmaku/captions) tiled into one image.
        return capture({
          ctx,
          cfg,
          exec,
          source,
          params: { ...params, mode: 'even' },
          includeTimeline: params.include_timeline,
          captions: params.captions,
          includeDanmaku: params.include_danmaku === true,
          grid: true,
        })
      }
      return capture({
        ctx,
        cfg,
        exec,
        source,
        params,
        includeTimeline: params.include_timeline,
        captions: params.captions,
        includeDanmaku: params.include_danmaku === true,
      })
    },
  }
}

function readTool(ctx, cfg) {
  return {
    name: 'video_read',
    description:
      'One-shot video reading — the default entry point: call this when the user gives a video link or file and asks what happens in it, to summarize/describe it, or to answer questions about it. It picks the route itself: acquires the media, auto-transcribes the audio when there is no official subtitle track (SenseVoice/whisper, no extra call needed; pass transcribe="off" to skip), samples frames (~1 per minute, clamped 8–20 by duration, max 32), and returns one package: an extractive chapter list with timestamps, the transcript/timeline text with its quality caveat (machine text is marked unproofread and uncertain lines are listed), the frame-coverage statistic (how dense the sample is; sparse samples are labelled spot checks), and the frames themselves as images with per-frame timestamp/subtitle labels. Text-only models get metadata + timeline + caption fallback. Leading/trailing black frames are skipped automatically; repeated calls reuse the cached download. For a text-only digest of a very long video without images, or precise moment lookup, the video_digest / video_ask tools (available when toolSurface="full") remain cheaper.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_DESC },
        fps: { type: 'number', description: 'Even-sampling fps (default 1; any value in (0, 60] accepted; excess density is spread evenly across the range up to max_frames and reported in notes).' },
        max_frames: { type: 'integer', minimum: 1, maximum: 32, description: 'Frame cap (default: ~1 per minute of video, clamped 8–20; hard max 32).' },
        transcribe: {
          type: 'string',
          enum: ['auto', 'off'],
          description: 'auto (default) transcribes the audio when the video has no official subtitle track with a bounded budget (120s minimum, duration-based, 480s maximum); off skips ASR and returns frames only. The result.reader object reports structured text status/partial/error when ASR is unavailable, empty, aborted or times out.',
        },
        start: { type: 'number', description: 'Optional range start in seconds (default 0).' },
        end: { type: 'number', description: 'Optional range end in seconds (default video duration).' },
        include_timeline: { type: 'boolean', description: 'Include the subtitle timeline text in the result (default true).' },
        captions: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description: 'C1 visual bridge: caption frames with a complete image-capable captionProvider/captionModel pair. auto (default) captions only when the routed model cannot see images and that pair is configured; never disables it.',
        },
        include_danmaku: { type: 'boolean', description: 'Also return a short Bilibili danmaku timeline (default false).' },
        skip_black_edges: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description: 'Skip leading/trailing black frames (default auto).',
        },
        trim_head: { type: 'number', minimum: 0, description: 'Skip this many seconds from the start of the video (absolute).' },
        trim_tail: { type: 'number', minimum: 0, description: 'Skip this many seconds from the end of the video (absolute).' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => frameBlocks(value),
    },
    timeoutMs: 600_000,
    async execute(args, exec) {
      const source = requireSource(args)
      const params = normalizeParams(args)
      // A reader call that omits fps is asking for a frame count, not 1 fps:
      // leave fps unset so captureInner derives the density from max_frames.
      if (args?.fps === undefined) params.fps = undefined
      const autoText = args?.transcribe !== 'off' && cfg.readAutoTranscribe !== false
      return capture({
        ctx,
        cfg,
        exec,
        source,
        params,
        includeTimeline: params.include_timeline,
        captions: params.captions,
        includeDanmaku: params.include_danmaku === true,
        autoText,
      })
    },
  }
}

async function metaOnly(ctx, cfg, exec, source, onEvent) {
  const meta = await resolveSource({
    ctx,
    cfg,
    cwd: sessionCwd(ctx, exec),
    signal: exec?.signal,
    download: false,
    source,
    onEvent,
  })
  return meta
}

function digestTool(ctx, cfg) {
  return {
    name: 'video_digest',
    description:
      "Text-only long-video digest (path C2). Segments a video's subtitle timeline (plus Bilibili danmaku when available) into readable time blocks WITHOUT downloading media or spending image tokens. Use it first for long videos or text-only models, then video_frames/video_shots for visual evidence, or video_ask to retrieve specific moments.",
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_DESC },
        start: { type: 'number', description: 'Optional start second (default 0).' },
        end: { type: 'number', description: 'Optional end second (default video duration).' },
        segment_seconds: { type: 'number', description: 'Target segment length in seconds (default 120; adapted so max_segments is respected).' },
        max_segments: { type: 'integer', minimum: 1, maximum: 50, description: 'Segment cap (default 12).' },
        include_danmaku: { type: 'boolean', description: 'Include Bilibili danmaku lines when a text digest is built (default: on when subtitles/reused transcript exist). Pass true to fetch danmaku even for a subtitle-less video (danmaku-only digest).' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [text(value.digestText ?? summaryText(value))] },
    timeoutMs: 180_000,
    async execute(args, exec) {
      const source = requireSource(args)
      const progress = startRun({ cfg, source, mode: 'digest', maxFrames: null })
      try {
        updateRun(progress, 'resolving')
        const meta = await metaOnly(ctx, cfg, exec, source, runtimeReporter(progress))
        updateRun(progress, 'probing', {
          detail: `${meta.kind}${meta.durationLabel ? ` · ${meta.durationLabel}` : ''}`,
          artifactsDir: meta.artifactsDir ?? null,
          title: meta.title ?? null,
        })
        const officialCues = Array.isArray(meta.subtitles?.cues) ? meta.subtitles.cues : []
        const notes = [...(meta.notes ?? [])]
        // No official subtitle track: reuse a transcript an earlier
        // video_transcript call already wrote. Reading it is free; re-running
        // whisper here would make video_digest slow and surprising.
        let cues = officialCues
        let textSource = officialCues.length ? meta.subtitles?.source ?? 'subtitle' : null
        if (!cues.length && meta.artifactsDir) {
          const reused = await readReusableTranscript(meta.artifactsDir)
          if (reused?.cues?.length) {
            cues = reused.cues
            textSource = reused.source
            notes.push(`reused an existing transcript (${reused.cues.length} line(s)) from ${reused.path}`)
          }
        }
        // Short-circuit before any network call: a subtitle-less video with no
        // transcript used to fetch danmaku, find no cues, and return a digest
        // that still had to hit the text channel. Fetch danmaku only when there
        // is a text digest to enrich, or when the caller explicitly asks for a
        // danmaku-only view.
        let danmaku = { count: 0, total: 0, lines: [], note: null }
        const wantsDanmaku = meta.kind === 'bilibili' && meta.cid && args?.include_danmaku !== false
        const hasText = cues.length > 0
        if (wantsDanmaku && (hasText || args?.include_danmaku === true)) {
          try {
            updateRun(progress, 'danmaku')
            danmaku = await fetchDanmaku({ cid: meta.cid, signal: exec?.signal })
          } catch (error) {
            notes.push(`danmaku unavailable: ${error.message}`)
          }
        } else if (!hasText && !args?.include_danmaku) {
          notes.push('danmaku was not fetched because no text evidence exists yet; call video_digest again with include_danmaku=true for a danmaku-only view')
        }
        const { start, end } = boundedRange(args, meta.durationSec)
        const built = buildSegments({
          cues,
          danmaku: danmaku.lines,
          startSec: start,
          endSec: end,
          segmentSeconds: boundedNumber(args?.segment_seconds, cfg.digestSegmentSeconds, 10, 3600),
          maxSegments: Math.round(boundedNumber(args?.max_segments, cfg.maxDigestSegments, 1, 50)),
        })
        const chapters = Array.isArray(meta.chapters) ? meta.chapters : []
        const route = await imageRoute(ctx, exec)
        const nextAction = digestNextAction({
          sourceKind: meta.kind,
          hasSubtitle: built.totalCues > 0,
          hasDanmaku: built.totalDanmaku > 0,
          subtitleReason: meta.subtitles?.reason ?? (built.totalCues ? null : 'no-subs'),
          hasAudio: meta.hasAudio ?? meta.streams?.hasAudio ?? null,
          visionAvailable: Boolean(route.capable),
        })
        const value = baseValue(meta, {
          notes: [...notes, ...(danmaku.note ? [danmaku.note] : []), ...(meta.subtitles?.note ? [meta.subtitles.note] : [])],
          value: {
            range: { start, end },
            evidenceStatus: built.totalCues ? 'ready' : built.totalDanmaku ? 'danmaku-only' : 'no-text-evidence',
            textSource,
            nextAction,
            segments: built.segments,
            segmentSeconds: built.segmentSeconds,
            totalCues: built.totalCues,
            totalDanmaku: built.totalDanmaku,
            coveredUntilSec: built.coveredUntilSec,
            chapters: chapters.length ? chapters : null,
            danmaku: { count: danmaku.count, note: danmaku.note },
          },
        })
        value.digestText = renderDigestText({
          source: value.source,
          segments: built.segments,
          segmentSeconds: built.segmentSeconds,
          totalCues: built.totalCues,
          totalDanmaku: built.totalDanmaku,
          coveredUntilSec: built.coveredUntilSec,
          // The header used to call every cue a "subtitle", even when the text
          // came from ASR or OCR — the exact kind of field that lies about its
          // provenance. Pass the real source through.
          textSource,
          evidenceNote: value.nextAction,
          notes: value.notes,
        })
        if (chapters.length) {
          value.notes = dedupeNotes(value.notes, [
            `${chapters.length} chapter(s) available from the source metadata`,
          ])
        }
        finishRun(progress, { ok: true, artifactsDir: meta.artifactsDir ?? null })
        return value
      } catch (error) {
        finishRun(progress, { ok: false, error })
        throw error
      }
    },
  }
}

/**
 * Read a transcript written by an earlier video_transcript run.
 * ASR wins over OCR: real speech beats a machine reading of pixels.
 */
async function readReusableTranscript(artifactsDir) {
  const candidates = [
    { file: join(artifactsDir, 'transcript', 'transcript.json'), kind: 'asr' },
    { file: join(artifactsDir, 'transcript', 'ocr.json'), kind: 'ocr' },
  ]
  for (const candidate of candidates) {
    try {
      const info = await fsStat(candidate.file)
      if (info.size < 20) continue
      const payload = JSON.parse(await readFile(candidate.file, 'utf8'))
      if (!Array.isArray(payload?.cues) || !payload.cues.length) continue
      const isSense = candidate.kind === 'asr' && (payload?.engineId === 'sensevoice' || payload?.model === 'sensevoice' || /sensevoice/i.test(String(payload?.engine ?? '')))
      return {
        cues: payload.cues,
        source: candidate.kind === 'asr'
          ? (isSense ? 'asr:sensevoice' : `asr:whisper-${payload.model ?? 'unknown'}`)
          : `ocr:${payload.engine ?? 'vision'}`,
        engineId: candidate.kind === 'asr' ? (isSense ? 'sensevoice' : 'whisper') : null,
        path: candidate.file,
      }
    } catch {}
  }
  return null
}

function askTool(ctx, cfg) {
  return {
    name: 'video_ask',
    description:
      "Retrieve the best-matching moments of a video's text evidence: ranks subtitle cues and Bilibili danmaku against a question, locally and without a model call or media download. Returns time-stamped lines. Follow up with video_frames mode=\"times\" at those timestamps to see the frames.",
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_DESC },
        question: { type: 'string', description: 'Natural-language question or keywords to retrieve moments for.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matching lines (default 12).' },
        start: { type: 'number', description: 'Optional start second filter.' },
        end: { type: 'number', description: 'Optional end second filter.' },
        include_danmaku: { type: 'boolean', description: 'Also search Bilibili danmaku (default true).' },
      },
      required: ['source', 'question'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [text(value.evidenceText ?? summaryText(value))] },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const source = String(args?.source ?? '').trim()
      const question = String(args?.question ?? '').trim()
      if (!source) throw new Error('source is required')
      if (!question) throw new Error('question is required')
      const progress = startRun({ cfg, source, mode: 'ask', maxFrames: null })
      try {
        updateRun(progress, 'resolving')
        const meta = await metaOnly(ctx, cfg, exec, source, runtimeReporter(progress))
        updateRun(progress, 'probing', {
          detail: `${meta.kind}${meta.durationLabel ? ` · ${meta.durationLabel}` : ''}`,
          artifactsDir: meta.artifactsDir ?? null,
          title: meta.title ?? null,
        })
        const { start, end } = boundedRange(args, meta.durationSec)
      const officialCues = (Array.isArray(meta.subtitles?.cues) ? meta.subtitles.cues : []).filter(
        (cue) => Number(cue.from) >= start - 0.2 && Number(cue.from) <= end,
      )
      const notes = [...(meta.notes ?? [])]
      // Same reuse rule as video_digest: an earlier transcript is evidence too,
      // and searching it is what makes video_ask work on subtitle-less videos.
      let cues = officialCues
      let textSource = officialCues.length ? meta.subtitles?.source ?? 'subtitle' : null
      if (!cues.length && meta.artifactsDir) {
        const reused = await readReusableTranscript(meta.artifactsDir)
        if (reused?.cues?.length) {
          cues = reused.cues.filter((cue) => Number(cue.from) >= start - 0.2 && Number(cue.from) <= end)
          textSource = reused.source
          notes.push(`searched an existing transcript (${reused.cues.length} line(s)) from ${reused.path}`)
        }
      }
      let danmaku = []
      if (args?.include_danmaku !== false && meta.kind === 'bilibili' && meta.cid) {
        try {
          const fetched = await fetchDanmaku({ cid: meta.cid, signal: exec?.signal })
          danmaku = fetched.lines.filter((line) => line.time >= start - 0.2 && line.time <= end)
        } catch (error) {
          notes.push(`danmaku search unavailable: ${error.message}`)
        }
      }
      const retrieved = rankEvidence({
        question,
        cues,
        danmaku,
        limit: Number(args?.limit) || 12,
      })
      const lines = retrieved.items.map(
        (item) => `${item.timeLabel} [${item.kind}${item.weak ? '·weak' : ''}] ${item.text} (score ${item.score})`,
      )
      const evidenceText = [
        `Question: ${question}`,
        `Evidence pool: ${cues.length} text line(s) from ${textSource ?? 'none'}, ${danmaku.length} danmaku line(s)`,
        retrieved.note ? `Note: ${retrieved.note}` : null,
        ...lines,
        lines.length ? 'Use video_frames with mode="times" and these timestamps to see the frames.' : null,
      ]
        .filter(Boolean)
        .join('\n')
      const value = baseValue(meta, {
        notes,
        value: {
          question,
          textSource,
          retrieval: { items: retrieved.items, query: retrieved.query, note: retrieved.note },
          evidenceText,
        },
      })
      finishRun(progress, { ok: true, artifactsDir: meta.artifactsDir ?? null })
      return value
      } catch (error) {
        finishRun(progress, { ok: false, error })
        throw error
      }
    },
  }
}

function shotsTool(ctx, cfg) {
  return {
    name: 'video_shots',
    description:
      "Keyframe screenshots from Bilibili's own videoshot sprite: the platform publishes a 10x10 tile strip of keyframes plus their timestamps, so one page image yields many keyframes without decoding the whole video. Cheap visual evidence for long videos. Bilibili only; for local files use video_frames mode=\"times\" or mode=\"scene\".",
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Bilibili video URL.' },
        max_shots: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum keyframes (default 8).' },
        start: { type: 'number', description: 'Optional start second filter.' },
        end: { type: 'number', description: 'Optional end second filter.' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => frameBlocks(value) },
    timeoutMs: 300_000,
    async execute(args, exec) {
      const source = requireSource(args)
      const progress = startRun({ cfg, source, mode: 'shots', maxFrames: null })
      try {
        updateRun(progress, 'resolving')
        const meta = await metaOnly(ctx, cfg, exec, source, runtimeReporter(progress))
        updateRun(progress, 'probing', {
          detail: `${meta.kind}${meta.durationLabel ? ` · ${meta.durationLabel}` : ''}`,
          artifactsDir: meta.artifactsDir ?? null,
          title: meta.title ?? null,
        })
        if (meta.kind !== 'bilibili') {
          throw new Error('video_shots only supports Bilibili; for local files use video_frames with mode="times" or mode="scene"')
        }
        const ff = meta.ffmpeg ?? (await resolveFfmpeg(cfg, { signal: exec?.signal }))
        if (!ff?.available) {
          const error = new Error('ffmpeg is required to crop keyframe tiles but is unavailable')
          error.code = 'E_FFMPEG_MISSING'
          throw error
        }
        const notes = [...(meta.notes ?? [])]
        const shots = await fetchVideoShots({ bvid: meta.bvid, cid: meta.cid, signal: exec?.signal })
        if (!shots.times.length || !shots.images.length) {
          const error = new Error('Bilibili returned no videoshot keyframe sprite for this video; use video_frames instead')
          error.code = 'E_NO_SPRITE'
          throw error
        }
        const { start, end } = boundedRange(args, meta.durationSec)
      const picks = pickShotIndices({
        shots,
        start,
        end,
        max: Math.round(boundedNumber(args?.max_shots, cfg.maxShots, 1, 20)),
      })
      if (!picks.length) throw new Error('no keyframe from the sprite falls inside the requested range')
      const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-shots`
      const outDir = join(meta.artifactsDir, 'shots', runId)
      const captured = await materializeShots({
        ff,
        shots,
        picks,
        cacheDir: join(meta.artifactsDir, 'videoshot'),
        outDir,
        signal: exec?.signal,
        quality: Number(cfg.quality) || 3,
      })
      if (!captured.length) throw new Error('no keyframe tile could be cropped from the sprite')
      const cues = Array.isArray(meta.subtitles?.cues) ? meta.subtitles.cues : []
      const frames = captured.map((frame, index) => ({
        index: index + 1,
        time: Number(Number(frame.time).toFixed(3)),
        timeLabel: formatClock(frame.time),
        requestedTime: Number(Number(frame.time).toFixed(3)),
        adjusted: false,
        path: frame.path,
        bytes: frame.bytes,
        subtitle: nearestCue(cues, frame.time)?.text ?? null,
        error: null,
      }))
      const route = await imageRoute(ctx, exec)
      const withAttachments = route.capable
        ? await attachFrames(ctx, frames, { maxImages: Math.min(20, Number(cfg.maxAttachImages) || 20) })
        : frames.map((frame) => ({ ...frame, attachment: null }))
      if (!route.capable) notes.push(`no image evidence attached: ${route.reason}`)
      const timeline = formatTimeline(cues, { maxCues: Number(cfg.maxTimelineCues) || 300, maxChars: 24_000 })
      const value = baseValue(meta, {
        notes,
        value: {
          framesDir: outDir,
          sampling: { mode: 'shots', requestedFps: null, maxFrames: picks.length, range: { start, end }, captured: withAttachments.filter((frame) => frame.path).length },
          frames: withAttachments,
          timeline,
          textOnlyFallback: !route.capable,
          textOnlyFallbackReason: route.reason ?? null,
          route: { provider: route.provider ?? null, model: route.model ?? null, imageInput: Boolean(route.capable) },
          shots: { pages: shots.images.length, tileSize: `${shots.xSize}x${shots.ySize}`, available: shots.times.length },
        },
      })
      await persistJson(join(outDir, 'manifest.json'), {
        manifestVersion: 2,
        generatedAt: new Date().toISOString(),
        runId,
        source: value.source,
        shots: value.shots,
        frames: withAttachments.map(({ attachment: _attachment, ...frame }) => frame),
      })
      finishRun(progress, { ok: true, frames: frames.length, artifactsDir: meta.artifactsDir ?? null })
      return value
      } catch (error) {
        finishRun(progress, { ok: false, error })
        throw error
      }
    },
  }
}

function storyboardTool(ctx, cfg) {
  return {
    name: 'video_storyboard',
    description:
      'Build a shot-by-shot storyboard for a Bilibili video or local file: detect scene cuts with ffmpeg, capture one frame per cut inside start/end (max 32), and return a scene list with time ranges, nearest subtitle and optional model caption, plus the images themselves. Use it for "shot by shot" understanding, visual outlines, or turning a clip into a structured summary. The scene list is returned as text even when the routed model cannot see images.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_DESC },
        start: { type: 'number', description: 'Optional range start in seconds (default 0).' },
        end: { type: 'number', description: 'Optional range end in seconds (default video duration).' },
        max_frames: { type: 'integer', minimum: 1, maximum: 32, description: 'Scene cap (default 12, hard max 32).' },
        scene_threshold: {
          type: 'number',
          minimum: 0.02,
          maximum: 0.95,
          description: 'Scene-cut sensitivity: lower finds more cuts (default from config, 0.3).',
        },
        captions: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description: 'Caption each scene with an image-capable model (auto = only when the routed model has no image input and a complete captionProvider/captionModel pair is configured).',
        },
        include_timeline: { type: 'boolean', description: 'Include the subtitle timeline text in the result (default true).' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const blocks = frameBlocks(value)
        if (value?.storyboard) blocks.push(text(renderStoryboardText(value.storyboard)))
        return blocks
      },
    },
    timeoutMs: 600_000,
    async execute(args, exec) {
      const source = requireSource(args)
      const params = normalizeParams({ ...args, mode: 'scene' })
      let effective = cfg
      if (args?.scene_threshold !== undefined) {
        const threshold = Number(args.scene_threshold)
        if (!Number.isFinite(threshold) || threshold < 0.02 || threshold > 0.95) throw new Error('scene_threshold must be between 0.02 and 0.95')
        effective = { ...cfg, sceneThreshold: threshold }
      }
      return capture({
        ctx,
        cfg: effective,
        exec,
        source,
        params,
        includeTimeline: params.include_timeline,
        captions: params.captions,
        includeDanmaku: false,
      })
    },
  }
}

/**
 * The text channel: get real words out of a video that has no usable subtitle
 * track, via local ASR (audio) and/or hard-subtitle OCR (pixels).
 *
 * This is the tool the user's report asked for: 14-minute talk, no subtitles,
 * 32-frame cap, illegible 480p subtitle strip. Instead of guessing from frames,
 * run whisper.cpp on the audio track and/or OCR the burned-in captions.
 */
function transcriptTool(ctx, cfg) {
  return {
    name: 'video_transcript',
    description:
      'Transcribe a video into timestamped text when it has no usable subtitle track. mode="asr" (default) runs local ASR on the audio track: with the default asrEngine="auto" it reuses the SenseVoice model shared with dsh-voice-mode (no extra download, better punctuation), falling back to whisper.cpp when that model is absent; engine="whisper" forces whisper.cpp. ASR runs locally, with no upload or per-token cost. mode="ocr" OCRs burned-in hard subtitles from the bottom of the frame: it uses a local tesseract binary when installed; otherwise it crops wide subtitle strips and sends them as images to the routed vision model, which uploads those images and costs tokens (probe.textChannels.ocr says which engine will run). mode="both" does both and merges. The call enforces an internal time budget (timeout_ms; default adapts to duration: max(120s, 0.5x duration + 60s), capped at 15 min) and reports a structured error with stage log on failure - it does not hang for 30 minutes. Use this after video_probe says subtitle.count=0, then feed the text to your own reasoning, or call video_digest/video_ask which reuse it. Downloads the media once and caches the transcript next to it.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_DESC },
        mode: {
          type: 'string',
          enum: ['auto', 'asr', 'ocr', 'both'],
          description: 'auto (default) uses official subtitles when present, else ASR; asr/ocr force one channel; both merge them.',
        },
        model: {
          type: 'string',
          description: `whisper.cpp model id (${asrModelChoices().map((m) => m.id).join(', ')}). Default: the largest model already downloaded, else "small". Ignored by SenseVoice.`,
        },
        engine: {
          type: 'string',
          enum: ['auto', 'sensevoice', 'whisper'],
          description: 'ASR engine: auto (default, shared SenseVoice if available, else whisper.cpp), sensevoice (shared dsh-voice-mode model, no whisper download), or whisper (local whisper.cpp). Default from config asrEngine.',
        },
        language: { type: 'string', description: 'Spoken language ISO code (zh, en, ja, …) or "auto" to detect. Default from config asrLanguage.' },
        start: { type: 'number', description: 'Optional start second: only cues from here on are returned.' },
        end: { type: 'number', description: 'Optional end second.' },
        max_chars: { type: 'integer', minimum: 500, maximum: 200000, description: 'Cap the transcript text length (default 40000).' },
        force: { type: 'boolean', description: 'Re-run transcription even when a cached transcript exists (default false).' },
        timeout_ms: {
          type: 'integer',
          minimum: 5000,
          maximum: 1800000,
          description:
            'Wall-clock budget for the ASR/OCR work in milliseconds (5000-1800000). Default: max(120000, video_duration_seconds*500 + 60000), capped at 900000. On expiry the channel is aborted and a structured E_TRANSCRIPT_TIMEOUT error is returned.',
        },
        list_models: { type: 'boolean', description: 'Only report which ASR engines and whisper models are installed/downloadable, then stop.' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [text(transcriptResultText(value))],
    },
    // A long talk on a slow CPU can legitimately take minutes; the caller can
    // still abort, and the run directory records progress.
    timeoutMs: 30 * 60_000,
    async execute(args, exec) {
      if (args?.list_models === true) {
        const models = await asrModelStatus(cfg)
        const installed = models.filter((model) => model.present)
        const route = await imageRoute(ctx, exec)
        return {
          ok: true,
          models,
          choices: asrModelChoices(),
          engines: asrEngines(),
          asrEngine: cfg.asrEngine || 'auto',
          active: installed.length ? installed[installed.length - 1].id : cfg.asrModel || 'small',
          installed: installed.map((model) => model.id),
          textChannel: {
            asrAvailable: Boolean(cfg.asrEnabled !== false),
            ocrAvailable: Boolean(route.capable) || cfg.ocrEngine === 'local',
            visionRoute: route.capable ? `${route.provider}/${route.model}` : null,
          },
          note: (() => {
            const sense = asrEngines().find((item) => item.id === 'sensevoice')
            const senseNote = sense?.available
              ? 'Shared SenseVoice is available: engine="auto" uses it with no extra download.'
              : 'Shared SenseVoice is not available (dsh-voice-mode model or sherpa-onnx missing); engine="auto" falls back to whisper.cpp.'
            const whisperNote = installed.length
              ? `${installed.length} whisper model(s) ready; ${installed[installed.length - 1].id} is used when whisper runs and model is omitted.`
              : 'No whisper model is installed yet; whisper downloads one on first use.'
            return `${senseNote} ${whisperNote}`
          })(),
        }
      }
      const source = requireSource(args)
      const mode = ['auto', 'asr', 'ocr', 'both'].includes(String(args?.mode)) ? String(args.mode) : 'auto'
      const progress = startRun({ cfg, source, mode: `transcript:${mode}`, maxFrames: null })
      let timeoutTimer = null
      try {
        updateRun(progress, 'resolving')
        // ASR/OCR need the bytes, so this is the one text tool that downloads.
        const meta = await resolveSource({
          ctx,
          cfg,
          cwd: sessionCwd(ctx, exec),
          signal: exec?.signal,
          download: true,
          source,
          onEvent: runtimeReporter(progress),
        })
        updateRun(progress, 'probing', {
          detail: `${meta.kind}${meta.durationLabel ? ` · ${meta.durationLabel}` : ''}`,
          artifactsDir: meta.artifactsDir ?? null,
          title: meta.title ?? null,
        })
        const notes = []
        const mediaFile = meta.filePath ?? meta.cachedFile ?? null
        if (!mediaFile) throw new Error('the media file is not available locally, so it cannot be transcribed')
        const outDir = meta.artifactsDir ?? meta.cacheDir
        const official = Array.isArray(meta.subtitles?.cues) ? meta.subtitles.cues : []
        const { start, end } = boundedRange(args, meta.durationSec)
        const maxChars = Math.max(500, Math.min(200_000, Number(args?.max_chars) || 40_000))
        // An explicit start/end is a real work window: ASR/OCR decode only that
        // span (and cache under that key), instead of transcribing an hour to
        // return thirty seconds. With no bounds, null keeps whole-video caching.
        const fullRange = !(start > 0.05 || (Number.isFinite(meta.durationSec) && end < meta.durationSec - 0.5))
        const windowRange = fullRange ? null : { start, end }

        let asr = null
        let ocr = null
        let asrError = null
        let ocrError = null
        const wantsAsr = mode === 'asr' || mode === 'both' || (mode === 'auto' && !official.length)
        let wantsOcr = mode === 'ocr' || mode === 'both'

        // A transcription call must not become a black box. The timeout is
        // finite and visible: explicit timeout_ms wins, otherwise it scales
        // with the video (max(120s, 0.5x duration + 60s), capped at 15 min).
        // This starts after the media is available, so download/probe time is
        // not charged against the ASR/OCR budget.
        let timeoutMs = null
        let deadlineAt = null
        let timedOut = false
        let runSignal = exec?.signal
        const budgetExpired = () => timedOut || (deadlineAt !== null && Date.now() >= deadlineAt)
        const timeoutError = () => {
          const error = new Error(`transcription exceeded timeout_ms=${timeoutMs} (${(timeoutMs / 1000).toFixed(0)}s) before finishing`)
          error.code = 'E_TRANSCRIPT_TIMEOUT'
          error.hint =
            'Raise timeout_ms (or use a narrower start/end window). If the video has burned-in subtitles, call video_probe first and use mode="ocr".'
          return error
        }
        if (wantsAsr || wantsOcr) {
          const requestedTimeout = Number(args?.timeout_ms)
          timeoutMs =
            Number.isFinite(requestedTimeout) && requestedTimeout > 0
              ? Math.max(5_000, Math.min(1_800_000, Math.round(requestedTimeout)))
              : Math.min(900_000, Math.max(120_000, Math.round((Number(meta.durationSec) || 0) * 500) + 60_000))
          deadlineAt = Date.now() + timeoutMs
          const timeoutController = new AbortController()
          timeoutTimer = setTimeout(() => {
            timedOut = true
            timeoutController.abort(new Error(`timeout_ms=${timeoutMs} exceeded`))
          }, timeoutMs)
          timeoutTimer.unref?.()
          runSignal = exec?.signal ? AbortSignal.any([exec.signal, timeoutController.signal]) : timeoutController.signal
        }

        if (wantsAsr) {
          if (cfg.asrEnabled === false) {
            notes.push('ASR is disabled in the plugin settings (asrEnabled=false)')
          } else if (meta.hasAudio === false) {
            notes.push('this video has no audio track, so ASR was skipped')
          } else {
            const engine = args?.engine || cfg.asrEngine || 'auto'
            updateRun(progress, 'asr', { detail: `engine ${engine}${args?.model || cfg.asrModel ? ` · model ${args.model || cfg.asrModel}` : ''}` })
            try {
              asr = await transcribeWithEngine(meta.ffmpeg, mediaFile, {
                cfg,
                engine,
                model: args?.model || cfg.asrModel,
                language: args?.language || cfg.asrLanguage || 'auto',
                outDir,
                range: windowRange,
                durationSec: meta.durationSec,
                force: args?.force === true,
                signal: runSignal,
                deadlineAt,
                log: (line) => updateRun(progress, 'asr', { detail: line }),
              })
              notes.push(
                `ASR: ${asr.cues.length} line(s) from ${asr.engineId === 'sensevoice' ? 'sensevoice' : asr.model} in ${(asr.elapsedMs / 1000).toFixed(1)}s` +
                  `${asr.cached ? ' (reused the cached transcript)' : ''}` +
                  `${asr.modelDownloaded ? ' (model downloaded now)' : ''}`,
              )
            } catch (error) {
              const isTimeout = error?.code === 'E_TIMEOUT' || error?.code === 'E_TRANSCRIPT_TIMEOUT' || budgetExpired()
              if (isTimeout) timedOut = true
              asrError = isTimeout ? (error?.code === 'E_TRANSCRIPT_TIMEOUT' ? error : timeoutError()) : error
              const ready = await asrReadiness(cfg).catch(() => null)
              notes.push(`ASR failed (${asrError.code ?? 'E_ASR'}: ${asrError.message}). ${ready?.note ?? ''}`.trim())
            }
          }
        }
        // Auto mode falls back to OCR when ASR produced nothing: an audio-less
        // (or music-only) lesson with burned captions is still readable text.
        if (mode === 'auto' && !official.length && !(asr?.cues?.length) && !budgetExpired()) wantsOcr = true

        if (wantsOcr && budgetExpired()) {
          notes.push('OCR skipped: the timeout budget was already exhausted by ASR')
          if (!ocrError) ocrError = timeoutError()
        }
        if (wantsOcr && !budgetExpired()) {
          if (cfg.ocrEnabled === false) {
            notes.push('OCR is disabled in the plugin settings (ocrEnabled=false)')
          } else {
            updateRun(progress, 'ocr')
            try {
              const ocrVariant = ocrCacheVariant(cfg)
              const cached = args?.force === true ? null : await readCachedOcr(outDir, windowRange, ocrVariant)
              if (cached?.cues?.length) {
                ocr = { cues: cached.cues, engine: cached.engine ?? 'cached', elapsedMs: 0, frames: cached.frames ?? 0 }
                notes.push(`OCR: reused ${cached.cues.length} cached line(s)`)
              } else {
                const route = await imageRoute(ctx, exec)
                ocr = await transcribeHardSubs({
                  ctx,
                  cfg,
                  ff: meta.ffmpeg,
                  mediaFile,
                  durationSec: meta.durationSec,
                  outDir,
                  route,
                  range: windowRange,
                  signal: runSignal,
                  log: (line) => updateRun(progress, 'ocr', { detail: line }),
                })
                if (ocr.cues.length) {
                  await writeOcrTranscript(outDir, ocr.cues, { engine: ocr.engine, createdAt: new Date().toISOString(), range: windowRange }, windowRange, ocrVariant)
                  notes.push(`OCR: ${ocr.cues.length} line(s) via ${ocr.engine} in ${(ocr.elapsedMs / 1000).toFixed(1)}s`)
                } else if (ocr.note) {
                  notes.push(`OCR: ${ocr.note}`)
                }
              }
            } catch (error) {
              const isTimeout = error?.code === 'E_TIMEOUT' || error?.code === 'E_TRANSCRIPT_TIMEOUT' || budgetExpired()
              if (isTimeout) timedOut = true
              ocrError = isTimeout ? (error?.code === 'E_TRANSCRIPT_TIMEOUT' ? error : timeoutError()) : error
              const ready = await ocrReadiness(cfg, null).catch(() => null)
              notes.push(`OCR failed (${ocrError.code ?? 'E_OCR'}: ${ocrError.message}). ${ready?.note ?? ''}`.trim())
            }
          }
        }

        // Choose the evidence to return. An explicit mode is a channel request,
        // so it wins: asking for mode="ocr" must never hand back a sidecar the
        // caller already knew about. In auto mode official subtitles are best,
        // ASR next (it is real speech), OCR last (a machine reading of pixels).
        const pools = []
        if (official.length) pools.push({ source: meta.subtitles?.source ?? 'subtitle', quality: 'official', cues: official })
        if (asr?.cues?.length) pools.push({ source: asr.engineId === 'sensevoice' ? 'asr:sensevoice' : `asr:whisper-${asr.model}`, quality: 'asr', cues: asr.cues })
        if (ocr?.cues?.length) pools.push({ source: `ocr:${ocr.engine}`, quality: 'ocr', cues: dedupeOcrCues(ocr.cues) })
        const forced = mode === 'ocr' ? 'ocr' : mode === 'asr' ? 'asr' : null
        // An explicit mode is a channel request: only that channel may answer.
        // Sorting alone still let an official subtitle (or the other channel)
        // win when the requested one produced nothing.
        const ordered = forced ? pools.filter((pool) => pool.quality === forced) : pools
        const chosen = ordered[0] ?? null
        if (forced && !chosen) {
          notes.push(
            `mode="${mode}" was requested but produced no text: no ${forced === 'ocr' ? 'OCR' : 'ASR'} lines were read` +
              (pools.length ? ` (other channels did find text, but an explicit mode does not fall back to them)` : '') +
              '. See the notes above for why, or use mode="auto" to accept any channel.',
          )
        }
        const inRange = chosen
          ? chosen.cues.filter((cue) => Number(cue.from) >= start - 0.2 && Number(cue.from) <= end + 0.2)
          : []
        // Machine text is presented with its own caveat: a transcript that
        // looks authoritative but silently drops numbers is worse than one
        // that says "not proofread, check these lines".
        const chosenEngine = !chosen
          ? null
          : chosen.quality === 'official'
            ? null
            : chosen.source.startsWith('asr:sensevoice')
              ? { engineId: 'sensevoice', model: 'sensevoice' }
              : chosen.quality === 'asr'
                ? { engineId: 'whisper', model: asr?.model ?? null }
                : { engineId: chosen.source.split(':')[0] || 'ocr', model: ocr?.engine ?? null }
        const assessed = chosenEngine && inRange.length
          ? assessTranscript(inRange, chosenEngine)
          : { cues: inRange, summary: null }
        const qualityHeader = assessed.summary ? renderQualityHeader(assessed.summary) : ''
        const transcriptText = inRange.length
          ? `${qualityHeader ? `${qualityHeader}\n\n` : ''}${renderTranscriptText(assessed.cues, { maxChars })}`
          : ''
        // SRT/VTT sidecars from the chosen pool's FULL cue list (not the
        // requested range): a player or another agent wants the whole file,
        // and the range filter stays a presentation concern.
        let sidecars = null
        if (chosen?.cues?.length && outDir) {
          try {
            const transcriptDir = join(outDir, 'transcript')
            await mkdir(transcriptDir, { recursive: true })
            // A range-scoped ASR/OCR run only decoded that window: name its
            // sidecars for the window instead of overwriting whole-video files.
            const suffix = windowRange ? `-${transcriptRangeKey(windowRange)}` : ''
            const srtPath = join(transcriptDir, `transcript${suffix}.srt`)
            const vttPath = join(transcriptDir, `transcript${suffix}.vtt`)
            await writeFile(srtPath, renderSrt(chosen.cues), 'utf8')
            await writeFile(vttPath, renderVtt(chosen.cues), 'utf8')
            sidecars = { srt: srtPath, vtt: vttPath, cues: chosen.cues.length, scoped: Boolean(windowRange) }
            notes.push(`subtitle files: ${srtPath} + ${vttPath}`)
          } catch (error) {
            notes.push(`sidecar export failed: ${error.message}`)
          }
        }
        let failure = null
        if (!chosen) {
          const underlying = ocrError || asrError || null
          const code = underlying?.code && underlying.code !== 'E_ABORTED'
            ? underlying.code
            : mode === 'ocr' ? 'E_OCR_EMPTY' : mode === 'asr' ? 'E_ASR_EMPTY' : official.length ? 'E_TEXT_EMPTY' : 'E_NO_TEXT'
          const message =
            underlying?.code === 'E_TRANSCRIPT_TIMEOUT'
              ? `transcription exceeded timeout_ms=${timeoutMs} (${(timeoutMs / 1000).toFixed(0)}s); see notes for channel progress, raise timeout_ms, narrow start/end, or use mode="ocr" for burned-in subtitles`
              : mode === 'auto' && official.length === 0
                ? 'no text channel produced usable cues (ASR and OCR both came back empty or unavailable); see notes for each channel, try a different model/engine, or use video_frames for visual evidence'
                : `mode=${mode} recovered no text; see notes for the channel diagnosis`
          failure = { code, message, hint: underlying?.message ?? null, notes: notes.filter((line) => /ASR|OCR|disabled|audio|timeout/i.test(line)) }
          notes.push(message)
        } else if (inRange.length === 0) {
          notes.push(`text was recovered (${chosen.cues.length} cue(s)) but none overlap the requested ${formatClock(start)}–${formatClock(end)} range`)
        }
        const value = baseValue(meta, {
          notes,
          value: {
            mode,
            range: { start, end },
            channels: pools.map((pool) => ({
              source: pool.source,
              quality: pool.quality,
              count: pool.cues.length,
            })),
            asr: asr
              ? { model: asr.model, engineId: asr.engineId ?? 'whisper', engine: asr.engine ?? null, language: asr.language, cues: asr.cues.length, rawCues: asr.rawCues, elapsedMs: asr.elapsedMs, jsonPath: asr.jsonPath }
              : null,
            ocr: ocr ? { engine: ocr.engine, cues: ocr.cues.length, frames: ocr.frames, elapsedMs: ocr.elapsedMs } : null,
            chosen: chosen?.source ?? null,
            quality: chosen?.quality ?? null,
            cueCount: inRange.length,
            transcriptText,
            transcriptQuality: assessed.summary,
            transcriptPath: asr?.jsonPath ?? null,
            sidecars,
            mediaFile,
            timeoutMs,
            timedOut,
            error: failure,
            progress: { runId: progress.runId, stages: progress.stages ?? [], elapsedMs: Date.now() - progress.startedAt },
          },
        })
        await maybeAutoPrune(cfg, meta, notes)
        value.notes = dedupeNotes(meta.notes, notes)
        finishRun(progress, {
          ok: Boolean(chosen),
          artifactsDir: meta.artifactsDir ?? null,
          error: failure ? new Error(`${failure.code}: ${failure.message}`) : undefined,
        })
        return value
      } catch (error) {
        finishRun(progress, { ok: false, error })
        throw error
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer)
      }
    },
  }
}

function clipTool(ctx, cfg) {
  return {
    name: 'video_clip',
    description:
      'Cut a clip from an already-resolvable video into the workspace-visible artifacts directory. mode="copy" (default) is fast and lossless but can be frame-inaccurate and format-sensitive; when it fails the tool automatically retries with mode="reencode" (libx264 + AAC). Use it when the user wants a specific segment saved as a file, e.g. "save minute 2 to 3 as a clip". Output lands next to the source artifacts under clips/.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_DESC },
        start: { type: 'number', description: 'Start second (inclusive).' },
        end: { type: 'number', description: 'End second (exclusive).' },
        mode: { type: 'string', enum: ['copy', 'reencode'], description: 'copy (default) stream-copies; reencode always works but is slower.' },
      },
      required: ['source', 'start', 'end'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [text(jsonText(value))] },
    timeoutMs: 30 * 60_000,
    async execute(args, exec) {
      const source = requireSource(args)
      const start = Number(args?.start)
      const end = Number(args?.end)
      if (!Number.isFinite(start) || start < 0) throw new Error('start must be a non-negative number of seconds')
      if (!Number.isFinite(end) || end <= start) throw new Error('end must be a number of seconds greater than start')
      const mode = args?.mode === 'reencode' ? 'reencode' : 'copy'
      const progress = startRun({ cfg, source, mode: 'clip', maxFrames: null })
      try {
        updateRun(progress, 'resolving')
        const meta = await resolveSource({
          ctx,
          cfg,
          cwd: sessionCwd(ctx, exec),
          signal: exec?.signal,
          download: true,
          source,
          onEvent: runtimeReporter(progress),
        })
        const mediaFile = meta.filePath ?? meta.cachedFile ?? null
        if (!mediaFile) throw new Error('the media file is not available locally, so it cannot be clipped')
        const ff = meta.ffmpeg
        if (!ff?.available) throw new Error('ffmpeg is required for clipping but is not available')
        const outDir = meta.artifactsDir ?? meta.cacheDir
        const clipDir = join(outDir, 'clips')
        await mkdir(clipDir, { recursive: true })
        const maxSeconds = Math.max(5, Number(cfg.clipMaxSeconds) || 600)
        const clampedEnd = meta.durationSec > 0 ? Math.min(end, meta.durationSec) : end
        if (clampedEnd - start > maxSeconds) {
          throw new Error(
            `clip is ${(clampedEnd - start).toFixed(0)}s; video_clip allows at most ${maxSeconds}s ` +
              '(config clipMaxSeconds). Cut a shorter range or raise the budget in the settings panel.',
          )
        }
        const output = join(clipDir, `clip-${formatClock(start).replace(/:/g, '-')}-${formatClock(clampedEnd).replace(/:/g, '-')}.${clipExtension(mediaFile)}`)
        const notes = []
        updateRun(progress, 'clipping', { detail: `mode=${mode} ${start}s -> ${clampedEnd}s` })
        const started = Date.now()
        const runClip = async (clipMode) =>
          run(ff.ffmpeg, buildClipArgs({ input: mediaFile, output, start, end: clampedEnd, mode: clipMode, hasAudio: meta.hasAudio !== false }), {
            signal: exec?.signal,
            timeoutMs: 25 * 60_000,
          })
        let usedMode = mode
        try {
          await runClip(mode)
        } catch (error) {
          if (mode !== 'copy') throw error
          notes.push(`copy mode failed (${error.message}); retrying with reencode`)
          usedMode = 'reencode'
          await runClip('reencode')
        }
        const outStat = await fsStat(output)
        const value = {
          ok: true,
          source: publicSource(meta),
          clip: {
            path: output,
            bytes: outStat.size,
            durationSec: clampedEnd - start,
            startSec: start,
            endSec: clampedEnd,
            mode: usedMode,
            elapsedMs: Date.now() - started,
          },
          notes: dedupeNotes(meta.notes, notes),
        }
        finishRun(progress, { ok: true, artifactsDir: meta.artifactsDir ?? null })
        return value
      } catch (error) {
        finishRun(progress, { ok: false, error })
        throw error
      }
    },
  }
}

function cacheTool(ctx, cfg) {
  return {
    name: 'video_cache',
    description:
      'Inspect or prune the workspace artifact cache used by dsh-video-read (<workspace>/.video-read). status lists every source directory with its byte size, staleness and whether the cache is over its max_bytes capacity; prune deletes directories older than ttl_days (default from config cacheTtlDays, 14 days) and then, if max_bytes is set and the cache is still over it, the least-recently-used directories until it fits; dry_run previews without deleting. Only directories under the workspace .video-read root are ever touched. The cache also self-cleans after every read (TTL + capacity).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'prune'], description: 'status (default) lists the cache; prune removes stale entries.' },
        ttl_days: { type: 'number', minimum: 0.01, description: 'Override the staleness window in days (default from config cacheTtlDays, 14 days). Must be positive.' },
        max_bytes: { type: 'number', minimum: 0, description: 'Capacity cap in bytes (0 disables the capacity rule). Default from config cacheMaxBytes.' },
        dry_run: { type: 'boolean', description: 'For prune: preview without deleting (default true). Must be explicitly false to delete.' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [text(jsonText(value))] },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const rootDir = join(sessionCwd(ctx, exec), '.video-read')
      const action = args?.action === 'prune' ? 'prune' : 'status'
      const ttlDays = args?.ttl_days === undefined ? Number(cfg.cacheTtlDays) || 14 : Number(args.ttl_days)
      if (!Number.isFinite(ttlDays) || ttlDays <= 0) throw new Error('ttl_days must be a positive number of days')
      const maxBytes = args?.max_bytes === undefined ? Number(cfg.cacheMaxBytes) || 0 : Math.max(0, Number(args.max_bytes) || 0)
      if (action === 'prune') {
        const dryRun = args?.dry_run !== false
        const pruned = await pruneCache(rootDir, { ttlDays, maxBytes, dryRun })
        if (!dryRun) invalidateWorkspaceCacheMemo()
        return { ok: true, action, dryRun, ...pruned }
      }
      const status = await cacheStatus(rootDir, { ttlDays, maxBytes })
      return { ok: true, action, ...status }
    },
  }
}

/**
 * Read back the run record the Web panel polls: phase, error code and the
 * step-by-step log. Long ASR/OCR jobs and timeouts were previously opaque once
 * the tool call returned/aborted; this is the text fallback for the model.
 */
function runStatusTool(ctx, cfg) {
  return {
    name: 'video_run_status',
    description:
      'Inspect the latest video-read run or provide a run_id for its retained log tail: current phase, frames done, error code/message and step-by-step run log. Only the latest run has a progress snapshot; older run IDs return a log tail only, not historical progress state. Local artifact/cache paths are intentionally omitted. Call this after a timeout, an aborted/empty ASR or OCR result, or while a long transcription is still running.',
    parameters: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Optional run id (e.g. from a video_transcript progress.runId). Omit to inspect the most recent run.' },
        max_chars: { type: 'integer', minimum: 500, maximum: 20000, description: 'Log tail cap (default 4000).' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [text(jsonText(value))] },
    timeoutMs: 30_000,
    async execute(args) {
      const maxChars = Math.max(500, Math.min(20_000, Number(args?.max_chars) || 4_000))
      const requested = String(args?.run_id ?? '').trim()
      if (requested && !/^run-[a-zA-Z0-9_-]{1,96}$/.test(requested)) {
        return { ok: false, runId: null, run: null, log: null, error: { code: 'E_INVALID_RUN_ID', message: 'run_id has an invalid format' } }
      }
      const snapshot = requested ? null : readLatestRun(cfg)
      const runId = requested || String(snapshot?.runId ?? '').trim()
      const log = runId ? readRunLog(cfg, runId, maxChars) : null
      if (!runId) {
        return { ok: false, runId: null, run: null, log: null, error: { code: 'E_NO_RUN', message: 'no video-read run has been recorded yet' } }
      }
      return {
        ok: Boolean(snapshot || log),
        runId,
        diagnostics: snapshot?.diagnostics ?? null,
        run: snapshot && snapshot.runId === runId ? {
          runId: snapshot.runId,
          source: snapshot.source,
          title: snapshot.title,
          mode: snapshot.mode,
          maxFrames: snapshot.maxFrames,
          phase: snapshot.phase,
          detail: snapshot.detail,
          bytes: snapshot.bytes,
          totalBytes: snapshot.totalBytes,
          frames: snapshot.frames,
          startedAt: snapshot.startedAt,
          finishedAt: snapshot.finishedAt,
          done: snapshot.done,
          outcome: snapshot.outcome,
          error: snapshot.error,
          errorCode: snapshot.errorCode,
          diagnostics: snapshot.diagnostics,
          updatedAt: snapshot.updatedAt,
        } : null,
        log,
        note: runStatusNote(snapshot, Boolean(requested)),
      }
    },
  }
}

/** Register the video-reading tools for the whole profile. */
export function apply(ctx, config = {}) {
  // Persisted settings (written by the Web panel) win over the bundle patch so a
  // user change takes effect on the next activation without editing YAML.
  const settings = readSettings({ ...DEFAULT_CONFIG, ...(config ?? {}) })
  const cfg = { ...DEFAULT_CONFIG, ...(config ?? {}), ...settings }
  // The Web carrier may not be composed yet when a Host plugin first applies
  // (boot order differs from a hot reload), so `ctx.get('webServer')` can be
  // undefined here. Waiting through ctx.inject(['webServer']) mounts the routes
  // as soon as the carrier exists; an Electron-only profile simply never mounts
  // them, and the tools keep working.
  // The settings panel needs the LLM registry to enumerate image-capable
  // caption models. Resolve it from the Host plugin's own injected context:
  // the web carrier may be a different fiber that cannot access `llm`.
  let llmRuntime = null
  try { llmRuntime = ctx.get('llm') ?? ctx.llm ?? null } catch {}
  let reapplySurface = null
  const mountPanelRoutes = (hostCtx) => {
    try {
      mountPanel({ ctx: hostCtx, cfg, version: '0.9.0', llm: llmRuntime, onSurfaceChange: () => reapplySurface?.() })
    } catch {}
  }
  try {
    if (ctx.get('webServer') === undefined) ctx.inject(['webServer'], (webCtx) => mountPanelRoutes(webCtx))
    else mountPanelRoutes(ctx)
  } catch {}
  ctx.effect(() => {
    // Reader surface (default): read, probe and cache plus run_status for
    // explicit diagnostics when text processing degrades or a call times out.
    // Other power tools stay available with toolSurface="full". The
    // registration is a function so settings can rebuild it on save.
    let disposers = []
    const registerSurface = () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {}
      }
      disposers = []
      const tools = [readTool(ctx, cfg), probeTool(ctx, cfg), cacheTool(ctx, cfg), runStatusTool(ctx, cfg)]
      if (cfg.toolSurface === 'full') {
        tools.push(
          framesTool(ctx, cfg),
          digestTool(ctx, cfg),
          transcriptTool(ctx, cfg),
          clipTool(ctx, cfg),
          askTool(ctx, cfg),
          shotsTool(ctx, cfg),
          storyboardTool(ctx, cfg),
          runStatusTool(ctx, cfg),
        )
      }
      disposers = tools.map((tool) => ctx.tools.register(tool))
    }
    registerSurface()
    reapplySurface = registerSurface
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {}
      }
      reapplySurface = null
    }
  })
}
