/**
 * Workspace artifact cache accounting for dsh-video-read.
 *
 * Every read writes under <workspace>/.video-read/<source-id>/ with frames,
 * shots, sprites and the cached media file. This module measures that tree and
 * prunes whole source directories past a TTL. It never touches anything outside
 * the .video-read root.
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

/**
 * One walk for size and newest mtime. The directory's own mtime does not
 * change when frames are written into an existing `frames/<runId>/` tree, so
 * root mtime alone can mark an active run as stale. The walk is bounded so a
 * pathological cache stays cheap; a truncated walk reports `truncated: true`.
 */
export async function scanDir(dir, cap = 5000) {
  let bytes = 0
  let newest = 0
  let visited = 0
  const queue = [dir]
  while (queue.length) {
    const current = queue.pop()
    let info
    try {
      info = await stat(current)
    } catch {}
    newest = Math.max(newest, info?.mtimeMs || 0)
    visited += 1
    if (visited >= cap) return { bytes, mtime: newest, truncated: true }
    let entries = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) queue.push(join(current, entry.name))
      else if (entry.isFile()) {
        visited += 1
        if (visited >= cap) return { bytes, mtime: newest, truncated: true }
        try {
          const file = await stat(join(current, entry.name))
          bytes += file.size
          newest = Math.max(newest, file.mtimeMs || 0)
        } catch {}
      }
    }
  }
  return { bytes, mtime: newest, truncated: false }
}

/**
 * Find the newest mtime in a source directory (kept for callers that only
 * need the timestamp; the walk itself is shared with the size scan).
 */
export async function newestMtime(dir, cap = 5000) {
  const { mtime, truncated } = await scanDir(dir, cap)
  return { mtime, truncated }
}

/**
 * Measure the cache without modifying it.
 * @param {string} rootDir - the workspace .video-read directory.
 * @param {{ttlDays?:number, maxBytes?:number, now?:number}} [options]
 */
export async function cacheStatus(rootDir, { ttlDays = 14, maxBytes = 0, now = Date.now() } = {}) {
  const root = resolve(String(rootDir))
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { rootDir: root, exists: false, dirCount: 0, totalBytes: 0, staleBytes: 0, ttlDays, maxBytes, overCapacity: false, dirs: [] }
  }
  const ttlMs = Math.max(0, Number(ttlDays) || 0) * 24 * 3600 * 1000
  const dirs = []
  let totalBytes = 0
  let staleBytes = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(root, entry.name)
    let bytes = 0
    let mtime = 0
    let truncated = false
    try {
      const activity = await scanDir(path)
      mtime = activity.mtime
      truncated = activity.truncated
      bytes = activity.bytes
    } catch {}
    totalBytes += bytes
    // A bounded walk that could not see every descendant must fail safe: keep
    // the directory rather than prune a run whose newest frame was not visited.
    const stale = ttlMs > 0 && !truncated ? now - mtime > ttlMs : false
    if (stale) staleBytes += bytes
    dirs.push({ name: entry.name, bytes, updatedAt: new Date(mtime || now).toISOString(), updatedAtMs: mtime || 0, stale })
  }
  dirs.sort((a, b) => b.bytes - a.bytes)
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : 0
  return {
    rootDir: root,
    exists: true,
    dirCount: dirs.length,
    totalBytes,
    staleBytes,
    ttlDays,
    maxBytes: cap,
    overCapacity: cap > 0 && totalBytes > cap,
    dirs,
  }
}

/**
 * Delete source directories older than the TTL (or preview with dryRun).
 * @param {string} rootDir - must be a directory named .video-read.
 * @param {{ttlDays?:number, maxBytes?:number, dryRun?:boolean, now?:number, protect?:string[]}} [options]
 *   maxBytes: when the cache is still above this size after TTL pruning, the
 *   least-recently-used source directories are removed until it fits.
 *   protect: directory names (basenames) that must never be removed — the run
 *   that is being produced right now.
 */
export async function pruneCache(rootDir, { ttlDays = 14, maxBytes = 0, dryRun = false, now = Date.now(), protect = [] } = {}) {
  const root = resolve(String(rootDir))
  if (basename(root) !== '.video-read') {
    throw new Error(`refusing to prune ${root}: expected a directory named .video-read`)
  }
  // ttl_days = 0 must not silently disable pruning: an explicit zero either
  // means "delete everything" or it is a typo, so require an unambiguous value.
  if (!(Number(ttlDays) > 0)) {
    throw new Error('ttl_days must be a positive number of days (use a large value to keep entries longer)')
  }
  const status = await cacheStatus(root, { ttlDays, maxBytes, now })
  const protectedNames = new Set((Array.isArray(protect) ? protect : []).map((name) => String(name)))
  const removed = []
  let removedBySize = 0
  let removedBytes = 0
  for (const dir of status.dirs) {
    if (!dir.stale) continue
    if (protectedNames.has(dir.name)) continue
    removed.push({ name: dir.name, bytes: dir.bytes })
    removedBytes += dir.bytes
    if (!dryRun) await rm(join(root, dir.name), { recursive: true, force: true })
  }
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : 0
  if (cap > 0) {
    let remaining = status.totalBytes - removedBytes
    if (remaining > cap) {
      const candidates = status.dirs
        .filter((dir) => !dir.stale && !protectedNames.has(dir.name))
        .sort((a, b) => a.updatedAtMs - b.updatedAtMs)
      for (const dir of candidates) {
        if (remaining <= cap) break
        removed.push({ name: dir.name, bytes: dir.bytes, reason: 'capacity' })
        removedBySize += 1
        removedBytes += dir.bytes
        remaining -= dir.bytes
        if (!dryRun) await rm(join(root, dir.name), { recursive: true, force: true })
      }
    }
  }
  return {
    rootDir: root,
    dryRun,
    removedCount: removed.length,
    removedBySize,
    removedBytes,
    remainingBytes: Math.max(0, status.totalBytes - removedBytes),
    maxBytes: cap,
    removed,
  }
}

/**
 * Best-effort cleanup after a tool run: TTL first, then capacity. Never throws
 * into the caller — a failed cleanup must not fail the video read.
 *
 * @param {string} rootDir workspace .video-read directory
 * @param {{ttlDays?:number, maxBytes?:number, protect?:string[], now?:number}} [options]
 * @returns {Promise<object|null>} prune report, or null when nothing applied
 */
export async function autoPruneCache(rootDir, { ttlDays = 0, maxBytes = 0, protect = [], now = Date.now() } = {}) {
  const ttl = Number(ttlDays) > 0 ? Number(ttlDays) : 0
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : 0
  if (!ttl && !cap) return null
  try {
    // ttlDays=0 disables the age rule; pruneCache requires a positive TTL, so
    // pass a very large one and let the capacity rule do the work.
    return await pruneCache(rootDir, { ttlDays: ttl || 365000, maxBytes: cap, protect, now })
  } catch {
    return null
  }
}
