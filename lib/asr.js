/**
 * Local speech recognition (whisper.cpp) — the text channel for videos that
 * ship no usable subtitle track.
 *
 * Why a local binary instead of a cloud ASR: the host has no ASR service, the
 * plugin must work offline, and a 14-minute talk transcribed locally in ~1
 * minute is cheaper and more private than uploading audio. The engine is
 * whisper.cpp (MIT, single static exe) with GGML models fetched on demand from
 * the hf-mirror mirror.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { platform } from 'node:os'
import { downloadToFile } from './net.js'
import { assertSafeArchive, cacheDir, extractAudio, resolveOnPath, run } from './ffmpeg.js'
import { cachedTranscriptMatches, formatClock, mergeCues, readCachedTranscript, renderTranscriptText, shortHash, transcriptCachePath, transcriptEngineId, transcriptRangeKey, writeJsonAtomic } from './transcript.js'
import { senseVoiceStatus, transcribeSenseVoice } from './sensevoice.js'

const IS_WIN = platform() === 'win32'
const EXE = IS_WIN ? '.exe' : ''

/** whisper.cpp release pinned for reproducible downloads. */
const WHISPER_RELEASE = 'v1.8.2'
const WHISPER_ZIP = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_RELEASE}/whisper-bin-x64.zip`

/**
 * Model catalogue. `id` is what users type; `bytes` is the exact size the
 * mirror reports, used to reject truncated downloads; `approx` is what the
 * panel shows so a user can pick by disk cost.
 */
export const ASR_MODELS = [
  {
    id: 'tiny',
    file: 'ggml-tiny.bin',
    bytes: 77_691_713,
    label: 'tiny (fastest, ~75 MB, rough)',
    multilingual: true,
  },
  {
    id: 'base',
    file: 'ggml-base.bin',
    bytes: 147_951_465,
    label: 'base (fast, ~140 MB, usable)',
    multilingual: true,
  },
  {
    id: 'small',
    file: 'ggml-small.bin',
    bytes: 487_601_967,
    label: 'small (balanced, ~470 MB, recommended)',
    multilingual: true,
  },
  {
    id: 'medium',
    file: 'ggml-medium.bin',
    bytes: 1_533_763_059,
    label: 'medium (slow, ~1.5 GB, accurate)',
    multilingual: true,
  },
  {
    id: 'large-v3-turbo',
    file: 'ggml-large-v3-turbo.bin',
    bytes: 1_624_555_275,
    label: 'large-v3-turbo (slow, ~1.5 GB, best speed/quality)',
    multilingual: true,
  },
  {
    id: 'large-v3',
    file: 'ggml-large-v3.bin',
    bytes: 3_095_033_483,
    label: 'large-v3 (slowest, ~2.9 GB, best quality)',
    multilingual: true,
  },
]

const MODEL_BASE = 'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main'

/**
 * Silero VAD model (silero-v5.1.2, ggml-converted by whisper.cpp). These are
 * the exact URLs the upstream `models/download-vad-model.sh` uses; the mirror
 * comes first because huggingface.co is unreachable from some networks the
 * plugin targets.
 */
const VAD_MODEL = {
  id: 'silero-v5.1.2',
  file: 'ggml-silero-v5.1.2.bin',
  bytes: 885_098,
  urls: [
    'https://hf-mirror.com/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin',
    'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin',
  ],
}

/** Path the Silero VAD model occupies, whether or not it is present. */
export function vadModelPath(cfg) {
  return join(modelDir(cfg), VAD_MODEL.file)
}

export function findAsrModel(id) {
  const wanted = String(id ?? '').trim().toLowerCase()
  if (!wanted) return null
  return ASR_MODELS.find((model) => model.id === wanted || model.file.toLowerCase() === wanted) ?? null
}

export function asrModelChoices() {
  return ASR_MODELS.map((model) => ({ id: model.id, label: model.label, bytes: model.bytes }))
}

/** Where downloaded models and the whisper binary live. */
function asrRoot(cfg) {
  return join(cacheDir(cfg ?? {}), 'whisper')
}

function modelDir(cfg) {
  return join(asrRoot(cfg), 'models')
}

function binDir(cfg) {
  return join(asrRoot(cfg), 'bin')
}

/** Path a model would occupy, whether or not it is present. */
export function asrModelPath(cfg, id) {
  const model = findAsrModel(id)
  return model ? join(modelDir(cfg), model.file) : null
}

/** Which models are already on disk (cheap stat only). */
export async function asrModelStatus(cfg) {
  const out = []
  for (const model of ASR_MODELS) {
    const path = join(modelDir(cfg), model.file)
    let present = false
    let bytes = 0
    try {
      const info = await stat(path)
      present = info.size > 1_000_000
      bytes = info.size
    } catch {}
    out.push({ id: model.id, file: model.file, label: model.label, expectedBytes: model.bytes, present, bytes })
  }
  return out
}

/** Locate an installed whisper-cli without downloading anything. */
export async function locateWhisperBinary(cfg) {
  const dir = binDir(cfg)
  const known = join(dir, `whisper-cli${EXE}`)
  if (existsSync(known)) return known
  // The release zip has no top-level directory; after extraction the exe sits
  // under Release/ (Windows) or build/bin/ (source builds).
  const guesses = [join(dir, 'Release', `whisper-cli${EXE}`), join(dir, `main${EXE}`), join(dir, 'build', 'bin', `whisper-cli${EXE}`)]
  for (const guess of guesses) if (existsSync(guess)) return guess
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {}
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    for (const guess of [join(dir, entry.name, `whisper-cli${EXE}`), join(dir, entry.name, 'Release', `whisper-cli${EXE}`)]) {
      if (existsSync(guess)) return guess
    }
  }
  return null
}

async function findWhisperBinary(cfg, { log = () => {}, signal } = {}) {
  const located = await locateWhisperBinary(cfg)
  if (located) return located
  return downloadWhisperBinary(cfg, { log, signal })
}

/**
 * Cheap, non-downloading readiness check. `asrAvailable` used to be derived
 * only from `asrEnabled` + `hasAudio`, so the probe advertised whisper as ready
 * on a machine with neither the binary nor a model installed; the first
 * transcript call then quietly downloaded hundreds of MB or failed late.
 */
export async function asrReadiness(cfg = {}) {
  const enabled = cfg.asrEnabled !== false
  const sense = senseVoiceStatus()
  const binary = await locateWhisperBinary(cfg)
  const models = await asrModelStatus(cfg)
  const installed = models.filter((model) => model.present).map((model) => model.id)
  const whisperReady = Boolean(binary) && installed.length > 0
  const requested = String(cfg.asrEngine || 'auto').toLowerCase()
  let engine = null
  if (enabled) {
    if (requested === 'sensevoice') engine = sense.available ? 'sensevoice' : null
    else if (requested === 'whisper') engine = whisperReady ? 'whisper' : null
    else if (sense.available) engine = 'sensevoice'
    else if (whisperReady) engine = 'whisper'
  }
  const whisperNote = whisperReady
    ? `whisper.cpp ready (${installed.join(', ')})`
    : `whisper.cpp not ready (binary ${binary ? 'present' : 'missing'}; models ${installed.length ? installed.join(', ') : 'none'}); first use would download the runtime/model`
  const senseNote = sense.available ? 'SenseVoice shared model ready' : `SenseVoice unavailable: ${sense.note || sense.reason || 'shared model or sherpa-onnx missing'}`
  return {
    enabled,
    ready: Boolean(engine),
    engine,
    sensevoice: { available: Boolean(sense.available), note: senseNote },
    whisper: { available: whisperReady, binaryPresent: Boolean(binary), models: installed, note: whisperNote },
    note: enabled
      ? engine
        ? `ASR ready locally: ${engine === 'sensevoice' ? senseNote : whisperNote}`
        : `ASR is enabled but not runnable yet: ${senseNote}; ${whisperNote}`
      : 'ASR is disabled in the plugin settings (asrEnabled=false)',
  }
}

async function downloadWhisperBinary(cfg, { log = () => {}, signal } = {}) {
  const dir = binDir(cfg)
  await mkdir(dir, { recursive: true })
  const zip = join(dir, `whisper-bin-x64-${WHISPER_RELEASE}.zip`)
  log(`downloading whisper.cpp ${WHISPER_RELEASE}`)
  await downloadToFile(WHISPER_ZIP, zip, {
    signal,
    headers: { 'user-agent': 'dsh-video-read (+asr bootstrap)' },
    timeoutMs: 300_000,
    idleTimeoutMs: 45_000,
    maxBytes: 200_000_000,
    minBytes: 500_000,
    log,
  })
  await extractZip(zip, dir)
  await unlink(zip).catch(() => {})
  for (const guess of [join(dir, `whisper-cli${EXE}`), join(dir, 'Release', `whisper-cli${EXE}`)]) {
    if (existsSync(guess)) return guess
  }
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const candidate = join(dir, entry.name, `whisper-cli${EXE}`)
    if (existsSync(candidate)) return candidate
  }
  throw new Error('whisper.cpp archive did not contain whisper-cli')
}

async function extractZip(zip, dir) {
  // Refuse archives whose members escape the destination (zip-slip) before any
  // extractor sees them; the ffmpeg bootstrap applies the same check.
  assertSafeArchive(zip)
  // tar handles zip on Windows 10+ and on macOS/Linux; bsdtar is ubiquitous.
  // Every extractor is resolved to an absolute path: a bare name would let a
  // tar.exe dropped into the workspace win the Windows search order.
  const tar = resolveOnPath(IS_WIN ? 'tar.exe' : 'tar')
  if (tar) {
    try {
      await run(tar, ['-xf', zip, '-C', dir], { timeoutMs: 180_000 })
      return
    } catch {}
  }
  if (IS_WIN) {
    const powershell = resolveOnPath('powershell.exe') ?? resolveOnPath('powershell')
    if (!powershell) throw new Error('no tar or PowerShell found on PATH to extract the whisper.cpp archive')
    await run(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`],
      { timeoutMs: 300_000 },
    )
    return
  }
  const unzip = resolveOnPath('unzip')
  if (!unzip) throw new Error('no tar or unzip found on PATH to extract the whisper.cpp archive')
  await run(unzip, ['-o', zip, '-d', dir], { timeoutMs: 180_000 })
}

/** Download one model, verifying the exact size the mirror advertises. */
export async function downloadAsrModel(cfg, id, { log = () => {}, signal, onProgress = null } = {}) {
  const model = findAsrModel(id)
  if (!model) throw new Error(`unknown ASR model "${id}"; choose one of: ${ASR_MODELS.map((m) => m.id).join(', ')}`)
  const dir = modelDir(cfg)
  await mkdir(dir, { recursive: true })
  const dest = join(dir, model.file)
  try {
    const info = await stat(dest)
    if (Math.abs(info.size - model.bytes) <= Math.max(65_536, model.bytes * 0.002)) return { path: dest, downloaded: false, bytes: info.size }
  } catch {}
  log(`downloading whisper model ${model.id} (${(model.bytes / 1024 / 1024).toFixed(0)} MB)`)
  // The panel polls a byte counter, so a percentage string would never move.
  let lastReport = 0
  await downloadToFile(`${MODEL_BASE}/${model.file}`, dest, {
    signal,
    headers: { 'user-agent': 'dsh-video-read (+asr model)' },
    // Large models over a slow mirror need a generous total budget.
    timeoutMs: 30 * 60_000,
    idleTimeoutMs: 60_000,
    maxBytes: model.bytes + 8_000_000,
    minBytes: Math.floor(model.bytes * 0.98),
    log,
    onBytes: ({ received, totalBytes }) => {
      // Throttle: the panel polls every few seconds, not every chunk.
      const now = Date.now()
      if (now - lastReport < 500) return
      lastReport = now
      onProgress?.({ bytes: received, totalBytes: totalBytes || model.bytes })
    },
  })
  const info = await stat(dest)
  if (Math.abs(info.size - model.bytes) > Math.max(65_536, model.bytes * 0.002)) {
    await unlink(dest).catch(() => {})
    throw new Error(`model ${model.id} downloaded ${info.size} bytes, expected ${model.bytes}; the mirror may have served a partial file`)
  }
  return { path: dest, downloaded: true, bytes: info.size }
}

/**
 * Pick the model to use: an explicit request wins, otherwise the largest model
 * already on disk (quality over speed when the user paid the download cost),
 * otherwise `small` is fetched.
 */
export async function resolveAsrModel(cfg, requested, { log = () => {}, signal } = {}) {
  const explicit = findAsrModel(requested)
  if (explicit) {
    const result = await downloadAsrModel(cfg, explicit.id, { log, signal })
    return { model: explicit, path: result.path, downloaded: result.downloaded }
  }
  const status = await asrModelStatus(cfg)
  const order = ['large-v3-turbo', 'medium', 'small', 'base', 'tiny']
  for (const id of order) {
    const hit = status.find((item) => item.id === id && item.present)
    if (hit) {
      const model = findAsrModel(id)
      return { model, path: join(modelDir(cfg), model.file), downloaded: false }
    }
  }
  const fallback = findAsrModel(cfg?.asrModel) ?? findAsrModel('small')
  const result = await downloadAsrModel(cfg, fallback.id, { log, signal })
  return { model: fallback, path: result.path, downloaded: result.downloaded }
}

/**
 * Download the Silero VAD model on demand. Returns null when the download is
 * impossible (offline, mirror down) — VAD is an optimization, so a failure
 * must degrade to plain transcribing, never fail the run.
 */
export async function resolveVadModel(cfg, { log = () => {}, signal } = {}) {
  const dir = modelDir(cfg)
  await mkdir(dir, { recursive: true })
  const dest = join(dir, VAD_MODEL.file)
  try {
    const info = await stat(dest)
    if (info.size >= 500_000) return dest
  } catch {}
  for (const url of VAD_MODEL.urls) {
    try {
      await downloadToFile(url, dest, {
        signal,
        headers: { 'user-agent': 'dsh-video-read (+vad model)' },
        timeoutMs: 2 * 60_000,
        idleTimeoutMs: 30_000,
        maxBytes: VAD_MODEL.bytes + 1_000_000,
        minBytes: Math.floor(VAD_MODEL.bytes * 0.9),
        log,
      })
      const info = await stat(dest)
      if (info.size < 500_000) throw new Error(`VAD model came back as ${info.size} bytes`)
      return dest
    } catch (error) {
      await unlink(dest).catch(() => {})
      log(`VAD model download failed (${error.message}); trying next source`)
    }
  }
  return null
}

/**
 * Does this whisper-cli build support `--vad-model`? Probe `--help` once per
 * process: the flag exists from v1.7.1 but the pinned release zip may be
 * replaced by an older source build in binDir.
 */
let vadSupportMemo = null
export async function whisperSupportsVad(binary, { log = () => {} } = {}) {
  if (vadSupportMemo) return vadSupportMemo
  let help = ''
  try {
    const result = await run(binary, ['--help'], { timeoutMs: 15_000, allowNonZero: true })
    help = `${result.stdout}\n${result.stderr}`
  } catch {
    log('could not run whisper --help; assuming no VAD support')
    vadSupportMemo = false
    return vadSupportMemo
  }
  vadSupportMemo = help.includes('--vad-model')
  return vadSupportMemo
}

/**
 * Build the whisper-cli argument vector (pure, so tests can assert it).
 */
export function buildWhisperArgs({
  modelPath,
  audioPath,
  language = 'auto',
  threads = 4,
  prefix,
  prompt = null,
  vadPath = null,
  translate = false,
} = {}) {
  const args = [
    '-m', String(modelPath),
    '-f', String(audioPath),
    '-l', String(language || 'auto'),
    '-t', String(threads),
    // -ojf = full JSON: it adds per-token probabilities, which is what lets
    // the reader flag uncertain words instead of presenting raw text as fact.
    '-ojf',
    '-of', String(prefix),
    '-np',
  ]
  if (prompt) args.push('--prompt', String(prompt))
  if (vadPath) args.push('--vad-model', String(vadPath))
  if (translate) args.push('-tr')
  return args
}

/**
 * Initial prompt for whisper. whisper.cpp has no tokenizer-level punctuation
 * knowledge: raw Chinese output is one unpunctuated stream. Seeding the
 * decoder window with punctuated Chinese text makes it emit proper 句号/逗号.
 */
export function whisperPrompt(cfg, language) {
  const custom = String(cfg?.asrPrompt ?? '').trim()
  if (custom) return custom
  const lang = String(language ?? 'auto').toLowerCase()
  if (lang === 'zh' || lang === 'zh-cn' || lang === 'zh-hans' || lang === 'chinese' || lang === 'auto') {
    return '以下是普通话的句子。'
  }
  return null
}

/**
 * Parse whisper.cpp's JSON sidecar into cue objects.
 * Shape: { transcription: [{ offsets: { from, to }, text }] } with ms offsets.
 */
export function parseWhisperJson(raw) {
  const payload = typeof raw === 'string' ? JSON.parse(raw) : raw
  const items = Array.isArray(payload?.transcription) ? payload.transcription : []
  const cues = []
  for (const item of items) {
    const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    // whisper emits "[BLANK_AUDIO]", "(音乐)" style markers and pure punctuation.
    if (/^[[(（【].*[\]）】)]$/.test(text)) continue
    if (!/[\p{L}\p{N}]/u.test(text)) continue
    const from = Number(item?.offsets?.from ?? 0) / 1000
    const to = Number(item?.offsets?.to ?? 0) / 1000
    const cue = { from, to: to > from ? to : from + 1, text }
    const confidence = tokenConfidence(item?.tokens)
    if (confidence !== null) cue.confidence = confidence
    cues.push(cue)
  }
  return cues.sort((a, b) => a.from - b.from)
}

/**
 * Mean probability over a segment's meaningful tokens (special markers,
 * whitespace and punctuation are excluded — they are always high and would
 * inflate the score). Returns null when the sidecar carries no token data.
 */
function tokenConfidence(tokens) {
  if (!Array.isArray(tokens) || !tokens.length) return null
  let sum = 0
  let count = 0
  for (const token of tokens) {
    const text = String(token?.text ?? '')
    if (!text || !/[\p{L}\p{N}]/u.test(text)) continue
    if (/^\[[^\]]*\]$/.test(text.trim())) continue
    const p = Number(token?.p)
    if (!Number.isFinite(p)) continue
    sum += p
    count += 1
  }
  return count ? Number((sum / count).toFixed(3)) : null
}

function sanitizeForRun(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Transcribe a media file.
 *
 * @param {object} ff resolved ffmpeg descriptor ({ ffmpeg })
 * @param {string} file media file to transcribe
 * @param {object} options
 * @param {object} options.cfg plugin config
 * @param {string} [options.model] requested model id
 * @param {string} [options.language] ISO code, 'auto' to detect
 * @param {string} options.outDir directory for the wav + JSON sidecar
 * @returns {Promise<{cues:Array, model:string, language:string|null, audioPath:string,
 *   jsonPath:string, durationSec:number, elapsedMs:number, downloaded:boolean}>}
 */
export async function transcribe(ff, file, options) {
  const { cfg = {}, model: requestedModel, language = 'auto', outDir, signal, log = () => {}, force = false, requireEngine = null, deadlineAt = null } = options
  // start/end become a physical range: only that slice is extracted and
  // decoded, and the resulting cues keep absolute timestamps. A short preview
  // of a long talk must not decode the whole talk.
  const range = normalizeAsrRange(options.range, options.durationSec)
  const rangeKey = transcriptRangeKey(range)
  const offset = range?.start ?? 0
  const started = Date.now()
  if (!ff?.available) {
    const error = new Error('ffmpeg is required to extract audio for transcription')
    error.code = 'E_FFMPEG_MISSING'
    throw error
  }
  const transcriptDir = join(outDir, 'transcript')
  await mkdir(transcriptDir, { recursive: true })
  const finalJson = transcriptCachePath(outDir, range)
  // A second transcript call on the same video must not re-decode an hour of
  // audio on the CPU: reuse the sidecar when it is newer than the media.
  if (!force) {
    const cached = await readCachedTranscript(outDir, file, { range })
    // An explicit engine, model, language or translation request must not
    // silently reuse a transcript produced under different settings; auto
    // keeps whatever is on disk.
    if (cachedTranscriptMatches(cached, {
      engine: requireEngine,
      model: requestedModel ?? cfg.asrModel ?? null,
      language,
      translate: cfg.asrTranslate === true,
    })) {
      log(`reusing the cached transcript (${cached.cues.length} line(s), model ${cached.model})`)
      return {
        cues: cached.cues,
        rawCues: cached.rawCues ?? cached.cues.length,
        model: cached.model ?? 'unknown',
        engineId: cached.engineId === 'sensevoice' || cached.model === 'sensevoice' || /sensevoice/i.test(String(cached.engine ?? '')) ? 'sensevoice' : 'whisper',
        modelDownloaded: false,
        language: cached.language ?? (language || 'auto'),
        audioPath: cached.audioPath ?? null,
        jsonPath: finalJson,
        elapsedMs: Date.now() - started,
        cached: true,
      }
    }
  }
  const audioDir = join(outDir, 'audio')
  await mkdir(audioDir, { recursive: true })
  const audioPath = join(audioDir, rangeKey ? `asr-${rangeKey}.wav` : 'asr.wav')
  log(range ? `extracting 16 kHz mono audio for ${formatClock(range.start)}–${formatClock(range.end)} only` : 'extracting 16 kHz mono audio')
  await extractAudioCached(ff, file, audioPath, { signal, range })

  const [{ model, path: modelPath, downloaded }, binary] = await Promise.all([
    resolveAsrModel(cfg, requestedModel, { log, signal }),
    findWhisperBinary(cfg, { log, signal }),
  ])

  const prefix = join(transcriptDir, 'asr')
  const jsonPath = `${prefix}.json`
  await unlink(jsonPath).catch(() => {})

  const threads = Math.max(2, Math.min(8, Number(cfg.asrThreads) || 4))
  const prompt = whisperPrompt(cfg, language)
  let vadPath = null
  if (cfg.asrVad !== false) {
    // Two checks in parallel: the model download and the binary flag probe.
    const [downloadedVad, supportsVad] = await Promise.all([
      resolveVadModel(cfg, { log, signal }),
      whisperSupportsVad(binary, { log }),
    ])
    if (downloadedVad && supportsVad) {
      vadPath = downloadedVad
      log('VAD enabled (silero-v5.1.2)')
    } else {
      log('VAD unavailable; transcribing without it')
    }
  }
  const args = buildWhisperArgs({
    modelPath,
    audioPath,
    language,
    threads,
    prefix,
    prompt,
    vadPath,
    translate: cfg.asrTranslate === true,
  })
  log(`transcribing with ${model.id}${vadPath ? ' + VAD' : ''}`)
  const hasDeadline = Number.isFinite(Number(deadlineAt))
  const budgetLeft = () => Math.max(1, Number(deadlineAt) - Date.now())
  const budgetError = () => {
    const error = new Error('whisper.cpp transcription exceeded the timeout budget')
    error.code = 'E_TRANSCRIPT_TIMEOUT'
    return error
  }
  if (hasDeadline && Date.now() >= Number(deadlineAt)) throw budgetError()
  try {
    await run(binary, args, { signal, timeoutMs: Math.min(3 * 60 * 60_000, hasDeadline ? budgetLeft() : 3 * 60 * 60_000) })
  } catch (error) {
    // A timeout or cancellation is terminal: retrying without VAD would only
    // spend the remaining budget again.
    if (error?.code === 'E_TIMEOUT') throw Object.assign(budgetError(), { cause: error })
    if (error?.code === 'E_ABORTED' || signal?.aborted || (hasDeadline && Date.now() >= Number(deadlineAt))) throw error
    // A corrupt or mis-converted VAD model makes whisper exit early; retry
    // once without VAD before giving up on the whole transcription.
    if (!vadPath) throw error
    log(`whisper failed with VAD (${error.message}); retrying without it`)
    const retryArgs = buildWhisperArgs({
      modelPath,
      audioPath,
      language,
      threads,
      prefix,
      prompt,
      vadPath: null,
      translate: cfg.asrTranslate === true,
    })
    await unlink(jsonPath).catch(() => {})
    if (hasDeadline && Date.now() >= Number(deadlineAt)) throw budgetError()
    try {
      await run(binary, retryArgs, { signal, timeoutMs: Math.min(3 * 60 * 60_000, hasDeadline ? budgetLeft() : 3 * 60 * 60_000) })
    } catch (retryError) {
      if (retryError?.code === 'E_TIMEOUT') throw Object.assign(budgetError(), { cause: retryError })
      throw retryError
    }
  }

  let cues = []
  try {
    cues = parseWhisperJson(await readFile(jsonPath, 'utf8'))
  } catch (error) {
    throw new Error(`whisper did not produce a readable JSON transcript: ${error.message}`)
  }
  if (offset) cues = cues.map((cue) => ({ ...cue, from: cue.from + offset, to: cue.to + offset }))
  const merged = mergeCues(cues)
  const payload = {
    engineId: 'whisper',
    model: model.id,
    language: language || 'auto',
    createdAt: new Date().toISOString(),
    engine: `whisper.cpp ${WHISPER_RELEASE}`,
    vad: vadPath ? VAD_MODEL.id : null,
    prompt: prompt ?? null,
    translated: cfg.asrTranslate === true,
    segments: merged.length,
    rawSegments: cues.length,
    range: range ?? null,
    cues: merged,
  }
  const finalJsonPath = finalJson
  await writeJsonAtomic(finalJsonPath, payload)
  return {
    cues: merged,
    rawCues: cues.length,
    model: model.id,
    engineId: 'whisper',
    engine: `whisper.cpp ${WHISPER_RELEASE}`,
    modelDownloaded: downloaded,
    language: language || 'auto',
    range: range ?? null,
    audioPath,
    jsonPath: finalJsonPath,
    elapsedMs: Date.now() - started,
  }
}

function normalizeAsrRange(range, durationSec) {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return null
  const duration = Number(durationSec)
  const start = Math.max(0, range.start)
  const end = Number.isFinite(duration) && duration > 0 ? Math.min(duration, range.end) : range.end
  if (!(end > start) || end - start < 0.2) return null
  // A range covering essentially the whole file is just the full transcript.
  if (start <= 0.05 && (!Number.isFinite(duration) || end >= duration - 0.5)) return null
  return { start, end }
}

async function extractAudioCached(ff, file, audioPath, { signal, range = null }) {
  // Reuse the wav when it is newer than the media: a second digest on the same
  // video must not re-decode an hour of audio.
  try {
    const [media, audio] = await Promise.all([stat(file), stat(audioPath)])
    if (audio.size > 10_000 && audio.mtimeMs >= media.mtimeMs) return audioPath
  } catch {}
  return extractAudio(ff, file, audioPath, { signal, startSec: range?.start ?? null, endSec: range?.end ?? null })
}

/** Remove a downloaded whisper model to free disk space. */
export async function removeAsrModel(cfg, id) {
  const model = findAsrModel(id)
  if (!model) throw new Error(`unknown ASR model "${id}"`)
  const path = join(modelDir(cfg), model.file)
  let freed = 0
  try {
    const info = await stat(path)
    freed = info.size
    await unlink(path)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return { id: model.id, path, removed: freed > 0, freed }
}

/** Remove whisper.cpp binary + optional VAD model (used by cache cleanup). */
export async function removeWhisperRuntime(cfg) {
  let freed = 0
  for (const dir of [binDir(cfg), modelDir(cfg)]) {
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (dir === modelDir(cfg) && !/^ggml-silero/i.test(entry.name)) continue
      const target = join(dir, entry.name)
      try {
        const info = await stat(target)
        freed += info.isDirectory() ? 0 : info.size
        await rm(target, { recursive: true, force: true })
      } catch {}
    }
  }
  return { freed }
}

/** Engine catalogue for the panel / tool payload (cheap stat only). */
export function asrEngines() {
  return [
    { id: 'auto', label: '自动检测（优先共享 SenseVoice，其次 whisper.cpp）', available: true },
    { id: 'sensevoice', label: 'SenseVoice（共享 dsh-voice-mode 模型）', ...senseVoiceStatus() },
    { id: 'whisper', label: 'whisper.cpp（本插件独立模型）', available: true },
  ]
}

/**
 * Transcribe with the configured engine. `auto` prefers the shared SenseVoice
 * model (zero extra disk, better punctuation) and silently falls back to
 * whisper.cpp when the voice-mode model or sherpa-onnx is missing.
 */
export async function transcribeWithEngine(ff, file, options = {}) {
  const { cfg = {}, log = () => {} } = options
  const requested = String(options.engine || cfg.asrEngine || 'auto').toLowerCase()
  // Translation is a whisper.cpp-only feature (-tr). SenseVoice cannot translate,
  // so asking for translation always routes to whisper even under engine="auto".
  if (cfg.asrTranslate === true && requested !== 'whisper') {
    log('asrTranslate is enabled: whisper.cpp is used for translation')
    return transcribe(ff, file, { ...options, requireEngine: 'whisper' })
  }
  const normalizedRange = normalizeAsrRange(options.range, options.durationSec)
  const cache = await readCachedTranscript(options.outDir, file, { range: normalizedRange })
  if (cache && !options.force) {
    // A cached transcript is reused regardless of engine: re-decoding the
    // same audio would only burn CPU. Report the real producer.
    if (requested === 'auto') return transcribe(ff, file, options)
    if (transcriptEngineId(cache) === requested) {
      return requested === 'whisper'
        ? transcribe(ff, file, { ...options, requireEngine: 'whisper' })
        : transcribeSenseVoice(ff, file, options)
    }
  }
  if (requested === 'whisper') return transcribe(ff, file, { ...options, requireEngine: requested })
  const sense = senseVoiceStatus()
  if (requested === 'sensevoice' || requested === 'auto') {
    if (sense.available) {
      try {
        return await transcribeSenseVoice(ff, file, { ...options, requireEngine: requested })
      } catch (error) {
        // A timeout or cancellation means the shared budget is spent - falling
        // back to whisper would just start the clock again.
        if (error?.code === 'E_TRANSCRIPT_TIMEOUT' || error?.code === 'E_ABORTED') throw error
        if (requested === 'sensevoice') throw error
        log(`SenseVoice unavailable (${error.message}); falling back to whisper.cpp`)
      }
    } else if (requested === 'auto') {
      log('SenseVoice not available; using whisper.cpp')
    } else {
      throw new Error(sense.note || 'SenseVoice is not available')
    }
  }
  return transcribe(ff, file, { ...options, requireEngine: requested === 'auto' ? null : requested })
}

export { formatClock, mergeCues, readCachedTranscript, renderTranscriptText, shortHash, writeJsonAtomic }
