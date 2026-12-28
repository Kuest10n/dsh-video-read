/**
 * Shared SenseVoice engine (sherpa-onnx) for dsh-video-read.
 *
 * Why this exists: the DSH voice plugin (dsh-voice-mode) already keeps a
 * SenseVoice int8 model on disk (~229 MB) for local speech recognition, and
 * sherpa-onnx-node is already installed in the profile's node_modules. Reusing
 * that model instead of downloading a separate whisper.cpp model saves hundreds
 * of MB of disk and gives punctuation + ITN out of the box. Streaming zipformer
 * models in voice-mode are tuned for live microphone audio; the offline
 * SenseVoice model is the one that works well for arbitrary video audio.
 *
 * Nothing here downloads or modifies the shared model: it is read-only from
 * voice-mode's cache. If it is missing or sherpa-onnx is not installed, the
 * caller falls back to whisper.cpp.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { mkdir, stat } from 'node:fs/promises'
import { extractAudio } from './ffmpeg.js'
import {
  cachedTranscriptMatches,
  formatClock,
  mergeCues,
  readCachedTranscript,
  renderTranscriptText,
  shortHash,
  transcriptCachePath,
  transcriptEngineId,
  transcriptRangeKey,
  writeJsonAtomic,
} from './transcript.js'

const IS_WIN = platform() === 'win32'
/** voice-mode's pinned SenseVoice repository directory name. */
const SENSE_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'
const SENSE_VAD_FILE = join('csukuangfj', 'vad', 'silero_vad.onnx')
/** Languages SenseVoice labels itself; anything else falls back to auto. */
const SENSE_LANGS = new Set(['auto', 'zh', 'en', 'ja', 'ko', 'yue'])

export const SENSEVOICE_LABEL = 'SenseVoice (shared with dsh-voice-mode)'

/**
 * Candidate directories where dsh-voice-mode keeps its models, most explicit
 * first. Mirrors voice-mode's own default:
 *   Windows: %LOCALAPPDATA%/dsh-voice-mode/models
 *   Linux/macOS: ~/.cache/dsh-voice-mode/models
 */
export function voiceModeModelDirs() {
  const dirs = []
  if (process.env.DSH_VOICE_MODE_MODELS) dirs.push(String(process.env.DSH_VOICE_MODE_MODELS))
  if (IS_WIN && process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'dsh-voice-mode', 'models'))
  dirs.push(join(homedir(), '.cache', 'dsh-voice-mode', 'models'))
  if (!IS_WIN && process.env.XDG_DATA_HOME) dirs.push(join(process.env.XDG_DATA_HOME, 'dsh-voice-mode', 'models'))
  return [...new Set(dirs)]
}

function statSyncSafe(path) {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

/** Find a SenseVoice model directory under the voice-mode model roots. */
export function findSenseVoiceModel() {
  for (const root of voiceModeModelDirs()) {
    const direct = join(root, SENSE_REPO)
    const hit = checkSenseDir(direct)
    if (hit) return hit
  }
  return null
}

function checkSenseDir(dir) {
  for (const modelFile of ['model.int8.onnx', 'model.onnx']) {
    const modelPath = join(dir, modelFile)
    const tokensPath = join(dir, 'tokens.txt')
    const modelBytes = statSync(modelPath)?.size ?? 0
    const tokensBytes = statSync(tokensPath)?.size ?? 0
    if (modelBytes > 1_000_000 && tokensBytes > 1_000) {
      return {
        dir,
        modelPath,
        tokensPath,
        modelFile,
        modelBytes,
        tokensBytes,
        bytes: modelBytes + tokensBytes,
        repo: SENSE_REPO,
      }
    }
  }
  return null
}

/** Locate the Silero VAD model shipped inside voice-mode's cache (optional). */
export function findSharedVadModel() {
  for (const root of voiceModeModelDirs()) {
    const candidate = join(root, SENSE_VAD_FILE)
    const info = statSync(candidate)
    if (info && info.size > 100_000) return candidate
  }
  return null
}

/**
 * Candidate profile package.json locations for resolving sherpa-onnx-node.
 * The plugin itself declares no dependency: it borrows the module that
 * dsh-voice-mode installs into the active DSH profile.
 */
function profilePackageCandidates() {
  const out = []
  const profile = process.env.DSH_PROFILE
  const home = homedir()
  const profilesRoot = process.env.DSH_PROFILES_DIR || join(home, '.dsh', 'profiles')
  if (profile) out.push(join(profilesRoot, profile, 'package.json'))
  out.push(join(profilesRoot, 'desktop', 'package.json'))
  try {
    for (const entry of readdirSync(profilesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) out.push(join(profilesRoot, entry.name, 'package.json'))
    }
  } catch {}
  out.push(join(process.cwd(), 'package.json'))
  return [...new Set(out)]
}

let sherpaMemo = null
/**
 * Load sherpa-onnx-node from the active DSH profile. Returns null when the
 * package is not installed anywhere reachable (the caller degrades to whisper).
 * @returns {{sherpa: object, packagePath: string, version: string, native: boolean}|null}
 */
export function loadSherpa() {
  if (sherpaMemo !== null) return sherpaMemo
  for (const pkg of profilePackageCandidates()) {
    try {
      if (!existsSync(pkg)) continue
      const req = createRequire(pkg)
      const resolved = req.resolve('sherpa-onnx-node')
      const mod = req('sherpa-onnx-node')
      if (mod && typeof mod.OfflineRecognizer === 'function') {
        sherpaMemo = { sherpa: mod, packagePath: resolved, version: String(mod.version ?? ''), native: true }
        return sherpaMemo
      }
    } catch {}
  }
  // Last resort: the WASM build (same package family, no native addon).
  for (const pkg of profilePackageCandidates()) {
    try {
      if (!existsSync(pkg)) continue
      const req = createRequire(pkg)
      const mod = req('sherpa-onnx')
      if (mod && typeof mod.createOfflineRecognizer === 'function') {
        sherpaMemo = { sherpa: mod, packagePath: req.resolve('sherpa-onnx'), version: String(mod.version ?? ''), native: false }
        return sherpaMemo
      }
    } catch {}
  }
  sherpaMemo = false
  return sherpaMemo
}

/** Capability snapshot for the panel / detect payload (cheap, no spawns). */
export function senseVoiceStatus() {
  const model = findSenseVoiceModel()
  const loaded = loadSherpa()
  const vad = findSharedVadModel()
  const available = Boolean(model && loaded)
  return {
    id: 'sensevoice',
    label: SENSEVOICE_LABEL,
    available,
    modelDir: model?.dir ?? null,
    modelFile: model?.modelFile ?? null,
    modelBytes: model?.bytes ?? 0,
    shared: true,
    readOnly: true,
    vadPath: vad,
    sherpaVersion: loaded ? loaded.version : null,
    sherpaNative: loaded ? loaded.native : false,
    note: available
      ? `共享 dsh-voice-mode 的 SenseVoice 模型（${(model.bytes / 1048576).toFixed(0)} MB，无需重复下载）`
      : model
        ? '找到 SenseVoice 模型，但未找到 sherpa-onnx-node（dsh-voice-mode 未安装？）'
        : '未找到 dsh-voice-mode 的 SenseVoice 模型',
  }
}

export function normalizeSenseLanguage(language) {
  const lang = String(language ?? 'auto').trim().toLowerCase()
  if (SENSE_LANGS.has(lang)) return lang
  // Cantonese variants must be checked BEFORE the generic zh prefix: zh-HK,
  // zh-yue and zh-yue-HK are all Cantonese, not Mandarin.
  if (lang === 'yue' || lang.startsWith('zh-hk') || lang.startsWith('zh-yue') || lang.startsWith('yue-')) return 'yue'
  if (lang.startsWith('zh')) return 'zh'
  if (lang.startsWith('en')) return 'en'
  if (lang.startsWith('ja')) return 'ja'
  if (lang.startsWith('ko')) return 'ko'
  return 'auto'
}

/** True when SenseVoice can honour the requested language without guessing. */
export function senseVoiceSupportsLanguage(language) {
  const lang = String(language ?? 'auto').trim().toLowerCase()
  return normalizeSenseLanguage(lang) !== 'auto' || lang === '' || lang === 'auto'
}

/**
 * Pure: split a waveform into speech-ish segments for offline decoding.
 *
 * SenseVoice is an utterance-level model (it reads the whole waveform it is
 * handed and returns one text). Long videos must therefore be cut into chunks.
 * This lightweight energy gate avoids feeding minutes of silence to the model
 * (silence is where SenseVoice starts inventing tags) and keeps each chunk
 * within ~28 s so timestamps stay meaningful. Timestamps are the chunk bounds,
 * which is why cue.from/to are approximate.
 */
export function splitPcmForSenseVoice(samples, sampleRate = 16_000, { maxChunkSec = 28, minSpeechSec = 0.25, padSec = 0.2, frameMs = 50, rmsFloor = 0.006 } = {}) {
  const frame = Math.max(1, Math.round((sampleRate * frameMs) / 1000))
  const total = samples.length
  if (!total) return []
  // 1) frame-level RMS speech mask.
  const mask = []
  for (let i = 0; i < total; i += frame) {
    let sum = 0
    const end = Math.min(total, i + frame)
    for (let j = i; j < end; j += 1) sum += samples[j] * samples[j]
    mask.push(Math.sqrt(sum / Math.max(1, end - i)) >= rmsFloor)
  }
  const frameSec = frame / sampleRate
  // 2) collect runs of speech separated by silence >= 0.45 s.
  const silenceGap = Math.round(0.45 / frameSec)
  const segs = []
  let runStart = -1
  let lastSpeech = -1
  for (let f = 0; f < mask.length; f += 1) {
    if (mask[f]) {
      if (runStart < 0) runStart = f
      lastSpeech = f
    } else if (runStart >= 0 && f - lastSpeech >= silenceGap) {
      segs.push([runStart * frameSec, (lastSpeech + 1) * frameSec])
      runStart = -1
      lastSpeech = -1
    }
  }
  if (runStart >= 0) segs.push([runStart * frameSec, (lastSpeech + 1) * frameSec])
  // 3) merge tiny runs into neighbours when the gap is small; split long ones.
  const pad = padSec
  const out = []
  let current = null
  const flush = () => {
    if (!current) return
    if (current[1] - current[0] >= minSpeechSec) out.push(current)
    current = null
  }
  for (const [a, b] of segs) {
    const start = Math.max(0, a - pad)
    const end = Math.min(total / sampleRate, b + pad)
    if (!current) {
      current = [start, end]
    } else if (end - current[0] <= maxChunkSec) {
      current[1] = end
    } else {
      flush()
      current = [start, end]
    }
  }
  flush()
  // 4) split anything longer than maxChunkSec into equal pieces.
  const final = []
  for (const [start, end] of out) {
    const span = end - start
    if (span <= maxChunkSec) {
      final.push({ from: start, to: end })
      continue
    }
    const pieces = Math.ceil(span / maxChunkSec)
    const step = span / pieces
    for (let k = 0; k < pieces; k += 1) final.push({ from: start + k * step, to: start + (k + 1) * step })
  }
  return final
}

/** Strip SenseVoice metadata tags (<|en|>, <|BGM|>, <|EMO_...|>) from text. */
export function cleanSenseText(raw) {
  let text = String(raw ?? '')
  text = text.replace(/<\|[^|>]*\|>/g, ' ')
  text = text.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  // Drop pure punctuation / stray markers.
  if (!/[\p{L}\p{N}]/u.test(text)) return ''
  return text
}

/** Convert decoded SenseVoice texts into cue objects (pure, testable). */
export function buildSenseCues(decoded) {
  const cues = []
  for (const item of decoded) {
    const text = cleanSenseText(item.text)
    if (!text) continue
    const from = Math.max(0, Number(item.from) || 0)
    const to = Number(item.to) > from ? Number(item.to) : from + 1
    cues.push({ from, to, text })
  }
  return cues.sort((a, b) => a.from - b.from)
}

function readWaveViaSherpa(sherpa, file) {
  if (typeof sherpa.readWave === 'function') return sherpa.readWave(file)
  throw new Error('sherpa-onnx build has no readWave()')
}

function createRecognizer(sherpa, loaded, { modelPath, tokensPath, language, threads }) {
  const config = {
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: modelPath,
        language,
        useInverseTextNormalization: 1,
      },
      tokens: tokensPath,
      numThreads: Math.max(1, Math.min(8, Number(threads) || 4)),
      provider: 'cpu',
      debug: 0,
    },
  }
  if (loaded.native) return new sherpa.OfflineRecognizer(config)
  return sherpa.createOfflineRecognizer(config)
}

function decodeChunk(sherpa, recognizer, loaded, samples, sampleRate) {
  const stream = recognizer.createStream()
  try {
    if (loaded.native) stream.acceptWaveform({ sampleRate, samples })
    else stream.acceptWaveform(sampleRate, samples)
    recognizer.decode(stream)
    const result = recognizer.getResult(stream)
    return result ?? {}
  } finally {
    try { stream.free?.() } catch {}
  }
}

function normalizeSenseRange(range, durationSec) {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return null
  const duration = Number(durationSec)
  const start = Math.max(0, range.start)
  const end = Number.isFinite(duration) && duration > 0 ? Math.min(duration, range.end) : range.end
  if (!(end > start) || end - start < 0.2) return null
  if (start <= 0.05 && (!Number.isFinite(duration) || end >= duration - 0.5)) return null
  return { start, end }
}

async function extractAudioCached(ff, file, audioPath, { signal, range = null }) {
  try {
    const [media, audio] = await Promise.all([stat(file), stat(audioPath)])
    if (audio.size > 10_000 && audio.mtimeMs >= media.mtimeMs) return audioPath
  } catch {}
  return extractAudio(ff, file, audioPath, { signal, startSec: range?.start ?? null, endSec: range?.end ?? null })
}

/**
 * Transcribe a media file with the shared SenseVoice engine.
 *
 * @param {object} ff resolved ffmpeg descriptor ({ ffmpeg })
 * @param {string} file media file to transcribe
 * @param {object} options { cfg, language, outDir, signal, log, force }
 * @returns {Promise<{cues:Array, rawCues:number, model:string, engineId:string, engine:string,
 *   modelDownloaded:boolean, language:string, audioPath:string, jsonPath:string,
 *   elapsedMs:number, cached?:boolean}>}
 */
export async function transcribeSenseVoice(ff, file, options = {}) {
  const { cfg = {}, language = 'auto', outDir, signal, log = () => {}, force = false, deadlineAt = null } = options
  const started = Date.now()
  if (!ff?.available) {
    const error = new Error('ffmpeg is required to extract audio for transcription')
    error.code = 'E_FFMPEG_MISSING'
    throw error
  }
  if (!outDir) throw new Error('transcribeSenseVoice requires outDir')
  const range = normalizeSenseRange(options.range, options.durationSec)
  const rangeKey = transcriptRangeKey(range)
  const offset = range?.start ?? 0
  const transcriptDir = join(outDir, 'transcript')
  await mkdir(transcriptDir, { recursive: true })
  const finalJson = transcriptCachePath(outDir, range)
  const wantedLang = normalizeSenseLanguage(language)
  if (wantedLang === 'auto' && String(language ?? '').trim().toLowerCase() !== 'auto' && String(language ?? '').trim() !== '') {
    log(`SenseVoice only supports zh/en/ja/ko/yue; requested language "${language}" falls back to auto-detection`)
  }
  if (!force) {
    const cached = await readCachedTranscript(outDir, file, { range })
    if (cached && cachedTranscriptMatches(cached, { engine: 'sensevoice', language: wantedLang })) {
      log(`reusing the cached transcript (${cached.cues.length} line(s), model ${cached.model})`)
      return {
        cues: cached.cues,
        rawCues: cached.rawCues ?? cached.cues.length,
        model: cached.model ?? 'sensevoice',
        engineId: 'sensevoice',
        engine: cached.engine ?? 'sherpa-onnx SenseVoice',
        modelDownloaded: false,
        language: cached.language ?? wantedLang,
        audioPath: cached.audioPath ?? null,
        jsonPath: finalJson,
        elapsedMs: Date.now() - started,
        cached: true,
      }
    }
  }
  const model = findSenseVoiceModel()
  const loaded = loadSherpa()
  if (!model) {
    const error = new Error('SenseVoice model was not found in dsh-voice-mode\'s cache')
    error.code = 'E_SENSEVOICE_MODEL_MISSING'
    throw error
  }
  if (!loaded) {
    const error = new Error('sherpa-onnx-node is not installed in the DSH profile (needed for the shared SenseVoice engine)')
    error.code = 'E_SHERPA_MISSING'
    throw error
  }
  const audioDir = join(outDir, 'audio')
  await mkdir(audioDir, { recursive: true })
  const audioPath = join(audioDir, rangeKey ? `asr-${rangeKey}.wav` : 'asr.wav')
  log(range ? `extracting 16 kHz mono audio for ${formatClock(range.start)}–${formatClock(range.end)} only` : 'extracting 16 kHz mono audio')
  await extractAudioCached(ff, file, audioPath, { signal, range })

  const wave = readWaveViaSherpa(loaded.sherpa, audioPath)
  const samples = wave?.samples
  if (!samples || !samples.length) throw new Error('the extracted audio track is empty')
  const sampleRate = Number(wave.sampleRate) || 16_000
  const chunks = splitPcmForSenseVoice(samples, sampleRate)
  const threads = Math.max(2, Math.min(8, Number(cfg.asrThreads) || 4))
  log(`transcribing with SenseVoice (${chunks.length} speech chunk(s), ${(samples.length / sampleRate).toFixed(1)}s audio)`)
  const recognizer = createRecognizer(loaded.sherpa, loaded, {
    modelPath: model.modelPath,
    tokensPath: model.tokensPath,
    language: wantedLang,
    threads,
  })
  const deadline = Number(deadlineAt)
  const hasDeadline = Number.isFinite(deadline) && deadline > 0
  const decoded = []
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      if (signal?.aborted) {
        const error = new Error('transcription was cancelled')
        error.code = 'E_ABORTED'
        throw error
      }
      // gtcrn/sherpa decoding is synchronous, so a timer cannot interrupt this
      // loop. Check the wall-clock deadline directly before each chunk.
      if (hasDeadline && Date.now() >= deadline) {
        const error = new Error(`SenseVoice transcription exceeded the timeout budget after ${i}/${chunks.length} chunk(s)`)
        error.code = 'E_TRANSCRIPT_TIMEOUT'
        throw error
      }
      const chunk = chunks[i]
      const startSample = Math.max(0, Math.floor(chunk.from * sampleRate))
      const endSample = Math.min(samples.length, Math.ceil(chunk.to * sampleRate))
      if (endSample - startSample < sampleRate * 0.1) continue
      const slice = samples.subarray(startSample, endSample)
      const result = decodeChunk(loaded.sherpa, recognizer, loaded, slice, sampleRate)
      decoded.push({ from: chunk.from, to: chunk.to, text: result.text ?? '' })
      log(`SenseVoice: chunk ${i + 1}/${chunks.length}`)
    }
  } finally {
    try { recognizer.free?.() } catch {}
  }
  let rawCues = buildSenseCues(decoded)
  if (offset) rawCues = rawCues.map((cue) => ({ ...cue, from: cue.from + offset, to: cue.to + offset }))
  const merged = mergeCues(rawCues)
  const engineLabel = `sherpa-onnx SenseVoice (shared with dsh-voice-mode)`
  const payload = {
    engineId: 'sensevoice',
    model: 'sensevoice',
    language: wantedLang,
    createdAt: new Date().toISOString(),
    engine: engineLabel,
    sharedWith: 'dsh-voice-mode',
    modelDir: model.dir,
    translated: false,
    chunks: chunks.length,
    segments: merged.length,
    rawSegments: rawCues.length,
    range: range ?? null,
    cues: merged,
  }
  await writeJsonAtomic(finalJson, payload)
  return {
    cues: merged,
    rawCues: rawCues.length,
    model: 'sensevoice',
    engineId: 'sensevoice',
    engine: engineLabel,
    modelDownloaded: false,
    language: wantedLang,
    range: range ?? null,
    audioPath,
    jsonPath: finalJson,
    elapsedMs: Date.now() - started,
  }
}

/** Human-readable one-line transcript summary for a sense transcript. */
export function renderSenseTranscript(cues, opts) {
  return renderTranscriptText(cues, opts)
}

// Re-exported so existing imports from lib/asr.js keep working unchanged.
export { formatClock, mergeCues, readCachedTranscript, renderTranscriptText, shortHash, transcriptEngineId, writeJsonAtomic }
