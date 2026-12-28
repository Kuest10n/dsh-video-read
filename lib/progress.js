/**
 * Run progress + persisted user settings shared by the capture pipeline and the
 * settings panel.
 *
 * Progress is one small, throttled JSON file under the cache root, so the
 * browser half can poll it over HTTP without a stream protocol and without the
 * host keeping per-run state in memory. The API is handle-based: `startRun`
 * returns a handle that `updateRun`/`finishRun` must present, so a stale run
 * can never overwrite the snapshot of a newer one.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const WRITE_INTERVAL_MS = 400
const MAX_STAGE_ENTRIES = 200
const MAX_RUN_LOG_BYTES = 256 * 1024
const MAX_RUN_LOG_FILES = 30
const MAX_RUN_LOG_TOTAL_BYTES = 8 * 1024 * 1024

/** Effective cache root: plugin option, else the per-user default. */
export function cacheRoot(cfg = {}) {
  const configured = typeof cfg?.cacheDir === 'string' ? cfg.cacheDir.trim() : ''
  if (configured) return configured
  return join(homedir(), '.dsh', 'cache', 'dsh-video-read')
}

/** Path of the panel-written user settings layer. */
export function settingsPath(cfg = {}) {
  return join(cacheRoot(cfg), 'settings.json')
}

/** Path of the latest run progress snapshot. */
export function progressPath(cfg = {}) {
  return join(cacheRoot(cfg), 'progress.json')
}

/** Durable per-run log: survives the active snapshot being replaced. */
export function runLogPath(cfg = {}, runId) {
  const value = String(runId ?? '')
  if (!/^run-[a-zA-Z0-9_-]{1,96}$/.test(value)) return null
  return join(cacheRoot(cfg), 'logs', `${value}.log`)
}

/** Keep run metadata useful without persisting URL credentials or local folders. */
export function safeSourceLabel(source) {
  const value = String(source ?? '').trim()
  if (!value) return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      let publicId = ''
      if (/^(?:www\.)?bilibili\.com$/i.test(url.hostname)) {
        const match = url.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10}|av\d+)\/?$/i)
        publicId = match?.[1] ?? ''
      } else if (/^(?:www\.)?youtube\.com$/i.test(url.hostname)) {
        const pathMatch = url.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})\/?$/)
        if (pathMatch) publicId = pathMatch[1]
        else if (url.pathname === '/watch') {
          const queryId = url.searchParams.get('v') ?? ''
          if (/^[A-Za-z0-9_-]{11}$/.test(queryId)) publicId = queryId
        }
      } else if (/^youtu\.be$/i.test(url.hostname)) {
        const match = url.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/)
        publicId = match?.[1] ?? ''
      }
      // Signed direct-media URLs can carry credentials in query OR path. Keep
      // only allow-listed public video IDs; all other URL paths are omitted.
      return `${url.protocol}//${url.host}${publicId ? `/video/${publicId}` : ''}`.slice(0, 200)
    }
  } catch {}
  return 'local file'
}

function safeErrorText(error) {
  return safeLogLine(String(error?.message ?? error ?? 'unknown error')).slice(0, 1000)
}

function safeLogLine(line) {
  const urls = []
  const protectedUrls = String(line).replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
    const index = urls.push(safeSourceLabel(url)) - 1
    return `DSHURLTOKEN${index}END`
  })
  // A path may contain spaces. Fail closed to the end of its line rather
  // than leave the suffix of an unquoted path visible in details or logs.
  // URLs are protected first so their separators do not look like POSIX paths.
  return protectedUrls
    .replace(/\\\\[^\\/\r\n]+\\[^\r\n]*/g, '[local path]')
    .replace(/\b[A-Z]:\\[^\r\n]*/gi, '[local path]')
    .replace(/(?<![A-Za-z0-9:])\/[^\r\n"'<>:]*/g, '[local path]')
    .replace(/DSHURLTOKEN(\d+)END/g, (_token, index) => urls[Number(index)] ?? '[url]')
}

const SAFE_ERROR_CODES = new Set([
  'E_ABORTED', 'E_ASR_EMPTY', 'E_BILIBILI_API', 'E_DISK_FULL', 'E_DOWNLOAD', 'E_DRM', 'E_EXEC_NOT_FOUND',
  'E_FILE_NOT_FOUND', 'E_FFMPEG_MISSING', 'E_NEEDS_COOKIE', 'E_NO_LLM', 'E_NO_RUN', 'E_NO_SPRITE',
  'E_NO_TEXT', 'E_OCR_EMPTY', 'E_PLAYLIST', 'E_PRIVATE_URL', 'E_RISK_CONTROL', 'E_SEGMENTED',
  'E_SENSEVOICE_MODEL_MISSING', 'E_SHERPA_MISSING', 'E_TEXT_EMPTY', 'E_TOO_LONG', 'E_TIMEOUT', 'E_TRANSCRIPT_TIMEOUT',
  'E_VIP_CONTENT', 'E_YTDLP_MISSING',
])

function safeErrorCode(error) {
  const code = String(error?.code ?? '').trim()
  return SAFE_ERROR_CODES.has(code) ? code : ''
}

function recordWriteFailure(run, kind, error) {
  if (!run) return
  const code = safeErrorCode(error)
  const key = kind === 'progress' ? 'progressPersisted' : 'logPersisted'
  run.diagnostics[key] = false
  const warning = `${kind === 'progress' ? 'progress snapshot' : 'run log'} write failed${code ? ` (${code})` : ''}`
  if (!run.diagnostics.warnings.includes(warning)) run.diagnostics.warnings.push(warning)
  run.value.diagnostics = { ...run.diagnostics, warnings: [...run.diagnostics.warnings] }
}

function diagnosticsOf(handle) {
  const run = handle?._run
  return run ? { ...run.diagnostics, warnings: [...run.diagnostics.warnings] } : { progressPersisted: true, logPersisted: true, warnings: [] }
}

/** Diagnostics that remain available even when the progress file itself failed. */
export function runDiagnostics(handle) {
  return diagnosticsOf(handle)
}

function appendLog(handle, line) {
  if (!handle?.logPath) return
  const run = handle._run
  try {
    mkdirSync(join(handle.logPath, '..'), { recursive: true })
    const entry = Buffer.from(`[${new Date().toISOString()}] ${safeLogLine(line).slice(0, 2_000)}\n`, 'utf8')
    let existingBytes = 0
    try { existingBytes = statSync(handle.logPath).size } catch {}
    if (existingBytes + entry.length > MAX_RUN_LOG_BYTES) {
      const keepBytes = Math.max(0, MAX_RUN_LOG_BYTES - entry.length - 64)
      let prior = Buffer.alloc(0)
      let fd = null
      try {
        fd = openSync(handle.logPath, 'r')
        const tail = Buffer.alloc(Math.min(existingBytes, keepBytes))
        const bytesRead = readSync(fd, tail, 0, tail.length, Math.max(0, existingBytes - tail.length))
        prior = tail.subarray(0, bytesRead)
      } catch {} finally {
        if (fd !== null) {
          try { closeSync(fd) } catch {}
        }
      }
      const tail = prior.subarray(Math.max(0, prior.length - keepBytes))
      writeFileSync(handle.logPath, Buffer.concat([Buffer.from('[earlier run-log lines truncated]\n'), tail, entry]))
    } else {
      appendFileSync(handle.logPath, entry)
    }
  } catch (error) {
    recordWriteFailure(run, 'log', error)
  }
}

/** Bound retained log count and total bytes; never remove the active run. */
function pruneRunLogs(directory, keepPath = null) {
  let entries = []
  try {
    entries = readdirSync(directory)
      .filter((name) => /^run-[a-zA-Z0-9_-]+\.log$/.test(name))
      .map((name) => {
        const path = join(directory, name)
        try {
          const info = statSync(path)
          return info.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs } : null
        } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
  } catch { return }
  let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0)
  let retained = entries.length
  for (const entry of entries) {
    if (retained <= MAX_RUN_LOG_FILES && totalBytes <= MAX_RUN_LOG_TOTAL_BYTES) break
    if (entry.path === keepPath) continue
    try {
      unlinkSync(entry.path)
      retained -= 1
      totalBytes -= entry.size
    } catch {}
  }
}

/** Tail of a run log (bounded), for the status tool and structured failures. */
export function readRunLog(cfg = {}, runId, maxChars = 4_000) {
  const file = runLogPath(cfg, runId)
  if (!file || !existsSync(file)) return null
  let fd = null
  try {
    const size = statSync(file).size
    const charLimit = Math.max(500, Math.min(20_000, Math.round(Number(maxChars) || 4_000)))
    const byteLimit = Math.max(2_048, Math.min(80_000, Math.ceil(charLimit * 4)))
    fd = openSync(file, 'r')
    const buffer = Buffer.alloc(Math.min(size, byteLimit))
    const bytesRead = readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length))
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const tail = `${size > byteLimit ? '…' : ''}${text.slice(-charLimit)}`
    return safeLogLine(tail)
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
  }
}

/** Latest persisted snapshot, or null. */
export function readLatestRun(cfg = {}) {
  const memory = latestRun?.dir === cacheRoot(cfg) ? latestRun.value : null
  const disk = readJsonFile(progressPath(cfg))
  const snapshot = memory && (!disk || disk.runId !== memory.runId || Date.parse(memory.updatedAt) >= Date.parse(disk.updatedAt))
    ? memory
    : disk
  if (!snapshot) return null
  return {
    ...snapshot,
    source: safeSourceLabel(snapshot.source),
    title: typeof snapshot.title === 'string' ? safeLogLine(snapshot.title).slice(0, 160) : null,
    detail: typeof snapshot.detail === 'string' ? safeLogLine(snapshot.detail).slice(0, 1_000) : snapshot.detail,
    error: snapshot.error == null ? snapshot.error : safeLogLine(snapshot.error).slice(0, 1_000),
    errorCode: safeErrorCode({ code: snapshot.errorCode }) || null,
    diagnostics: snapshot.diagnostics && typeof snapshot.diagnostics === 'object'
      ? {
          ...snapshot.diagnostics,
          warnings: Array.isArray(snapshot.diagnostics.warnings)
            ? snapshot.diagnostics.warnings.map((warning) => safeLogLine(warning).slice(0, 1_000))
            : [],
        }
      : snapshot.diagnostics,
  }
}

/** Status text must refer only to fields the progress snapshot actually stores. */
export function runStatusNote(snapshot, requested = false) {
  if (!snapshot) return requested
    ? 'no live snapshot for this run id; showing its persisted log tail'
    : 'no run record found'
  if (!snapshot.done) return 'the latest run is still in progress; phases update while it works'
  if (snapshot.phase === 'done') return 'the latest run finished'
  if (snapshot.phase === 'partial') {
    return 'the latest run returned a partial/degraded result; inspect run.outcome and diagnostics.warnings, then check the originating video_read result notes for text-channel details (not persisted in this run snapshot)'
  }
  return `the latest run ended with an error (${snapshot.errorCode ?? 'E_TOOL'}): ${snapshot.error ?? ''}`
}

/** Read one JSON file, returning null for a missing or malformed file. */
export function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** One in-flight run handle; only the newest run is ever written. */
let active = null
let latestRun = null
let timer = null

function flush(immediate) {
  if (!active) return
  const write = () => {
    timer = null
    const run = active
    if (!run) return
    run.value.updatedAt = new Date().toISOString()
    try {
      mkdirSync(run.dir, { recursive: true })
      const target = join(run.dir, 'progress.json')
      const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(tmp, JSON.stringify(run.value, null, 2), { flag: 'wx' })
      try {
        renameSync(tmp, target)
      } catch (error) {
        try { rmSync(tmp, { force: true }) } catch {}
        throw error
      }
    } catch (error) {
      recordWriteFailure(run, 'progress', error)
    }
  }
  if (immediate) {
    if (timer) clearTimeout(timer)
    timer = null
    write()
    return
  }
  if (timer) return
  timer = setTimeout(write, WRITE_INTERVAL_MS)
  if (typeof timer.unref === 'function') timer.unref()
}

/**
 * Start one run and publish its first snapshot.
 *
 * The handle also carries a small in-memory stage log: a tool that returns only
 * after minutes (ASR, a long download) can then tell the caller what happened
 * instead of just how it ended. It is deliberately NOT persisted — progress.json
 * stays the single small snapshot the panel polls.
 * @returns {{runId: string, dir: string, startedAt: number, stages: Array}|null}
 */
export function startRun({ cfg, source, artifactsDir = null, mode = 'even', maxFrames = null, title = null } = {}) {
  const dir = cacheRoot(cfg)
  const now = new Date().toISOString()
  const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const logPath = runLogPath(cfg, runId)
  const diagnostics = { progressPersisted: true, logPersisted: true, warnings: [] }
  active = {
    dir,
    logPath,
    diagnostics,
    value: {
      runId,
      source: safeSourceLabel(source),
      title: title ? String(title).slice(0, 160) : null,
      mode,
      maxFrames,
      artifactsDir,
      phase: 'starting',
      detail: null,
      bytes: 0,
      totalBytes: null,
      frames: 0,
      startedAt: now,
      finishedAt: null,
      done: false,
      error: null,
      errorCode: null,
      logPath,
      diagnostics,
      updatedAt: now,
    },
  }
  const handle = { runId, dir, startedAt: Date.now(), stages: [], logPath, cfg, _run: active }
  latestRun = active
  pruneRunLogs(join(dir, 'logs'), logPath)
  appendLog(handle, `START run=${runId} mode=${mode} source=${safeSourceLabel(source)} maxFrames=${maxFrames ?? '-'}`)
  // The start line creates the new log after the pre-run prune; prune again so
  // the count includes (and protects) this active file.
  pruneRunLogs(join(dir, 'logs'), logPath)
  flush(true)
  return handle
}

/** A fresh handle for the currently active run, or null when no run is active. */
export function currentRun() {
  return active ? { runId: active.value.runId, dir: active.dir } : null
}

/** True when `handle` still identifies the active run. */
function owns(handle) {
  return Boolean(active && handle && active.value.runId === handle.runId)
}

/** Advance the phase, optionally with a short human detail or counters. */
export function updateRun(handle, phase, patch = {}) {
  if (!owns(handle)) return
  const value = active.value
  if (typeof phase === 'string' && phase) value.phase = phase
  const detail = patch && typeof patch.detail === 'string' ? safeLogLine(patch.detail).slice(0, 1_000) : null
  if (patch && typeof patch === 'object') {
    if (patch.detail !== undefined) value.detail = detail
    if (patch.artifactsDir) value.artifactsDir = patch.artifactsDir
    if (typeof patch.bytes === 'number') value.bytes = patch.bytes
    if (typeof patch.totalBytes === 'number' && patch.totalBytes > 0) value.totalBytes = patch.totalBytes
    if (typeof patch.frames === 'number') value.frames = patch.frames
  }
  // The in-memory stage log is what a long tool returns to its caller, so it
  // must record the phase transitions the model would otherwise never see.
  if (handle && Array.isArray(handle.stages) && typeof phase === 'string' && phase) {
    handle.stages.push({
      stage: phase,
      detail,
      atMs: Date.now() - (handle.startedAt ?? Date.now()),
    })
    // A long ASR/download run can emit thousands of detail lines; the stage
    // log travels back to the caller in the tool result, so keep it bounded.
    if (handle.stages.length > MAX_STAGE_ENTRIES) handle.stages.splice(0, handle.stages.length - MAX_STAGE_ENTRIES)
    appendLog(handle, `${phase}${detail ? ` — ${detail}` : ''}`)
  }
  flush(phase === 'done' || phase === 'error')
}

/**
 * Report streamed download bytes (called from the shared download helper).
 * Accepts a run handle as the first argument, or the legacy (bytes, total)
 * shape for callers that have not been migrated. A handle must still own the
 * active run, so a slow download from a previous run cannot clobber a new one.
 */
export function noteBytes(handleOrReceived, totalOrReceived, legacyTotal) {
  // `null` is the no-active-run handle from currentRun(); treating it as a
  // handle (not as a numeric byte count) is what makes noteBytes(null, 0, n)
  // a no-op instead of accidentally reporting into a newer run.
  const hasHandle = typeof handleOrReceived === 'object'
  const handle = hasHandle ? handleOrReceived : currentRun()
  const received = hasHandle ? totalOrReceived : handleOrReceived
  const totalBytes = hasHandle ? legacyTotal : totalOrReceived
  if (!owns(handle) || !Number.isFinite(received)) return
  active.value.bytes = received
  if (typeof totalBytes === 'number' && totalBytes > 0) active.value.totalBytes = totalBytes
  flush(false)
}

/** Close the run identified by `handle`; an error marks a failed run. */
export function finishRun(handle, { ok = true, partial = false, error = null, frames = null, artifactsDir = null } = {}) {
  if (!owns(handle)) return diagnosticsOf(handle)
  const value = active.value
  value.phase = ok ? (partial ? 'partial' : 'done') : 'error'
  value.done = true
  value.outcome = ok ? (partial ? 'partial' : 'succeeded') : 'failed'
  value.error = ok ? null : safeErrorText(error)
  value.errorCode = ok ? null : safeErrorCode(error) || null
  if (typeof frames === 'number') value.frames = frames
  if (artifactsDir) value.artifactsDir = artifactsDir
  value.finishedAt = new Date().toISOString()
  appendLog(handle, ok
    ? `${partial ? 'PARTIAL' : 'DONE'} frames=${value.frames} elapsedMs=${Date.now() - (handle.startedAt ?? Date.now())}`
    : `ERROR ${value.errorCode ?? ''} ${value.error}`.trim())
  flush(true)
  latestRun = active
  active = null
  return diagnosticsOf(handle)
}

/** Read the persisted user settings layer (never throws). */
export function readSettings(cfg = {}) {
  const value = readJsonFile(settingsPath(cfg))
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/** Invalidate the cached settings snapshot so the next read hits the disk. */
export function invalidateSettingsCache() {
  settingsMemo = { at: 0, value: null }
}

let settingsMemo = { at: 0, value: null }
const SETTINGS_MEMO_MS = 5_000

/**
 * Read the persisted user settings layer with a short process-local memo.
 * Panel GETs hit this on every poll; the settings file changes rarely, so a
 * 5s memo removes the per-poll disk read without observable staleness.
 */
export function readSettingsMemo(cfg = {}) {
  const now = Date.now()
  if (settingsMemo.value && now - settingsMemo.at < SETTINGS_MEMO_MS) return settingsMemo.value
  const value = readSettings(cfg)
  settingsMemo = { at: now, value }
  return value
}

/**
 * Merge a patch into the persisted user settings layer and return the result.
 * The whole read-merge-write runs synchronously, so concurrent callers in this
 * process cannot interleave; cross-process writers are protected by a UUID temp
 * name plus an exclusive ('wx') create, so two writers can never share a temp
 * file and atomically replace each other's content.
 */
export function persistSettings(cfg = {}, patch = {}) {
  const next = { ...readSettings(cfg), ...patch }
  mkdirSync(cacheRoot(cfg), { recursive: true })
  const target = settingsPath(cfg)
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', flag: 'wx' })
  try {
    renameSync(tmp, target)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw error
  }
  invalidateSettingsCache()
  return next
}
