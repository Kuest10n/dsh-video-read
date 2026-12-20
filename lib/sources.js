/**
 * Turn a user-facing source (local path or Bilibili URL) into a normalized
 * descriptor: metadata, subtitle cues, a local media file, and an artifact dir.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'

import {
  classifyUrl,
  resolveBilibili,
  unsupportedMessage,
  writeCacheMeta,
} from './bilibili.js'
import { parseAss, parseSrtOrVtt } from './frames.js'
import { newestMtime } from './cache.js'
import { probeMedia, resolveFfmpeg } from './ffmpeg.js'
import { parseChapters } from './export.js'
import { downloadToFile, fetchWithDeadline } from './net.js'
import { resolveYoutube } from './youtube.js'

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.flv', '.avi', '.m4v', '.ts', '.m2ts', '.wmv', '.mpg', '.mpeg', '.ogv',
])
const SUBTITLE_EXTENSIONS = ['.srt', '.vtt', '.ass']
const ARTIFACT_DIR = '.video-read'
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Refuse a media download early when the target volume cannot hold the byte
 * cap. Competing plugins deleted freshly downloaded files because a size-based
 * prune raced them; failing before the transfer starts is cheaper and honest.
 */
export async function assertDiskSpace(dir, needBytes) {
  let stats
  try {
    stats = await statfs(dir)
  } catch {
    try {
      stats = await statfs(dirname(dir))
    } catch {
      return
    }
  }
  const available = Number(stats.bavail) * Number(stats.bsize)
  if (!Number.isFinite(available) || available <= 0) return
  if (available < needBytes) {
    const error = new Error(
      `not enough disk space for the media download: need about ${Math.ceil(needBytes / 1_000_000)} MB, ` +
        `only ${Math.floor(available / 1_000_000)} MB free on the volume of ${dir}; ` +
        `free space, prune the cache, or lower maxMediaBytes`,
    )
    error.code = 'E_DISK_FULL'
    throw error
  }
}

export function isUrl(input) {
  return /^https?:\/\//i.test(String(input).trim())
}

/**
 * Turn a remote title into a single safe Windows/POSIX path segment: strips
 * control/format characters and separators, collapses runs, trims leading and
 * trailing dots/spaces, and rejects reserved device names.
 */
export function sanitizeSlug(value) {
  const slug = String(value ?? '')
    .normalize('NFKC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
    .slice(0, 48)
  if (!slug || WINDOWS_RESERVED.test(slug)) return 'video'
  return slug
}

function shortHash(value) {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, 10)
}

const MIN_MAX_MEDIA_BYTES = 1_000_000
const MAX_MAX_MEDIA_BYTES = 20_000_000_000
const DEFAULT_MAX_MEDIA_BYTES = 1_200_000_000

/** Clamp the panel's maxMediaBytes option to its declared safe range. */
function clampMaxMediaBytes(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_MEDIA_BYTES
  return Math.min(MAX_MAX_MEDIA_BYTES, Math.max(MIN_MAX_MEDIA_BYTES, Math.round(parsed)))
}

/** Read the cache validators a direct-media server exposes, if any. */
function directMediaIdentityFromResponse(response) {
  const header = (name) => {
    const value = response.headers?.get?.(name)
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }
  return { etag: header('etag'), lastModified: header('last-modified') }
}

function directMediaIdentityFromRecord(record) {
  return {
    etag: typeof record?.etag === 'string' && record.etag.trim() ? record.etag.trim() : null,
    lastModified:
      typeof record?.lastModified === 'string' && record.lastModified.trim() ? record.lastModified.trim() : null,
  }
}

/**
 * A cached file is only trusted when the validators it was saved with still
 * match the current remote representation. Compare only fields present on both
 * sides: many servers omit ETag/Last-Modified on HEAD, and treating that as a
 * mismatch would needlessly redownload on every call. `current` is null when
 * every probe failed, so the normal size/URL/magic checks still decide reuse.
 */
function directMediaIdentityMatches(recorded, current) {
  if (!current) return true
  const old = directMediaIdentityFromRecord(recorded)
  for (const key of ['etag', 'lastModified']) {
    if (old[key] && current[key] && old[key] !== current[key]) return false
  }
  return true
}

/**
 * Fetch just the validators of the current remote representation, without
 * downloading the media. Every redirect hop is re-checked by the public-URL
 * guard and any response body is cancelled immediately. A host that rejects
 * HEAD/Range simply yields no identity, which never breaks cache reuse.
 */
async function probeDirectMediaIdentity(source, { signal } = {}) {
  for (const attempt of [
    { method: 'HEAD', headers: undefined },
    { method: 'GET', headers: { 'user-agent': BROWSER_UA, accept: '*/*', range: 'bytes=0-0' } },
  ]) {
    let response = null
    try {
      response = await fetchWithDeadline(source, {
        method: attempt.method,
        headers: attempt.headers,
        signal,
        timeoutMs: 10_000,
        validateUrl: assertPublicUrlResolvesPublicly,
      })
      if (response.ok) return directMediaIdentityFromResponse(response)
    } catch {
      // Identity validation is best-effort; try the next bounded probe.
    } finally {
      try { await response?.body?.cancel?.() } catch {}
    }
  }
  return null
}

/** Schemeless Bilibili/b23.tv inputs are normalized to https before use. */
const SCHEMELESS_BILIBILI = /^(?:(?:www|m|mobile)\.)?bilibili\.com\/|^b23\.tv\//i

async function resolveLocalPath(ctx, source, cwd, signal) {
  // Never swallow DSH fs-policy errors: a restricted/read-only session must not
  // be able to read arbitrary local videos just because the plugin falls back
  // to a raw path join. The fallback exists only for host-less unit tests.
  if (ctx?.fs?.resolve && ctx?.fs?.processPath) {
    const target = await ctx.fs.resolve(source, { cwd, signal })
    const absolute = await ctx.fs.processPath(target, { signal })
    if (!absolute) throw new Error(`could not resolve local path: ${source}`)
    return absolute
  }
  return isAbsolute(source) ? source : resolve(cwd, source)
}

async function findSidecarSubtitle(filePath) {
  const dir = dirname(filePath)
  const base = basename(filePath, extname(filePath))
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
  const candidates = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (!SUBTITLE_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext))) continue
    // Require an exact stem boundary: "talk.zh.srt" belongs to talk.mp4, but
    // "talk2.zh.srt" or "another.srt" must not be picked up by prefix matching.
    if (!name.toLowerCase().startsWith(`${base.toLowerCase()}.`)) continue
    candidates.push(name)
  }
  if (!candidates.length) return null
  const lower = (name) => name.toLowerCase()
  candidates.sort((a, b) => {
    const score = (name) => {
      const value = lower(name)
      if (value.includes('.zh')) return 1
      if (value.endsWith('.srt')) return 2
      if (value.endsWith('.vtt')) return 3
      return 4
    }
    return score(a) - score(b) || a.localeCompare(b)
  })
  const chosen = join(dir, candidates[0])
  try {
    const info = await stat(chosen)
    if (info.size > 5_000_000) return null
    const text = await readFile(chosen, 'utf8')
    const ext = extname(chosen).toLowerCase()
    const cues = ext === '.ass' ? parseAss(text) : parseSrtOrVtt(text)
    return { path: chosen, cues, format: ext.slice(1) }
  } catch {
    return null
  }
}

function artifactsDir(cwd, stem, key) {
  return join(cwd, ARTIFACT_DIR, `${sanitizeSlug(stem)}-${shortHash(key)}`)
}

/**
 * Keep <workspace>/.video-read/ from being committed by accident and prune
 * artifact directories older than cacheTtlDays (best effort; never fatal).
 */
export async function prepareArtifactsBase(cwd, cfg = {}, log = () => {}) {
  const base = join(cwd, ARTIFACT_DIR)
  try {
    await mkdir(base, { recursive: true })
    const ignore = join(base, '.gitignore')
    try {
      await stat(ignore)
    } catch {
      await writeFile(ignore, '# generated by dsh-video-read; ignore cached media\n*\n!.gitignore\n', 'utf8')
    }
    if (cfg.pruneArtifacts === false) return
    const ttlDays = Number(cfg.cacheTtlDays)
    const ttlMs = (Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : 14) * 86_400_000
    const cutoff = Date.now() - ttlMs
    let removed = 0
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(base, entry.name)
      try {
        // A source directory's own mtime does not change when frames are
        // written into an existing frames/<runId>/ tree. Use the same bounded
        // recursive freshness check as video_cache and keep the directory when
        // the walk is truncated (fail safe).
        const { mtime, truncated } = await newestMtime(path)
        if (!truncated && mtime > 0 && mtime < cutoff) {
          await rm(path, { recursive: true, force: true })
          removed += 1
        }
      } catch {}
    }
    if (removed) log(`pruned ${removed} artifact director${removed === 1 ? 'y' : 'ies'} older than ${ttlMs / 86_400_000} days`)
  } catch {}
}

async function persistJson(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await rename(tmp, file)
}

async function persistRecords(meta, artifacts, timeline) {
  await mkdir(artifacts, { recursive: true })
  const { cues, ...rest } = meta.subtitles ?? {}
  await persistJson(join(artifacts, 'meta.json'), {
    ...meta,
    subtitles: { ...rest, count: Array.isArray(cues) ? cues.length : 0 },
  })
  if (timeline?.cues?.length) await persistJson(join(artifacts, 'timeline.json'), timeline.cues)
}

async function resolveLocal(source, options) {
  const { ctx, cwd, signal, ff, artifactsBase } = options
  const filePath = await resolveLocalPath(ctx, source, cwd, signal)
  let info
  try {
    info = await stat(filePath)
  } catch {
    const error = new Error(
      `local file not found: ${filePath} (pass an absolute path or a path relative to the workspace)`,
    )
    error.code = 'E_FILE_NOT_FOUND'
    throw error
  }
  if (!info.isFile()) throw new Error(`not a regular file: ${filePath}`)
  const ext = extname(filePath).toLowerCase()
  if (!VIDEO_EXTENSIONS.has(ext)) {
    throw new Error(`unsupported local file extension "${ext || '(none)'}"; expected one of: ${[...VIDEO_EXTENSIONS].join(', ')}`)
  }
  const key = `${filePath}|${info.size}|${info.mtimeMs}`
  const cacheDir = artifactsDir(artifactsBase, basename(filePath, ext), key)
  await mkdir(cacheDir, { recursive: true })

  const notes = []
  let probe = null
  if (ff?.available) {
    try {
      probe = await probeMedia(ff, filePath, { signal })
    } catch (error) {
      throw new Error(`could not read media metadata: ${error.message} (is the file corrupt or unsupported?)`)
    }
  } else {
    notes.push(ff?.note ?? 'ffmpeg/ffprobe unavailable; duration and streams could not be probed')
  }
  if (probe && !probe.hasVideo) throw new Error(`local file has no video stream: ${filePath}`)
  const sidecar = await findSidecarSubtitle(filePath)
  if (sidecar) notes.push(`subtitle sidecar: ${basename(sidecar.path)} (${sidecar.format}, ${sidecar.cues.length} cues)`)
  const chapters = parseChapters(probe?.chapters, probe?.durationSec ?? 0)
  if (chapters.length) notes.push(`${chapters.length} chapter(s) from the container metadata`)
  const meta = {
    kind: 'local',
    input: source,
    filePath,
    title: basename(filePath),
    durationSec: probe?.durationSec ?? 0,
    width: probe?.width ?? null,
    height: probe?.height ?? null,
    hasAudio: probe?.hasAudio ?? null,
    hasVideo: probe?.hasVideo ?? null,
    videoCodec: probe?.videoCodec ?? null,
    sizeBytes: info.size,
    resolvedAt: new Date().toISOString(),
    cached: false,
    chapters,
    subtitles: {
      cues: sidecar?.cues ?? [],
      languages: sidecar ? [sidecar.format] : [],
      status: sidecar?.cues?.length ? 'ok' : 'none',
      reason: sidecar?.cues?.length ? null : 'no-subs',
      source: 'sidecar-file',
      note: sidecar
        ? `${sidecar.cues.length} cue(s) from the sidecar file ${basename(sidecar.path)}`
        : 'no subtitle sidecar was found next to this file (looked for .srt/.vtt/.ass with the same name)',
    },
    notes,
    artifactsDir: cacheDir,
    cacheDir,
  }
  await persistRecords(meta, cacheDir, meta.subtitles)
  return meta
}

async function resolveBilibiliSource(source, options) {
  const { cfg, cwd, signal, ff, download, artifactsBase, log } = options
  const cookieFile = cfg.cookieFile
  const quality = Number(cfg.bilibiliQuality) || 64
  const limits = {
    maxVideoMinutes: Number(cfg.maxVideoMinutes) || 180,
    maxMediaBytes: clampMaxMediaBytes(cfg.maxMediaBytes),
  }
  // One metadata pass is enough for probe; a download reuses it instead of
  // repeating view/nav/subtitle calls.
  const first = await resolveBilibili(source, {
    cookieFile,
    signal,
    download: false,
    // A probe must really probe: ask playurl for the stream list so hasVideo /
    // hasAudio / resolution are facts, not nulls.
    probeStreams: !download,
    ff,
    log,
    quality,
    ...limits,
  })
  // The artifact directory is keyed by video *and part*: a multi-part collection
  // must never reuse the cached source.mp4 of another episode.
  const mediaKey = `${first.bvid}|p${first.page ?? 1}|cid${first.cid ?? ''}`
  const dir = artifactsDir(artifactsBase, first.title, mediaKey)
  await mkdir(dir, { recursive: true })
  first.artifactsDir = dir
  first.cacheDir = dir
  let meta = first
  const cached = join(dir, 'source.mp4')
  let cachedAt = null
  try {
    const info = await stat(cached)
    if (info.size > 10_000) {
      let recorded = null
      try {
        recorded = JSON.parse(await readFile(join(dir, 'source.json'), 'utf8'))
      } catch {}
      // The qn/bilibiliQuality is part of the cache identity: changing quality
      // must redownload instead of replaying an older rendition's source.mp4.
      const recordedQn = Number(recorded?.bilibiliQuality ?? recorded?.qn)
      const identityMatches =
        recorded &&
        recorded.bvid === first.bvid &&
        Number(recorded.cid) === Number(first.cid) &&
        Number(recorded.page ?? 1) === Number(first.page ?? 1) &&
        Number.isFinite(recordedQn) &&
        recordedQn === quality
      if (identityMatches) {
        // Trust the cached media only when its recorded size still matches.
        const expected = Number(recorded.bytes)
        if (!Number.isFinite(expected) || Math.abs(expected - info.size) <= Math.max(4096, expected * 0.01)) {
          cachedAt = info
        }
      }
    }
  } catch {}
  if (download) {
    if (cachedAt) {
      meta = {
        ...first,
        filePath: cached,
        cached: true,
        sizeBytes: cachedAt.size,
        quality: `qn=${quality}`,
        notes: [...first.notes, `reused cached download (${(cachedAt.size / 1024 / 1024).toFixed(1)} MB)`],
      }
    } else {
      log(`downloading ${first.bvid} (${first.title})`)
      meta = await resolveBilibili(source, {
        cookieFile,
        signal,
        download: true,
        ff,
        log,
        quality,
        cacheDir: dir,
        existing: first,
        wbiMixin: first.wbiMixin ?? null,
        ...limits,
      })
      meta.artifactsDir = dir
      meta.cacheDir = dir
      meta.notes = [...(meta.notes ?? []), 'media cached under the workspace .video-read directory']
    }
  } else if (cachedAt) {
    // A probe on an already-downloaded video must say so: reporting
    // mediaFile:null and cached:false is what made callers download twice.
    meta = {
      ...first,
      cachedFile: cached,
      cached: true,
      sizeBytes: cachedAt.size,
      notes: [...first.notes, `cached media is available locally (${(cachedAt.size / 1024 / 1024).toFixed(1)} MB)`],
    }
  }
  const mediaPath = meta.filePath ?? meta.cachedFile ?? null
  if (mediaPath && ff?.available) {
    try {
      const probe = await probeMedia(ff, mediaPath, { signal })
      meta.durationSec = probe.durationSec || meta.durationSec
      meta.width = probe.width
      meta.height = probe.height
      meta.hasAudio = probe.hasAudio
      meta.hasVideo = probe.hasVideo
      meta.videoCodec = probe.videoCodec
      meta.sizeBytes = (await stat(mediaPath)).size
    } catch (error) {
      meta.notes.push(`probe of downloaded media failed: ${error.message}`)
    }
  }
  if (meta.hasVideo === undefined) meta.hasVideo = null
  if (meta.hasAudio === undefined) meta.hasAudio = null
  meta.resolvedAt = new Date().toISOString()
  if (meta.cached === undefined) meta.cached = false
  if (!meta.width && first.dimension) {
    meta.width = Number(first.dimension.width) || null
    meta.height = Number(first.dimension.height) || null
  }
  meta.artifactsDir = dir
  meta.cacheDir = dir
  await persistRecords(meta, dir, meta.subtitles)
  // Only record a byte count when a real file backs it. Writing bytes:null from
  // a probe used to poison the cache: the next run compared against 0 and
  // redownloaded a file that was already there.
  const recordedBytes = Number.isFinite(meta.sizeBytes) ? meta.sizeBytes : cachedAt ? cachedAt.size : null
  await writeCacheMeta(dir, 'source.json', {
    bvid: meta.bvid,
    cid: meta.cid,
    page: meta.page ?? 1,
    title: meta.title,
    webpageUrl: meta.webpageUrl,
    bytes: recordedBytes,
    cached: Boolean(meta.cached),
    bilibiliQuality: quality,
    qn: quality,
    quality: `qn=${quality}`,
    resolvedAt: new Date().toISOString(),
  })
  return meta
}

/** Resolve one yt-dlp-supported URL into the shared descriptor shape. */
async function resolveYoutubeSource(source, options) {
  const { cfg, download, artifactsBase, ff, signal, log } = options
  const kind = options.kind ?? 'youtube'
  const first = await resolveYoutube(source, { cfg, signal, download: false, kind })
  const dir = artifactsDir(artifactsBase, first.title, `${kind === 'youtube' ? 'youtube' : 'ytdlp'}-${first.videoId ?? shortHash(source)}`)
  await mkdir(dir, { recursive: true })
  first.artifactsDir = dir
  first.cacheDir = dir
  let meta = first
  if (download) {
    meta = await resolveYoutube(source, { cfg, signal, ff, cacheDir: dir, download: true, log, kind })
    meta.artifactsDir = dir
    meta.cacheDir = dir
    meta.notes = [...(meta.notes ?? []), 'media cached under the workspace .video-read directory']
  }
  if (meta.filePath && ff?.available) {
    try {
      const probe = await probeMedia(ff, meta.filePath, { signal })
      meta.durationSec = probe.durationSec || meta.durationSec
      meta.width = probe.width
      meta.height = probe.height
      meta.hasAudio = probe.hasAudio
      meta.hasVideo = probe.hasVideo
      meta.sizeBytes = (await stat(meta.filePath)).size
      // Chapters can come from either the page extractor or the container;
      // the container is authoritative once we have the real file.
      const probed = parseChapters(probe?.chapters, probe?.durationSec ?? 0)
      if (probed.length) meta.chapters = probed
      else if (!Array.isArray(meta.chapters) || !meta.chapters.length) meta.chapters = probed
    } catch (error) {
      meta.notes.push(`probe of downloaded media failed: ${error.message}`)
    }
  }
  if (!Array.isArray(meta.chapters)) meta.chapters = parseChapters(meta.chapters, meta.durationSec ?? 0)
  if (meta.hasVideo === undefined) meta.hasVideo = null
  meta.resolvedAt = new Date().toISOString()
  if (meta.cached === undefined) meta.cached = false
  meta.artifactsDir = dir
  meta.cacheDir = dir
  await persistRecords(meta, dir, meta.subtitles)
  await writeCacheMeta(dir, 'source.json', {
    kind,
    videoId: meta.videoId,
    title: meta.title,
    webpageUrl: meta.webpageUrl,
    bytes: meta.sizeBytes ?? null,
    resolvedAt: new Date().toISOString(),
  })
  return meta
}

/**
 * Reject URLs that could reach the local machine or a private network before
 * they are handed to yt-dlp.
 * @param {string} url
 * @returns {URL}
 */
export function assertPublicHttpUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`invalid URL: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('only http(s) links are supported')
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (isPrivateAddress(host)) {
    const error = new Error(privateAddressError(host))
    error.code = 'E_PRIVATE_URL'
    throw error
  }
  return parsed
}

/** True for loopback/private/link-local/reserved hostnames and IP literals. */
export function isPrivateAddress(host) {
  // URL.hostname keeps IPv6 brackets; strip them plus any zone id.
  const value = String(host).toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  if (!value) return true
  if (value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local')) return true
  if (isIP(value) === 4) return isPrivateIpv4(value)
  if (isIP(value) === 6) {
    const mapped = ipv6MappedIpv4(value)
    if (mapped) return isPrivateIpv4(mapped)
    return isPrivateIpv6(value)
  }
  // Bare IPv6-looking strings that the URL parser could hand us.
  if (value.includes(':')) {
    const mapped = ipv6MappedIpv4(value)
    if (mapped) return isPrivateIpv4(mapped)
    return isPrivateIpv6(value)
  }
  return false
}

function isPrivateIpv4(value) {
  const [a, b, c] = value.split('.').map(Number)
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10/8
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 CGNAT
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 TEST-NET-1
    (a === 192 && b === 168) || // 192.168/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18/15 benchmark
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3
    (a >= 224 && a <= 239) || // multicast
    a >= 240 // reserved / broadcast
  )
}

function isPrivateIpv6(value) {
  const groups = expandIpv6(value)
  if (!groups) return /^(?:f[cd]|fe[89ab])[0-9a-f]{2}:/i.test(value)
  const [g0] = groups
  if (groups.every((group) => group === 0)) return true // ::
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true // ::1
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  return false
}

/** Expand an IPv6 literal into 8 numeric hextets (null when unparseable). */
function expandIpv6(value) {
  const text = value.includes('%') ? value.slice(0, value.indexOf('%')) : value
  if (text.includes('.')) return null // mixed forms handled by ipv6MappedIpv4
  const halves = text.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = 8 - left.length - right.length
  if (halves.length === 1) {
    if (left.length !== 8) return null
    return left.map((part) => parseInt(part, 16))
  }
  if (fill < 0) return null
  const groups = [...left, ...Array(fill).fill('0'), ...right].map((part) => parseInt(part, 16))
  return groups.some((group) => !Number.isFinite(group)) ? null : groups
}

/** Return the embedded IPv4 address for ::ffff:a.b.c.d / ::ffff:7f00:1 styles. */
function ipv6MappedIpv4(value) {
  if (value.includes('.')) {
    const tail = value.slice(value.lastIndexOf(':') + 1)
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail) ? tail : null
  }
  const groups = expandIpv6(value)
  if (!groups) return null
  const [g5, g6, g7] = [groups[5], groups[6], groups[7]]
  if (groups.slice(0, 5).some((group) => group !== 0)) return null
  if (g5 !== 0 && g5 !== 0xffff) return null
  return [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff].join('.')
}

function privateAddressError(host) {
  return /^\d|:/.test(host)
    ? `refusing to fetch a private address: ${host}`
    : `refusing to fetch a local host: ${host}`
}

/**
 * Like assertPublicHttpUrl, but also resolves the hostname and rejects names
 * that resolve to loopback/private/link-local addresses (DNS-based SSRF).
 * @param {string} url
 * @returns {Promise<URL>}
 */
export async function assertPublicUrlResolvesPublicly(url) {
  const parsed = assertPublicHttpUrl(url)
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(host)) return parsed
  let addresses
  try {
    addresses = await lookup(host, { all: true, verbatim: true })
  } catch (error) {
    throw new Error(`could not resolve ${host}: ${error.message}`)
  }
  if (!addresses.length) throw new Error(`no address found for ${host}`)
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      const error = new Error(`refusing to fetch ${host}: it resolves to a private address (${entry.address})`)
      error.code = 'E_PRIVATE_URL'
      throw error
    }
  }
  return parsed
}

/**
 * Resolve any supported source into a normalized descriptor.
 * @param {object} options
 * @param {string} options.source user input
 * @param {boolean} options.download whether the media file must be present
 * @returns {Promise<object>} descriptor with metadata, cues, filePath and artifactsDir
 */
const DRM_HOSTS = [
  'netflix.com',
  'disneyplus.com',
  'hulu.com',
  'iqiyi.com',
  'v.qq.com',
  'youku.com',
  'wetv.vip',
  'primevideo.com',
  'hbomax.com',
  'max.com',
]
const DRM_MESSAGE =
  'this platform is DRM-protected; dsh-video-read does not bypass DRM and cannot read it. ' +
  'Use your own downloaded copy (local file) for content you are allowed to watch, or read a non-DRM source.'

function assertNotDrm(url) {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return
  }
  if (DRM_HOSTS.some((entry) => host === entry || host.endsWith(`.${entry}`))) {
    const error = new Error(`unsupported source: ${host} — ${DRM_MESSAGE}`)
    error.code = 'E_DRM'
    throw error
  }
}

const DIRECT_MEDIA_EXTENSIONS = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.flv', '.avi', '.ts'])
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/**
 * Return the lowercase video extension when the URL path looks like a direct
 * media file (`https://host/path/clip.mp4?token=...`), else null.
 * @param {string} url
 * @returns {string | null}
 */
export function directMediaExtension(url) {
  try {
    const ext = extname(new URL(url).pathname).toLowerCase()
    return DIRECT_MEDIA_EXTENSIONS.has(ext) ? ext : null
  } catch {
    return null
  }
}

/** Reject downloads whose first bytes are obviously text (HTML/JSON error pages). */
async function assertLooksLikeMedia(filePath) {
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const head = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '').trimStart()
    if (/^[<{[]/.test(head)) {
      throw new Error(
        'the URL returned text (HTML/JSON) instead of video data; pass a direct media link or a page URL yt-dlp supports',
      )
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Download a direct media URL without yt-dlp.
 *
 * Uses fetch defaults first because some static hosts (media.w3.org) answer 403
 * when a non-browser UA/referer combination is sent; a browser-UA retry covers
 * CDNs that require it. Every redirect hop is re-validated against the public
 * URL guard so a public link cannot be bounced into the local network (SSRF).
 */
async function resolveDirectMedia(source, options) {
  const { cfg = {}, artifactsBase, ff, signal, download = true, log = () => {} } = options
  await assertPublicUrlResolvesPublicly(source)
  const parsed = new URL(source)
  const ext = directMediaExtension(source) ?? '.mp4'
  const title = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? 'video') || 'video'
  const dir = artifactsDir(artifactsBase, title, `url-${shortHash(source)}`)
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, `source${ext}`)
  const maxBytes = Number(cfg.maxMediaBytes) > 0 ? cfg.maxMediaBytes : 1_200_000_000
  // A cached direct download is only reused when it is still the same URL and
  // still the byte count recorded for it; a truncated file left by a crash must
  // not be mistaken for complete media.
  let cachedMeta = null
  try {
    cachedMeta = JSON.parse(await readFile(join(dir, 'source.json'), 'utf8'))
  } catch {}
  let cached = false
  if (existsSync(filePath)) {
    const info = await stat(filePath)
    cached =
      info.size > 0 &&
      cachedMeta?.kind === 'direct' &&
      cachedMeta?.webpageUrl === source &&
      Number(cachedMeta?.bytes) === info.size
  }
  if (download && !cached) {
    log('direct media: downloading the URL')
    try {
      await downloadToFile(source, filePath, {
        signal,
        idleTimeoutMs: 45_000,
        maxBytes,
        validateUrl: assertPublicUrlResolvesPublicly,
      })
    } catch (error) {
      log(`direct media: retrying with a browser user agent (${error.message})`)
      await downloadToFile(source, filePath, {
        signal,
        idleTimeoutMs: 45_000,
        maxBytes,
        validateUrl: assertPublicUrlResolvesPublicly,
        headers: { 'user-agent': BROWSER_UA, accept: '*/*' },
      })
    }
    await assertLooksLikeMedia(filePath)
  }
  let cacheNote = null
  // A cached file is only reused after the same magic-byte sanity check a fresh
  // download gets: a crash-truncated file or a CDN error page saved under the
  // final name must not turn into a permanent “successful” probe.
  if (cached) {
    try {
      await assertLooksLikeMedia(filePath)
    } catch (error) {
      await rm(filePath, { force: true }).catch(() => {})
      cached = false
      cacheNote = `discarded an unusable cached download (${error.message})`
    }
  }
  const hasFile = existsSync(filePath)
  const meta = {
    kind: 'direct',
    input: source,
    webpageUrl: source,
    videoId: null,
    title,
    owner: null,
    durationSec: 0,
    width: null,
    height: null,
    hasAudio: null,
    hasVideo: null,
    sizeBytes: hasFile ? (await stat(filePath)).size : null,
    subtitles: {
      cues: [],
      languages: [],
      status: 'none',
      reason: 'no-subs',
      source: 'direct-url',
      note: 'a direct media URL carries no subtitle track; only sidecar or generated text can help',
    },
    notes: [
      'downloaded directly from the URL (no yt-dlp needed)',
      ...(cacheNote ? [cacheNote] : []),
    ],
    filePath: hasFile ? filePath : null,
    cacheDir: dir,
    artifactsDir: dir,
    cached,
  }
  // Probe a cached download even when this call asked for metadata only, so a
  // repeated `video_probe` reports the real duration instead of 00:00.
  if (hasFile && ff?.available) {
    try {
      const probe = await probeMedia(ff, filePath, { signal })
      meta.durationSec = probe.durationSec
      meta.width = probe.width
      meta.height = probe.height
      meta.hasAudio = probe.hasAudio
      meta.hasVideo = probe.hasVideo
      meta.chapters = parseChapters(probe?.chapters, probe?.durationSec ?? 0)
    } catch (error) {
      meta.notes.push(`probe of the downloaded media failed: ${error.message}`)
    }
  }
  if (!Array.isArray(meta.chapters)) meta.chapters = []
  await persistRecords(meta, dir, meta.subtitles)
  await writeCacheMeta(dir, 'source.json', {
    kind: 'direct',
    bytes: meta.sizeBytes,
    webpageUrl: source,
    resolvedAt: new Date().toISOString(),
  })
  return meta
}

export async function resolveSource(options) {
  const { cfg = {}, cwd, signal, download = true, log = () => {}, ctx, onEvent } = options
  const source = String(options.source ?? '').trim()
  if (!source) throw new Error('source is required: pass a Bilibili URL or a local video path')
  // The panel accepts 1 MB..20 GB; do not let a malformed persisted value bypass
  // the byte cap or demand an impossible amount of free space.
  const effectiveCfg = { ...cfg, maxMediaBytes: clampMaxMediaBytes(cfg.maxMediaBytes) }
  const artifactsBase = cwd
  await prepareArtifactsBase(artifactsBase, effectiveCfg, log)
  // First-use runs pay a one-time ffmpeg (and possibly yt-dlp) download here;
  // surface it as a panel phase before any media work starts.
  const ff = await resolveFfmpeg(effectiveCfg, { signal, log, onEvent })
  if (ff.downloaded) onEvent?.({ type: 'runtime', detail: 'ffmpeg ready' })
  const isRemoteDownload = download !== false && (isUrl(source) || SCHEMELESS_BILIBILI.test(source))
  // Media lands in the workspace cache; only remote downloads need the volume
  // precheck. Local files and metadata-only calls never write a large new file
  // and must not fail just because the cache volume is nearly full.
  if (isRemoteDownload) {
    await assertDiskSpace(join(artifactsBase, ARTIFACT_DIR), effectiveCfg.maxMediaBytes)
  }
  let meta
  if (isUrl(source)) {
    assertNotDrm(source)
    const classified = classifyUrl(source)
    if (!classified) throw new Error(`invalid URL: ${source}`)
    if (directMediaExtension(source)) {
      meta = await resolveDirectMedia(source, { cfg: effectiveCfg, cwd, signal, ff, download, artifactsBase, log })
    } else if (classified.kind === 'bilibili' || classified.kind === 'bilibili-short') {
      meta = await resolveBilibiliSource(source, { cfg: effectiveCfg, cwd, signal, ff, download, artifactsBase, log })
    } else if (classified.kind === 'youtube') {
      meta = await resolveYoutubeSource(source, { cfg: effectiveCfg, cwd, signal, ff, download, artifactsBase, log, kind: 'youtube', onEvent })
    } else if (classified.kind === 'unknown') {
      // Generic web fallback: yt-dlp supports far more sites than the plugin
      // special-cases. Refuse local/private hosts (including DNS-resolved ones)
      // before handing it a URL.
      await assertPublicUrlResolvesPublicly(source)
      meta = await resolveYoutubeSource(source, { cfg: effectiveCfg, cwd, signal, ff, download, artifactsBase, log, kind: 'yt-dlp', onEvent })
    } else {
      throw new Error(unsupportedMessage(classified.kind))
    }
  } else if (SCHEMELESS_BILIBILI.test(source)) {
    // Both bilibili.com/... and b23.tv/... need a scheme; without it new URL()
    // rejects b23.tv short links before resolveBilibili can expand them.
    const normalized = `https://${source.replace(/^\/+/, '')}`
    meta = await resolveBilibiliSource(normalized, {
      cfg: effectiveCfg,
      cwd,
      signal,
      ff,
      download,
      artifactsBase,
      log,
    })
  } else {
    meta = await resolveLocal(source, { ctx, cwd, signal, ff, artifactsBase })
  }
  meta.ffmpeg = ff
  return meta
}

export { persistJson }
