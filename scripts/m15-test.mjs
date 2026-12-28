// Quick smoke test for the M1.5/M2/M3 pure functions (no network, no ffmpeg).
import { parseDanmakuXml } from '../lib/danmaku.js'
import { buildSegments, digestNextAction, renderDigestText } from '../lib/digest.js'
import { rankEvidence } from '../lib/ask.js'
import { asrModelChoices, buildWhisperArgs, findAsrModel, mergeCues, parseWhisperJson, renderTranscriptText, whisperPrompt } from '../lib/asr.js'
import { buildClipArgs, clipExtension, formatSubtitleClock, parseChapters, renderSrt, renderVtt } from '../lib/export.js'
import { dedupeOcrCues, ocrSampleTimes, parseOcrReply, subtitleCropFilter } from '../lib/ocr.js'
import { versionScore } from '../lib/ffmpeg.js'
import { assertShotCdnUrl, pickShotIndices, spriteStripName, assertJpegStrip } from '../lib/shots.js'
import { parseYtdlpJson, ytdlpCandidates } from '../lib/youtube.js'
import { computeCoverage, planSampleTimes } from '../lib/frames.js'
import { buildStoryboard } from '../lib/storyboard.js'
import { planGridCells } from '../lib/grid.js'
import { autoPruneCache, cacheStatus, pruneCache } from '../lib/cache.js'
import { assessTranscript, renderQualityHeader, verifyReasons } from '../lib/confidence.js'
import { editableConfig, mountPanel, sanitizeConfigPatch } from '../lib/panel.js'
import { assertPublicHttpUrl, assertPublicUrlResolvesPublicly, directMediaExtension, isPrivateAddress, prepareArtifactsBase } from '../lib/sources.js'
import { assertBilibiliCdnUrl } from '../lib/bilibili.js'
import { fetchWithDeadline } from '../lib/net.js'
import { parseBlackIntervals } from '../lib/edges.js'
import { finishRun, progressPath, readLatestRun, readRunLog, runLogPath, runStatusNote, safeSourceLabel, startRun, updateRun } from '../lib/progress.js'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readdir, stat, writeFile, utimes, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let fail = 0
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
    console.log(`ok   ${name}`)
  } else {
    fail += 1
    console.log(`FAIL ${name} ${detail}`)
  }
}

// ---- Progress visibility, persistence failures and privacy ---------------
{
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-video-progress-'))
  const cfg = { cacheDir: tmp }
  try {
    const safe = safeSourceLabel('https://cdn.example/private/video.mp4?token=SECRET#frag')
    const bvid = safeSourceLabel('https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=SECRET')
    const local = safeSourceLabel('C:\\Users\\Alice\\Private\\lesson.mp4')
    check('progress source redacts signed URL paths/query and local directories', safe === 'https://cdn.example' && bvid === 'https://www.bilibili.com/video/BV1xx411c7mD' && local === 'local file', `${safe} | ${bvid} | ${local}`)
    check('progress source rejects suffix paths and malformed public IDs', safeSourceLabel('https://www.youtube.com/watch/evil?v=abcdefghijk') === 'https://www.youtube.com' && safeSourceLabel('https://youtu.be/abcdefghijk/extra') === 'https://youtu.be' && safeSourceLabel('https://www.youtube.com/watch?v=short') === 'https://www.youtube.com')

    const run = startRun({ cfg, source: 'https://cdn.example/private/video.mp4?token=SECRET', mode: 'probe' })
    finishRun(run, { ok: true, partial: true })
    const latest = readLatestRun(cfg)
    check('progress records a visible partial outcome', latest?.done === true && latest?.phase === 'partial' && latest?.outcome === 'partial', JSON.stringify(latest))
    check('progress disk record omits source credential and private path', !JSON.stringify(latest).includes('SECRET') && !JSON.stringify(latest).includes('/private/video.mp4'), JSON.stringify(latest))
    check('partial run status note names persisted fields, not nonexistent reader state', /run\.outcome/.test(runStatusNote(latest)) && /diagnostics\.warnings/.test(runStatusNote(latest)) && !/run\.reader/.test(runStatusNote(latest)), runStatusNote(latest))
    check('run status notes distinguish live, finished and missing runs', runStatusNote({ done: false }) === 'the latest run is still in progress; phases update while it works' && runStatusNote({ done: true, phase: 'done' }) === 'the latest run finished' && /persisted log tail/.test(runStatusNote(null, true)))

    const failedRoot = join(tmp, 'not-a-directory')
    await writeFile(failedRoot, 'file blocks mkdir')
    const failed = startRun({ cfg: { cacheDir: failedRoot }, source: 'https://example.test/video' })
    const diagnostics = finishRun(failed, { ok: true })
    check('progress and run-log write failures are returned, not swallowed', diagnostics.progressPersisted === false && diagnostics.logPersisted === false && diagnostics.warnings.length >= 2, JSON.stringify(diagnostics))
    check('failed persistence remains visible in memory status', readLatestRun({ cacheDir: failedRoot })?.diagnostics?.warnings?.length >= 2, JSON.stringify(readLatestRun({ cacheDir: failedRoot })?.diagnostics))

    const logRun = startRun({ cfg, source: 'https://example.com/watch?v=public-id&token=SECRET' })
    updateRun(logRun, 'download', { detail: 'fetch \\\\server\\Private Share\\secret.mp4 and https://cdn.example/private/path?token=SECRET' })
    finishRun(logRun, { ok: false, error: Object.assign(new Error('download failed at https://cdn.example/secret/path?key=SECRET'), { code: 'E_DOWNLOAD' }) })
    const log = readRunLog(cfg, logRun.runId)
    check('run log redacts signed URL credentials and private path', !log.includes('SECRET') && !log.includes('/secret/path'), log)
    const safeRun = readLatestRun(cfg)
    check('run error snapshot redacts signed URL credentials and local paths', !JSON.stringify(safeRun).includes('SECRET') && !JSON.stringify(safeRun).includes('Private Share'), JSON.stringify(safeRun))
    check('progress detail and returned stages redact URL and UNC credentials', !JSON.stringify(safeRun).includes('cdn.example/private') && !JSON.stringify(logRun.stages).includes('cdn.example/private') && !JSON.stringify(logRun.stages).includes('Private Share'), JSON.stringify({ detail: safeRun?.detail, stages: logRun.stages }))
    check('run-log IDs reject traversal and malformed prefixes', runLogPath(cfg, '../outside') === null && runLogPath(cfg, 'other-run-id') === null && runLogPath(cfg, logRun.runId) === join(tmp, 'logs', `${logRun.runId}.log`), String(runLogPath(cfg, '../outside')))
    const boundedRun = startRun({ cfg, source: 'https://example.com/long-log' })
    for (let i = 0; i < 180; i += 1) updateRun(boundedRun, 'asr', { detail: `long-log-entry-${i} ${'x'.repeat(1800)}` })
    finishRun(boundedRun, { ok: true })
    const boundedInfo = await stat(runLogPath(cfg, boundedRun.runId))
    const boundedTail = readRunLog(cfg, boundedRun.runId, 500)
    check('one run log stays within 256 KiB and returns a bounded tail', boundedInfo.size <= 256 * 1024 && boundedTail.length <= 600 && boundedTail.includes('DONE frames='), `${boundedInfo.size} bytes/${boundedTail.length} chars`)
    for (let i = 0; i < 34; i += 1) {
      const retainedRun = startRun({ cfg, source: `https://example.com/retention-${i}` })
      finishRun(retainedRun, { ok: true })
    }
    const retainedNames = await readdir(join(tmp, 'logs'))
    check('run-log retention prunes old logs and keeps count at or below 30', retainedNames.filter((name) => name.endsWith('.log')).length <= 30, `${retainedNames.length} entries`)
    const hostileCodeRun = startRun({ cfg, source: 'https://example.com/video' })
    finishRun(hostileCodeRun, { ok: false, error: Object.assign(new Error('failed'), { code: 'E_BAD_SECRET\\\\host\\token' }) })
    check('run snapshot does not persist path-like custom error codes', readLatestRun(cfg)?.errorCode === null, JSON.stringify(readLatestRun(cfg)?.errorCode))
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

// 1. danmaku XML parsing
const xml = `<?xml version="1.0" encoding="UTF-8"?><i><d p="1.5,1,25,16777215,1,0,0,x">草鞋&lt;3</d><d p="3.2,1,25,16777215,1,0,0,x">破旧的草鞋</d></i>`
const dm = parseDanmakuXml(xml)
check('danmaku count', dm.count === 2, `count=${dm.count}`)
check('danmaku time', Math.abs(dm.lines[0].time - 1.5) < 1e-9, `t=${dm.lines[0]?.time}`)
check('danmaku entity', dm.lines[0].text.includes('草鞋<3'), dm.lines[0]?.text)

// 2. digest segmentation
const cues = Array.from({ length: 61 }, (_, i) => ({ from: i * 10, to: i * 10 + 6, text: `第${i}段 草鞋 故事` }))
const built = buildSegments({ cues, danmaku: [], startSec: 0, endSec: 600, segmentSeconds: 120, maxSegments: 6 })
check('digest segments <= max', built.segments.length <= 6, `segments=${built.segments.length}`)
check('digest covered', built.segments.at(-1).end >= 599, `last=${built.segments.at(-1)?.end}`)
const text = renderDigestText({ source: { title: 'T', kind: 'local', durationLabel: '10:00' }, segments: built.segments, segmentSeconds: built.segmentSeconds, totalCues: built.totalCues, totalDanmaku: 0, notes: [] })
check('digest text', text.includes('草鞋') && /0[01]:/.test(text), text.slice(0, 80))

// Provenance must survive into the rendered header: a caller that reads
// "subtitle cue(s)" for ASR lines will quote a machine transcript as captions.
const asrText = renderDigestText({
  source: { title: 'T', kind: 'local', durationLabel: '10:00' },
  segments: built.segments,
  segmentSeconds: built.segmentSeconds,
  totalCues: built.totalCues,
  totalDanmaku: 0,
  textSource: 'asr:whisper-small',
  notes: [],
})
check('digest text names ASR provenance', /ASR text from whisper-small/.test(asrText) && !/subtitle cue/.test(asrText), asrText.split('\n')[2])
const ocrText = renderDigestText({
  source: { title: 'T', kind: 'local', durationLabel: '10:00' },
  segments: built.segments,
  segmentSeconds: built.segmentSeconds,
  totalCues: built.totalCues,
  totalDanmaku: 0,
  textSource: 'ocr:vision',
  notes: [],
})
check('digest text names OCR provenance', /OCR text from vision/.test(ocrText), ocrText.split('\n')[2])
const sidecarText = renderDigestText({
  source: { title: 'T', kind: 'local', durationLabel: '10:00' },
  segments: built.segments,
  segmentSeconds: built.segmentSeconds,
  totalCues: built.totalCues,
  totalDanmaku: 0,
  textSource: 'sidecar-file',
  notes: [],
})
check('digest text names subtitle provenance', /subtitle text from sidecar-file/.test(sidecarText), sidecarText.split('\n')[2])

// 3. retrieval ranking
const hit = cues.map((cue, i) => ({ ...cue, from: i * 10, text: i === 42 ? '这双破旧的草鞋' : `无关台词 ${i}` }))
const ranked = rankEvidence({ question: '破旧草鞋', cues: hit, danmaku: [], limit: 5 })
check('ask top hit', ranked.items[0]?.text.includes('草鞋'), ranked.items[0]?.text)
check('ask matched tokens', ranked.items[0]?.matched?.length > 0, JSON.stringify(ranked.items[0]?.matched))

// 4. videoshot tile picking
const shots = { times: [0, 5, 10, 15, 20, 25], xLen: 10, yLen: 10, xSize: 480, ySize: 270 }
const picks = pickShotIndices({ shots, start: 0, end: 60, max: 2 })
check('shots picks count', picks.length === 2, JSON.stringify(picks))
check('shots picks ascending', picks[0].time < picks[1].time, JSON.stringify(picks))

// 5. yt-dlp metadata JSON (raw `yt-dlp -J` payload)
const parsed = parseYtdlpJson(JSON.stringify({ id: 'abc123', title: 'Demo', duration: 12.5, webpage_url: 'https://youtu.be/abc123' }))
check('ytdlp title', parsed.title === 'Demo', parsed.title)
check('ytdlp id', parsed.id === 'abc123', parsed.id)
check('ytdlp duration', Math.abs(parsed.duration - 12.5) < 1e-9, parsed.duration)
// Bare names are never spawned: a yt-dlp.exe dropped into the workspace could
// otherwise be picked up through the implicit cwd entry on PATH. PATH hits are
// resolved explicitly (cwd excluded) and come back as absolute paths.
const ytCandidates = ytdlpCandidates({})
check(
  'ytdlp candidates',
  ytdlpCandidates({ ytdlpPath: 'C:\\y.exe' })[0] === 'C:\\y.exe' &&
    ytCandidates.every((candidate) => /[\\/]/.test(candidate)) &&
    !ytCandidates.includes('yt-dlp.exe'),
  JSON.stringify(ytCandidates),
)

// 6. even sampling at the video end
const plan = planSampleTimes({ durationSec: 60, start: 0, end: 60, mode: 'even', fps: 1, maxFrames: 2 })
check('even plan array', Array.isArray(plan.times) && plan.times.length > 0, JSON.stringify(plan))

// 7. storyboard view (pure)
const sbValue = {
  frames: [
    { time: 0, timeLabel: '00:00.0', subtitle: '开场', path: 'a.jpg', bytes: 10 },
    { time: 5.5, timeLabel: '00:05.5', subtitle: null, caption: '画面B', path: 'b.jpg', bytes: 20 },
  ],
  sampling: { range: { start: 0, end: 10 } },
}
const sb = buildStoryboard(sbValue)
check('storyboard count', sb.sceneCount === 2, JSON.stringify(sb.sceneCount))
check('storyboard last end', sb.scenes[1].end === 10, JSON.stringify(sb.scenes[1].end))
check('storyboard label', sb.scenes[1].startLabel === '00:05.5', sb.scenes[1].startLabel)
check('storyboard text', sb.text.includes('第2镜') && sb.text.includes('画面B'), sb.text.slice(0, 120))

// 8. cache accounting + prune guard
const tmp = await mkdtemp(join(tmpdir(), 'vrcache-'))
const root = join(tmp, '.video-read')
await mkdir(join(root, 'a'), { recursive: true })
await writeFile(join(root, 'a', 'x.bin'), Buffer.alloc(2048))
const old = new Date(Date.now() - 3 * 86_400_000)
await utimes(join(root, 'a'), old, old)
// cacheStatus uses the newest mtime in the whole source tree, so the child
// artifact must be old too; otherwise an active frames/<runId>/ write would
// (correctly) keep the directory fresh and this stale fixture would not prune.
await utimes(join(root, 'a', 'x.bin'), old, old)
await mkdir(join(root, 'b'), { recursive: true })
await writeFile(join(root, 'b', 'y.bin'), Buffer.alloc(1024))
const st = await cacheStatus(root, { ttlDays: 1 })
check('cache dirs', st.exists && st.dirCount === 2, JSON.stringify({ exists: st.exists, count: st.dirCount }))
check('cache stale bytes', st.staleBytes === 2048, JSON.stringify(st.staleBytes))
const dry = await pruneCache(root, { ttlDays: 1, dryRun: true })
check('cache dry run', dry.removedCount === 1 && dry.removedBytes === 2048, JSON.stringify(dry))
const pruned = await pruneCache(root, { ttlDays: 1 })
check('cache prune', pruned.removedCount === 1 && (await cacheStatus(root, { ttlDays: 1 })).dirCount === 1)
let guard = false
try {
  await pruneCache(tmp, { ttlDays: 1 })
} catch {
  guard = true
}
check('cache prune guard', guard)
await rm(tmp, { recursive: true, force: true })

// 8b. prepareArtifactsBase must not delete a source directory whose root is
// old but whose frames/<runId>/ artifacts were just written.
const cleanTmp = await mkdtemp(join(tmpdir(), 'vrartifacts-'))
const cleanRoot = join(cleanTmp, '.video-read')
const oldRoot = join(cleanRoot, 'active-source')
const staleRoot = join(cleanRoot, 'stale-source')
await mkdir(join(oldRoot, 'frames', 'run-1'), { recursive: true })
await mkdir(staleRoot, { recursive: true })
await writeFile(join(oldRoot, 'frames', 'run-1', 'frame.jpg'), Buffer.alloc(1024))
await writeFile(join(staleRoot, 'source.mp4'), Buffer.alloc(1024))
const staleTime = new Date(Date.now() - 3 * 86_400_000)
await utimes(oldRoot, staleTime, staleTime)
await utimes(join(oldRoot, 'frames'), staleTime, staleTime)
await utimes(join(oldRoot, 'frames', 'run-1'), staleTime, staleTime)
await utimes(staleRoot, staleTime, staleTime)
await utimes(join(staleRoot, 'source.mp4'), staleTime, staleTime)
await prepareArtifactsBase(cleanTmp, { cacheTtlDays: 1 })
let activeKept = false
let staleDeleted = false
try {
  await stat(oldRoot)
  activeKept = true
} catch {}
try {
  await stat(staleRoot)
} catch {
  staleDeleted = true
}
check('artifact prune keeps active frames tree', activeKept, oldRoot)
check('artifact prune removes fully stale tree', staleDeleted, staleRoot)
await rm(cleanTmp, { recursive: true, force: true })

// 9. contact-sheet grid planning
const g16 = planGridCells(16)
check('grid 16 -> 4x4', g16.cols === 4 && g16.rows === 4 && g16.cells === 16, JSON.stringify(g16))
const g10 = planGridCells(10)
check('grid 10 -> 4x3', g10.cols === 4 && g10.rows === 3, JSON.stringify(g10))
const g1 = planGridCells(1)
check('grid 1 -> 1x1', g1.cols === 1 && g1.rows === 1, JSON.stringify(g1))
const g34 = planGridCells(34)
check('grid max cols', g34.cols === 4 && g34.rows === 9, JSON.stringify(g34))

// 10. settings-panel config validation (lib/panel.js)
// cookieFile / ytdlpPath are deliberately NOT panel-editable (they would turn a
// config write into code execution / file exfiltration), so they must be ignored.
const good = sanitizeConfigPatch({ maxFrames: '24', keepSource: false, cookieFile: 'C:\\c.json', ytdlpPath: 'C:\\y.exe', unknownKey: 1 })
check('panel patch ok', good.ok && good.patch.maxFrames === 24 && good.patch.keepSource === false && good.patch.cookieFile === undefined, JSON.stringify(good))
check('panel patch ignored', good.ignored.length === 3 && good.ignored.includes('cookieFile') && good.ignored.includes('ytdlpPath') && good.ignored.includes('unknownKey'), JSON.stringify(good.ignored))
const bad = sanitizeConfigPatch({ maxFrames: 999, quality: 'abc', autoDownloadFfmpeg: 'yes' })
check('panel patch rejects', !bad.ok && bad.errors.length === 3, JSON.stringify(bad.errors))
const empty = sanitizeConfigPatch({})
check('panel patch empty', !empty.ok, JSON.stringify(empty.errors))
const projected = editableConfig({ autoDownloadFfmpeg: true, maxFrames: 32, cookieFile: 'x', nested: { a: 1 } })
check('panel config projection', projected.autoDownloadFfmpeg === true && projected.maxFrames === 32 && projected.nested === undefined, JSON.stringify(projected))
const ytdlpPatch = sanitizeConfigPatch({ autoDownloadYtdlp: false })
check('panel ytdlp toggle', ytdlpPatch.ok && ytdlpPatch.patch.autoDownloadYtdlp === false, JSON.stringify(ytdlpPatch))
check('panel config ytdlp projection', editableConfig({ autoDownloadYtdlp: true }).autoDownloadYtdlp === true)

// 10b. panel mount depends on the Web carrier: with one it mounts both exact
// routes, without one it is a no-op (the tools keep working).
const registeredRoutes = []
const fakeWebCtx = {
  get: (name) =>
    name === 'webServer'
      ? {
          register: (spec) => {
            registeredRoutes.push(spec.path)
            return () => {}
          },
        }
      : undefined,
}
const mounted = mountPanel({ ctx: fakeWebCtx, cfg: {}, version: 'test' })
check('panel mounts all routes', mounted && mounted.paths.length === 4 && registeredRoutes.length === 4, JSON.stringify(registeredRoutes))
mounted.dispose()
check('panel mount is a no-op without a web carrier', mountPanel({ ctx: { get: () => undefined }, cfg: {} }) === null)

// 11. generic web fallback URL guard (lib/sources.js)
let publicOk = true
try {
  assertPublicHttpUrl('https://www.example.com/video/123')
} catch (error) {
  publicOk = false
}
check('url allows public host', publicOk)
const rejectedUrls = ['http://localhost:8080/x', 'http://127.0.0.1/x', 'http://192.168.1.5/x', 'http://169.254.1.1/x', 'ftp://example.com/x']
let rejectedCount = 0
for (const candidate of rejectedUrls) {
  try {
    assertPublicHttpUrl(candidate)
  } catch {
    rejectedCount += 1
  }
}
check('url rejects local/private', rejectedCount === rejectedUrls.length, `rejected=${rejectedCount}/${rejectedUrls.length}`)

// 12. direct media URL fast path (lib/sources.js)
check('direct mp4 detected', directMediaExtension('https://cdn.example.com/a/b/clip.mp4?token=x') === '.mp4')
check('direct ext lowercased', directMediaExtension('https://cdn.example.com/CLIP.MP4') === '.mp4')
check('direct webm detected', directMediaExtension('https://cdn.example.com/clip.webm') === '.webm')
check('direct non-media rejected', directMediaExtension('https://example.com/watch/page.html') === null)

// 13. SSRF guards: private-address classification + DNS guard + redirect hops
check('private ipv4 loopback', isPrivateAddress('127.0.0.1') === true)
check('private ipv4 rfc1918', isPrivateAddress('10.1.2.3') === true && isPrivateAddress('192.168.0.1') === true)
check('private link-local', isPrivateAddress('169.254.1.1') === true)
check('private ipv6 loopback', isPrivateAddress('::1') === true)
check('private ipv6 ULA', isPrivateAddress('fd00::1') === true)
check('public ipv4 allowed', isPrivateAddress('8.8.8.8') === false)
check('hostname not private', isPrivateAddress('cdn.example.com') === false)

let asyncRejected = 0
for (const candidate of ['http://127.0.0.1:9/clip.mp4', 'http://localhost/clip.mp4']) {
  try {
    await assertPublicUrlResolvesPublicly(candidate)
  } catch {
    asyncRejected += 1
  }
}
check('async guard rejects private literals', asyncRejected === 2, `rejected=${asyncRejected}/2`)

// A public URL that 302-redirects into the private network must not be followed.
const hopServer = createServer((req, res) => {
  res.writeHead(302, { location: 'http://127.0.0.1:9/secret' })
  res.end()
})
await new Promise((resolve) => hopServer.listen(0, '127.0.0.1', resolve))
const hopPort = hopServer.address().port
const hopValidate = (target) => {
  if (String(target).includes('/secret')) throw new Error('refused private redirect hop')
  return new URL(target)
}
let hopBlocked = false
try {
  await fetchWithDeadline(`http://127.0.0.1:${hopPort}/start`, { validateUrl: hopValidate, timeoutMs: 5_000 })
} catch (error) {
  hopBlocked = /private redirect hop/.test(String(error?.message))
}
hopServer.close()
check('redirect hop validated', hopBlocked)

// 14. black-edge parsing (lib/edges.js)
const blackStderr =
  '[blackdetect @ 0000] black_start:0 black_end:1.500000 black_duration:1.500000\n' +
  '[blackdetect @ 0000] black_start:6.2 black_end:8.000000 black_duration:1.800000\n' +
  'frame= 80 fps=0.0 q=-0.0 size=N/A time=00:00:08.00 bitrate=N/A speed=8.9x'
const intervals = parseBlackIntervals(blackStderr)
check('blackdetect parses two intervals', intervals.length === 2, JSON.stringify(intervals))
check('blackdetect keeps start/end', Math.abs(intervals[0].start) < 1e-9 && Math.abs(intervals[0].end - 1.5) < 1e-9, JSON.stringify(intervals[0]))
check('blackdetect duration fallback', Math.abs(intervals[1].duration - 1.8) < 1e-9, String(intervals[1]?.duration))
check('blackdetect ignores logs', parseBlackIntervals('nothing to see here').length === 0)

// 15. grid planning and 20-image attachment cap (DSH per-message limit)
check('grid 64 cells -> 4x4', JSON.stringify(planGridCells(64)) === JSON.stringify({ cells: 64, cols: 4, rows: 16 }))
check('grid 3 cells -> 2x2', JSON.stringify(planGridCells(3)) === JSON.stringify({ cells: 3, cols: 2, rows: 2 }))

const baseConfig = editableConfig({})
const tooManyImages = sanitizeConfigPatch({ maxAttachImages: 32 }, baseConfig)
check('attach cap rejects 32', tooManyImages.ok === false, JSON.stringify(tooManyImages.errors))
const allowedImages = sanitizeConfigPatch({ maxAttachImages: 20 }, baseConfig)
check('attach cap allows 20', allowedImages.ok === true && allowedImages.patch?.maxAttachImages === 20, JSON.stringify(allowedImages))

// 16. videoshot sprite URL allowlist + URL-derived cache name + JPEG magic check.
let shotCdnOk = false
try {
  shotCdnOk = assertShotCdnUrl('https://i0.hdslb.com/bfs/videoshot/abc.jpg', 'test sprite').startsWith('https://')
} catch {}
check('shot CDN allows Bilibili host', shotCdnOk)
let shotPrivateBlocked = false
let shotForeignBlocked = false
try {
  assertShotCdnUrl('https://127.0.0.1/strip.jpg', 'test sprite')
} catch {
  shotPrivateBlocked = true
}
try {
  assertShotCdnUrl('https://evil.example/strip.jpg', 'test sprite')
} catch {
  shotForeignBlocked = true
}
check('shot CDN blocks private and foreign hosts', shotPrivateBlocked && shotForeignBlocked)
check('shot strip cache name includes URL hash', spriteStripName('https://i0.hdslb.com/a.jpg', 1) !== spriteStripName('https://i0.hdslb.com/b.jpg', 1))
const shotProbe = await mkdtemp(join(tmpdir(), 'vrshot-'))
const jpegProbe = join(shotProbe, 'strip.jpg')
const htmlProbe = join(shotProbe, 'strip.html')
await writeFile(jpegProbe, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
await writeFile(htmlProbe, Buffer.from('<!doctype html>', 'utf8'))
let jpegOk = false
let htmlBlocked = false
try {
  await assertJpegStrip(jpegProbe)
  jpegOk = true
} catch {}
try {
  await assertJpegStrip(htmlProbe)
} catch {
  htmlBlocked = true
}
check('shot strip JPEG magic guard', jpegOk && htmlBlocked)
await rm(shotProbe, { recursive: true, force: true })

// 17. Bilibili CDN validator is exported and rejects private/foreign hosts.
let biliCdnOk = false
let biliCdnBlocked = false
try {
  biliCdnOk = assertBilibiliCdnUrl('https://upos-sz-mirrorali.bilivideo.cn/upgcxcode/x.m4s', 'test media').startsWith('https://')
} catch {}
try {
  assertBilibiliCdnUrl('https://evil.example/x.m4s', 'test media')
} catch {
  biliCdnBlocked = true
}
check('Bilibili CDN validator exported', biliCdnOk && biliCdnBlocked)

// 18. Text channels (0.6): digest honesty, danmaku weakness, ASR/OCR parsing.
const emptyDigest = buildSegments({ cues: [], danmaku: [], startSec: 0, endSec: 600, segmentSeconds: 120, maxSegments: 10 })
check('digest emits no empty segments', emptyDigest.segments.length === 0, JSON.stringify(emptyDigest))
check('digest reports no evidence', emptyDigest.hasSubtitleEvidence === false && emptyDigest.hasDanmakuEvidence === false)
const danmakuOnly = buildSegments({
  cues: [],
  danmaku: [{ time: 5, text: '这段讲得好' }, { time: 130, text: '又来了' }],
  startSec: 0,
  endSec: 600,
  segmentSeconds: 120,
  maxSegments: 10,
})
check('digest keeps danmaku-only segments', danmakuOnly.segments.length > 0 && danmakuOnly.hasSubtitleEvidence === false)
check('digest labels danmaku as weak evidence', danmakuOnly.segments[0].lines[0].includes('弱证据'), danmakuOnly.segments[0].lines[0])
check('digest marks danmaku-only evidence', danmakuOnly.segments[0].evidence === 'danmaku-only', danmakuOnly.segments[0].evidence)
const remoteAction = digestNextAction({ sourceKind: 'bilibili', hasSubtitle: false, hasDanmaku: true, subtitleReason: 'no-subs', hasAudio: true, visionAvailable: true })
check('digest next action offers ASR', /video_transcript/.test(remoteAction) && /ASR/.test(remoteAction), remoteAction)
check('digest next action skips sidecar for URLs', !/sidecar/.test(remoteAction), remoteAction)
const localAction = digestNextAction({ sourceKind: 'local', hasSubtitle: false, hasDanmaku: false, subtitleReason: 'no-subs', hasAudio: false, visionAvailable: false })
check('digest next action for local file mentions sidecar', /sidecar/.test(localAction), localAction)

// ASR: whisper JSON parsing + Chinese merge behaviour.
const whisperCues = parseWhisperJson(JSON.stringify({
  transcription: [
    { offsets: { from: 0, to: 1500 }, text: ' 今天我们讲 ' },
    { offsets: { from: 1600, to: 3200 }, text: '认知这个词' },
    { offsets: { from: 3300, to: 4000 }, text: '[BLANK_AUDIO]' },
    { offsets: { from: 4100, to: 5000 }, text: '。' },
  ],
}))
check('whisper json keeps real lines', whisperCues.length === 2, JSON.stringify(whisperCues))
check('whisper json converts ms offsets', Math.abs(whisperCues[0].from - 0) < 1e-9 && Math.abs(whisperCues[0].to - 1.5) < 1e-9, JSON.stringify(whisperCues[0]))
const merged = mergeCues(whisperCues)
check('asr merges adjacent Chinese without spaces', merged.length === 1 && merged[0].text === '今天我们讲认知这个词', JSON.stringify(merged))
const latinMerged = mergeCues([
  { from: 0, to: 1, text: 'hello' },
  { from: 1.1, to: 2, text: 'world' },
])
check('asr keeps a space in Latin merges', latinMerged[0].text === 'hello world', JSON.stringify(latinMerged))
check('asr model catalogue is complete', asrModelChoices().length >= 6 && asrModelChoices().every((m) => m.bytes > 0))
check('asr model lookup rejects unknown ids', findAsrModel('nope') === null && findAsrModel('base')?.id === 'base')
check('asr render adds timestamps', /^\[0:00\] /m.test(renderTranscriptText([{ from: 0, to: 2, text: 'hi' }])))

// OCR: defensive JSON extraction + repeat collapsing.
const ocrReply = 'Here you go:\n```json\n[{"t": 2, "text": "第一行"}, {"t": 4.5, "text": "第二行"}]\n```'
const ocrCues = parseOcrReply(ocrReply)
check('ocr parses fenced json', ocrCues.length === 2 && ocrCues[1].text === '第二行', JSON.stringify(ocrCues))
check('ocr falls back to timestamped lines', parseOcrReply('0:12 硬字幕内容').length === 1)
check('ocr ignores empty reply', parseOcrReply('').length === 0 && parseOcrReply('no text here at all').length === 0)
const dedupedOcr = dedupeOcrCues([
  { from: 0, to: 2, text: '同一句字幕' },
  { from: 2, to: 4, text: '同一句字幕' },
  { from: 4, to: 6, text: '另一句' },
])
check('ocr collapses repeated captions', dedupedOcr.length === 2 && dedupedOcr[0].to === 4, JSON.stringify(dedupedOcr))
const longerOcr = dedupeOcrCues([
  { from: 0, to: 2, text: '前半句' },
  { from: 2, to: 4, text: '前半句后半句' },
])
check('ocr keeps the longer scrolling line', longerOcr.length === 1 && longerOcr[0].text === '前半句后半句', JSON.stringify(longerOcr))
check('ocr sample times are capped', ocrSampleTimes(600, { fps: 1, maxFrames: 24 }).length === 24)
check('ocr sample times handle unknown duration', ocrSampleTimes(0).length === 0)
check('ocr crop filter targets the bottom band', /crop=iw:ih\*0\.24:0:ih\*0\.74/.test(subtitleCropFilter()))

// ffmpeg version comparison: a 2018 git snapshot must lose to a real release.
check('ffmpeg version score prefers releases', versionScore('ffmpeg version 8.1.2-full_build-www.gyan.dev') > versionScore('ffmpeg version N-92722-gf22fcd4483'))
check('ffmpeg version score orders majors', versionScore('ffmpeg version 5.1.0') > versionScore('ffmpeg version 4.1.0'))

// 0.7.0: subtitle export (SRT/VTT).
check('srt clock formats hours and millis', formatSubtitleClock(3661.5).srt === '01:01:01,500', JSON.stringify(formatSubtitleClock(3661.5)))
check('vtt clock uses dot millis', formatSubtitleClock(75.25).vtt === '00:01:15.250', JSON.stringify(formatSubtitleClock(75.25)))
check('srt clock clamps negatives', formatSubtitleClock(-5).srt === '00:00:00,000', JSON.stringify(formatSubtitleClock(-5)))
const srt = renderSrt([
  { from: 1, to: 3, text: '第一句' },
  { from: 4, to: 6, text: '第二句' },
])
check('srt renders numbered blocks', srt.includes('1\n00:00:01,000 --> 00:00:03,000\n第一句') && srt.includes('2\n00:00:04,000 --> 00:00:06,000\n第二句'), srt.slice(0, 60))
const vtt = renderVtt([{ from: 1, to: 3, text: 'hi' }])
check('vtt starts with WEBVTT', vtt.startsWith('WEBVTT') && vtt.includes('00:00:01.000 --> 00:00:03.000'), vtt)
check('srt maxChars truncates the pool', renderSrt(Array.from({ length: 50 }, (_, i) => ({ from: i, to: i + 1, text: `行${i}` })), { maxChars: 40 }).length < 500)
check('srt keeps minimum cue duration', renderSrt([{ from: 5, to: 5, text: 'x' }]).includes('00:00:05,000 --> 00:00:05,200'))

// 0.7.0: chapter parsing with the end/duration fallbacks.
const chapters = parseChapters([
  { start_time: 0, title: 'Intro' },
  { start_time: 10, end_time: 20, title: 'Body' },
], 30)
check('chapters fill missing end from next start', chapters[0].end === 10 && chapters[0].title === 'Intro', JSON.stringify(chapters))
check('chapters keep explicit ends', chapters[1].end === 20)
check('chapters reindex from 1', chapters.every((ch, i) => ch.index === i + 1))
check('chapters on unknown duration clamp the last end', parseChapters([{ start_time: 5, title: 'x' }])[0].end === 5)
check('chapters reject empty input', parseChapters([]).length === 0 && parseChapters(null).length === 0)

// 0.7.0: clip argument construction.
const copyArgs = buildClipArgs({ input: 'in.mp4', output: 'out.mp4', start: 1.5, end: 3.5, mode: 'copy' })
check('clip copy args stream-copy', JSON.stringify(copyArgs) === JSON.stringify(['-ss', '1.5', '-t', '2', '-i', 'in.mp4', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', 'out.mp4']), JSON.stringify(copyArgs))
const reencodeArgs = buildClipArgs({ input: 'in.mkv', output: 'out.mp4', start: 0, end: 10, mode: 'reencode' })
check('clip reencode args use libx264+aac', reencodeArgs.includes('libx264') && reencodeArgs.includes('aac') && reencodeArgs.includes('-crf', '23') === false, JSON.stringify(reencodeArgs))
check('clip reencode keeps crf 23', reencodeArgs[reencodeArgs.indexOf('-crf') + 1] === '23')
const noAudioArgs = buildClipArgs({ input: 'in.mp4', output: 'out.mp4', start: 0, end: 4, mode: 'reencode', hasAudio: false })
check('clip without audio drops the track', noAudioArgs.includes('-an') && !noAudioArgs.includes('aac'), JSON.stringify(noAudioArgs))
check('clip extension whitelists media containers', clipExtension('movie.mp4') === 'mp4' && clipExtension('weird.bin') === 'mp4' && clipExtension('song.flv') === 'flv')

// 0.7.0: whisper args builder + prompt/VAD behaviour (pure parts).
const vadArgs = buildWhisperArgs({ modelPath: 'm.bin', audioPath: 'a.wav', language: 'zh', threads: 4, prefix: 'p', prompt: '你好', vadPath: 'vad.bin' })
check('whisper args include prompt and vad', vadArgs[vadArgs.indexOf('--prompt') + 1] === '你好' && vadArgs[vadArgs.indexOf('--vad-model') + 1] === 'vad.bin', JSON.stringify(vadArgs))
const plainArgs = buildWhisperArgs({ modelPath: 'm.bin', audioPath: 'a.wav', prefix: 'p' })
check('whisper args omit prompt/vad when null', !plainArgs.includes('--prompt') && !plainArgs.includes('--vad-model') && plainArgs[plainArgs.indexOf('-l') + 1] === 'auto', JSON.stringify(plainArgs))
check('whisper prompt seeds Chinese punctuation', whisperPrompt({}, 'zh') === '以下是普通话的句子。' && whisperPrompt({}, 'auto') === '以下是普通话的句子。')
check('whisper prompt skips English', whisperPrompt({}, 'en') === null)
check('whisper prompt honours custom override', whisperPrompt({ asrPrompt: 'my prompt' }, 'zh') === 'my prompt')

// 0.7.0: panel accepts the new config keys and rejects bad values.
const vadPatch = sanitizeConfigPatch({ asrVad: false, asrPrompt: 'p', clipMaxSeconds: 120 }, {})
check('panel accepts 0.7 config keys', vadPatch.ok && vadPatch.patch.asrVad === false && vadPatch.patch.clipMaxSeconds === 120, JSON.stringify(vadPatch))
const badVadPatch = sanitizeConfigPatch({ asrVad: 'sure', clipMaxSeconds: 1 }, {})
check('panel rejects bad 0.7 values', !badVadPatch.ok && badVadPatch.errors.length === 2, JSON.stringify(badVadPatch))

// 0.8.0: shared SenseVoice engine pure helpers.
import { buildSenseCues, cleanSenseText, normalizeSenseLanguage, senseVoiceSupportsLanguage, splitPcmForSenseVoice } from '../lib/sensevoice.js'
import { transcriptEngineId } from '../lib/transcript.js'
import { asrModelPath, removeAsrModel, removeWhisperRuntime } from '../lib/asr.js'

check('sense language maps Cantonese variants to yue before Mandarin', normalizeSenseLanguage('zh-HK') === 'yue' && normalizeSenseLanguage('zh-yue-HK') === 'yue' && normalizeSenseLanguage('yue') === 'yue', normalizeSenseLanguage('zh-HK'))
check('sense language maps Mandarin/English/Japanese/Korean prefixes', normalizeSenseLanguage('zh-CN') === 'zh' && normalizeSenseLanguage('en-US') === 'en' && normalizeSenseLanguage('ja-JP') === 'ja' && normalizeSenseLanguage('ko') === 'ko')
check('sense language falls back to auto for unsupported or empty values', normalizeSenseLanguage('fr') === 'auto' && normalizeSenseLanguage('') === 'auto' && normalizeSenseLanguage(null) === 'auto')
check('sense engine reports supported languages honestly', senseVoiceSupportsLanguage('auto') && senseVoiceSupportsLanguage('zh') && senseVoiceSupportsLanguage('yue') && !senseVoiceSupportsLanguage('fr'))
check('sense text strips metadata tags and collapses spaces', cleanSenseText('<|zh|><|NEUTRAL|>你好   世界<|BGM|>') === '你好 世界', JSON.stringify(cleanSenseText('<|zh|><|NEUTRAL|>你好   世界<|BGM|>')))
check('sense text drops pure punctuation and empty markers', cleanSenseText('<|zh|>...。!') === '' && cleanSenseText(null) === '')
const senseCues = buildSenseCues([{ from: 5, to: 6.5, text: '<|zh|>第二句' }, { from: 0, to: 1.2, text: '第一句' }, { from: 2, to: 2, text: '...' }])
check('sense cues sort by time and drop empty lines', senseCues.length === 2 && senseCues[0].text === '第一句' && senseCues[1].from === 5, JSON.stringify(senseCues))
check('sense cues clamp inverted timestamps', buildSenseCues([{ from: 3, to: 1, text: 'x' }])[0].to === 4)
const silent = new Float32Array(16_000)
check('sense split drops pure silence', splitPcmForSenseVoice(silent, 16_000).length === 0)
const speech = new Float32Array(16_000 * 3)
for (let i = 0; i < speech.length; i += 1) speech[i] = Math.sin(i * 0.1) * 0.2
const chunks = splitPcmForSenseVoice(speech, 16_000, { maxChunkSec: 2 })
check('sense split keeps speech and enforces the chunk cap', chunks.length === 2 && chunks.every((c) => c.to - c.from <= 2.0001) && chunks[0].from === 0, JSON.stringify(chunks))
check('transcript engine id reads explicit and legacy sidecars', transcriptEngineId({ engineId: 'sensevoice' }) === 'sensevoice' && transcriptEngineId({ model: 'sensevoice' }) === 'sensevoice' && transcriptEngineId({ engine: 'sherpa-onnx SenseVoice' }) === 'sensevoice' && transcriptEngineId({ engine: 'whisper.cpp v1.8.2', model: 'small' }) === 'whisper' && transcriptEngineId(null) === 'whisper')

// 0.8.0: model / runtime removal really frees disk and never touches the shared model.
const removeTmp = await mkdtemp(join(tmpdir(), 'vrasr-remove-'))
try {
  const removeCfg = { cacheDir: join(removeTmp, 'cache') }
  const basePath = asrModelPath(removeCfg, 'base')
  await mkdir(join(basePath, '..'), { recursive: true })
  await writeFile(basePath, Buffer.alloc(4096))
  const firstRemove = await removeAsrModel(removeCfg, 'base')
  check('removeAsrModel deletes an installed whisper model and reports freed bytes', firstRemove.removed === true && firstRemove.freed === 4096 && firstRemove.id === 'base', JSON.stringify(firstRemove))
  let baseGone = false
  try { await stat(basePath) } catch { baseGone = true }
  check('removeAsrModel really removes the model file', baseGone)
  const secondRemove = await removeAsrModel(removeCfg, 'base')
  check('removeAsrModel is an idempotent no-op when already absent', secondRemove.removed === false && secondRemove.freed === 0)
  let unknownThrew = false
  try { await removeAsrModel(removeCfg, 'gigantic') } catch (error) { unknownThrew = /unknown ASR model/.test(String(error?.message ?? error)) }
  check('removeAsrModel rejects unknown tiers', unknownThrew)

  const whisperRoot = join(removeTmp, 'cache', 'whisper')
  await mkdir(join(whisperRoot, 'bin'), { recursive: true })
  await mkdir(join(whisperRoot, 'models'), { recursive: true })
  await writeFile(join(whisperRoot, 'bin', 'whisper-cli.exe'), Buffer.alloc(2048))
  await writeFile(join(whisperRoot, 'models', 'ggml-silero-v5.1.2.bin'), Buffer.alloc(1024))
  await writeFile(join(whisperRoot, 'models', 'ggml-small.bin'), Buffer.alloc(512))
  const runtime = await removeWhisperRuntime(removeCfg)
  let binGone = false
  let vadGone = false
  let smallKept = false
  try { await stat(join(whisperRoot, 'bin', 'whisper-cli.exe')); binGone = false } catch { binGone = true }
  try { await stat(join(whisperRoot, 'models', 'ggml-silero-v5.1.2.bin')); vadGone = false } catch { vadGone = true }
  try { smallKept = (await stat(join(whisperRoot, 'models', 'ggml-small.bin'))).size === 512 } catch {}
  check('removeWhisperRuntime wipes the binary and VAD but keeps whisper models', runtime.freed === 3072 && binGone && vadGone && smallKept, JSON.stringify({ runtime, binGone, vadGone, smallKept }))
} finally {
  await rm(removeTmp, { recursive: true, force: true })
}

// ---- 0.9.0 reader transparency: token confidence, heuristic flags, coverage ----
{
  const full = parseWhisperJson(JSON.stringify({
    transcription: [{
      offsets: { from: 1000, to: 3000 },
      text: ' 某985 招生',
      tokens: [
        { text: '[_BEG_]', p: 0.99 },
        { text: '某', p: 0.9 },
        { text: '985', p: 0.4 },
        { text: '，', p: 0.99 },
        { text: '招生', p: 0.8 },
      ],
    }],
  }))
  check('whisper full json carries per-cue token confidence', Math.abs(full[0].confidence - 0.7) < 0.001, `confidence=${full[0].confidence}`)
  const args = buildWhisperArgs({ modelPath: 'm.bin', audioPath: 'a.wav', prefix: 'p' })
  check('whisper requests full json (-ojf) for token probabilities', args.includes('-ojf') && !args.includes('-oj'), JSON.stringify(args))
  const mergedConf = mergeCues([
    { from: 0, to: 1, text: '你好世界', confidence: 0.9 },
    { from: 1.1, to: 2, text: '今天', confidence: 0.5 },
  ])
  check('mergeCues keeps a length-weighted confidence', mergedConf.length === 1 && Math.abs(mergedConf[0].confidence - ((0.9 * 4 + 0.5 * 2) / 6)) < 0.002, JSON.stringify(mergedConf))

  const sense = assessTranscript([
    { from: 0, to: 2, text: '他考上了某985大学' },
    { from: 3, to: 5, text: '这是AI时代的选择' },
    { from: 6, to: 8, text: '眼高手底的人很多' },
  ], { engineId: 'sensevoice', model: 'sensevoice' })
  check('sensevoice transcript is marked heuristic and unproofread', sense.summary.confidenceLevel === 'heuristic' && sense.summary.unproofread === true)
  check('sensevoice flags digit/latin/proper-noun cues for review', sense.summary.counts.verify === 2 && sense.cues[0].verify.includes('数字') && sense.cues[1].verify.includes('英文/缩写'), JSON.stringify(sense.summary.verify))
  const header = renderQualityHeader(sense.summary)
  check('quality header says not proofread and lists lines to verify', /不输出置信度/.test(header) && /建议核对/.test(header) && /某985/.test(header), header)
  check('plain sentence has no verify reason', verifyReasons('今天天气很好').length === 0)

  const whisper = assessTranscript([
    { from: 0, to: 2, text: '今天天气很好', confidence: 0.92 },
    { from: 2, to: 4, text: '这个数字是 985', confidence: 0.31 },
  ], { engineId: 'whisper', model: 'small' })
  check('whisper summary uses token probabilities and low-confidence list', whisper.summary.confidenceLevel === 'token-probability' && whisper.summary.counts.lowConfidence === 1 && whisper.summary.meanConfidence === 0.615, JSON.stringify(whisper.summary))
  check('whisper quality header reports mean confidence', /平均词置信度 0.615/.test(renderQualityHeader(whisper.summary)))

  const sparse = computeCoverage({ times: [30, 120, 300, 600, 900], spanStart: 0, spanEnd: 1020 })
  check('sparse frame sample is labelled a spot check', sparse.sparse === true && sparse.level === 'sparse' && /spot check/.test(sparse.warning), JSON.stringify(sparse))
  check('coverage counts edge gaps (head 30s, tail 120s)', sparse.maxGapSec === 300 && sparse.avgGapSec === 204, JSON.stringify(sparse))
  const defaultThresholdSample = computeCoverage({ times: Array.from({ length: 20 }, (_, i) => i * 60.7), spanStart: 0, spanEnd: 19 * 60 + 14.6 })
  check('default reader coverage threshold flags a full-span 19m14s 20-frame sample as a sparse spot check', defaultThresholdSample.level === 'sparse' && defaultThresholdSample.coversFullSpan === true && defaultThresholdSample.maxGapSec >= 60 && /sparse spot check/i.test(defaultThresholdSample.warning) && /not continuous or complete content coverage/i.test(defaultThresholdSample.warning), JSON.stringify(defaultThresholdSample))
  const dense = computeCoverage({ times: [0, 2, 4, 6, 8, 10], spanStart: 0, spanEnd: 10 })
  check('dense frame sample is adequate', dense.sparse === false && dense.level === 'adequate' && dense.warning === null)
  const empty = computeCoverage({ times: [], spanStart: 0, spanEnd: 100 })
  check('empty coverage reports none', empty.level === 'none' && /no frame/.test(empty.warning))
}

// ---- 0.9.0 cache capacity rule ----
{
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-video-cache-'))
  try {
    const root = join(tmp, '.video-read')
    const mk = async (name, bytes, ageDays) => {
      await mkdir(join(root, name), { recursive: true })
      await writeFile(join(root, name, 'source.mp4'), Buffer.alloc(bytes))
      const when = new Date(Date.now() - ageDays * 24 * 3600 * 1000)
      await utimes(join(root, name, 'source.mp4'), when, when)
      await utimes(join(root, name), when, when)
    }
    await mk('oldest', 400, 10)
    await mk('middle', 400, 5)
    await mk('newest', 400, 1)
    const status = await cacheStatus(root, { ttlDays: 14, maxBytes: 1000 })
    check('cacheStatus reports capacity overrun', status.totalBytes === 1200 && status.overCapacity === true && status.maxBytes === 1000, JSON.stringify({ total: status.totalBytes, over: status.overCapacity }))
    const dry = await pruneCache(root, { ttlDays: 14, maxBytes: 1000, dryRun: true })
    check('dry-run capacity prune plans the oldest directory only', dry.removedBySize === 1 && dry.removed[0].name === 'oldest' && dry.removedBytes === 400, JSON.stringify(dry))
    const pruned = await pruneCache(root, { ttlDays: 14, maxBytes: 1000, protect: ['newest'] })
    let oldestGone = false
    let middleKept = false
    try { await stat(join(root, 'oldest')); oldestGone = false } catch { oldestGone = true }
    try { middleKept = (await stat(join(root, 'middle'))).isDirectory() } catch {}
    check('capacity prune removes the least-recently-used and keeps the rest', oldestGone && middleKept && pruned.removedBySize === 1 && pruned.remainingBytes === 800, JSON.stringify(pruned))
    const protectedRun = await autoPruneCache(root, { ttlDays: 0, maxBytes: 400, protect: ['newest'] })
    check('autoPruneCache protects the active directory', protectedRun.removedCount === 1 && protectedRun.removed[0].name === 'middle', JSON.stringify(protectedRun))
    let newestKept = false
    try { newestKept = (await stat(join(root, 'newest'))).isDirectory() } catch {}
    check('active directory survives capacity auto-prune', newestKept)
    const noop = await autoPruneCache(root, { ttlDays: 0, maxBytes: 0 })
    check('autoPruneCache is a no-op when both rules are off', noop === null)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

console.log(`
${fail ? 'FAILED' : 'ALL OK'} ${pass}/${pass + fail}`)
if (fail) process.exitCode = 1
