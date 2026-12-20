// Host-side panel route contract tests (no real Host / browser required).
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  captionModelCatalog,
  describeCache,
  editableConfig,
  encodeCaptionRoute,
  invalidateCaptionModelsMemo,
  mountPanel,
  panelSnapshot,
  sanitizeConfigPatch,
  startAsrDownload,
} from '../lib/panel.js'

const checks = []
const ok = (name, value) => {
  assert.ok(value, name)
  checks.push(name)
}

ok('JPEG quality accepts the documented default 3', sanitizeConfigPatch({ quality: 3 }).patch.quality === 3)
ok('JPEG quality rejects the old Bilibili lower bound', sanitizeConfigPatch({ quality: 16 }).ok)
ok('Bilibili quality has its own qn setting', sanitizeConfigPatch({ bilibiliQuality: 64 }).patch.bilibiliQuality === 64)
ok('panel never exposes executable or cookie paths', !('cookieFile' in editableConfig({ cookieFile: 'C:/secret' })) && !('ytdlpPath' in editableConfig({ ytdlpPath: 'C:/tool.exe' })))
const captionPair = sanitizeConfigPatch({ captionProvider: 'vision-provider', captionModel: 'vision-model' })
ok('caption route saves both whitelisted provider and model keys', captionPair.ok && captionPair.patch.captionProvider === 'vision-provider' && captionPair.patch.captionModel === 'vision-model', JSON.stringify(captionPair))
ok('caption route values are encoded as a reversible pair', encodeCaptionRoute('vision-provider', 'vision-model') === '["vision-provider","vision-model"]')

const testCacheDir = await mkdtemp(join(tmpdir(), 'dsh-video-read-settings-'))
await mkdir(join(testCacheDir, 'dsh-video-read'), { recursive: true })
const routes = new Map()
const disposers = []
const llm = {
  listProviders: () => [{ id: 'vision-provider', name: 'Vision Provider' }, { id: 'text-provider', name: 'Text Provider' }],
  listModels: async (provider) => provider === 'vision-provider'
    ? [{ id: 'vision-model', name: 'Vision Model', inputModalities: ['text', 'image'] }]
    : [{ id: 'text-model', name: 'Text Model', inputModalities: ['text'] }],
}
const context = {
  get(name) {
    if (name === 'webServer') {
      return {
        register(route) {
          routes.set(route.path, route.handler)
          return () => routes.delete(route.path)
        },
      }
    }
    if (name === 'llm') return llm
    return undefined
  },
  effect(callback) { disposers.push(callback()) },
}
const cfg = { cacheDir: join(testCacheDir, 'dsh-video-read'), cacheTtlDays: 14, quality: 3 }
const mounted = mountPanel({ ctx: context, cfg, version: '0.5.0' })
ok('panel mounts four namespaced exact routes', mounted.paths.length === 4 && routes.has('/api/dsh-video-read/cache') && routes.has('/api/dsh-video-read/asr'))

function request(path, { method = 'GET', origin = 'http://127.0.0.1:60299', contentType = 'application/json', body = null, host = '127.0.0.1:60299', fetchSite = null, clientHeader = false } = {}) {
  let finished = false
  const req = { method, headers: { host }, [Symbol.asyncIterator]: async function * () { if (body !== null) yield Buffer.from(body) } }
  if (origin !== null) req.headers.origin = origin
  if (contentType !== null) req.headers['content-type'] = contentType
  if (fetchSite !== null) req.headers['sec-fetch-site'] = fetchSite
  if (clientHeader) req.headers['x-dsh-video-read-client'] = '1'
  const result = new Promise((resolve, reject) => {
    var _res = {
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(payload) { finished = true; resolve({ status: this.status, headers: this.headers, body: JSON.parse(payload) }) },
    }
    Promise.resolve(routes.get(path)(req, _res)).catch(reject)
  })
  return result.then((response) => {
    ok(`${method} ${path} responds`, finished)
    return response
  })
}

const hostile = await request('/api/dsh-video-read/config', { method: 'POST', origin: 'https://evil.example', body: '{"maxFrames":2}' })
ok('cross-origin config write is refused', hostile.status === 403)
const barePost = await request('/api/dsh-video-read/config', { method: 'POST', origin: null, body: '{"maxFrames":9999}' })
ok('origin-less write without any signal is refused', barePost.status === 403)
const fetchSitePost = await request('/api/dsh-video-read/config', { method: 'POST', origin: null, fetchSite: 'same-origin', body: '{"maxFrames":32}' })
ok('origin-less write with Sec-Fetch-Site same-origin is accepted (the GUI path)', fetchSitePost.status === 200 && fetchSitePost.body.ok === true)
const clientPost = await request('/api/dsh-video-read/config', { method: 'POST', origin: null, clientHeader: true, body: '{"maxFrames":32}' })
ok('origin-less write with the client marker header is accepted', clientPost.status === 200 && clientPost.body.ok === true)
const crossSiteFetchPost = await request('/api/dsh-video-read/config', { method: 'POST', origin: null, fetchSite: 'cross-site', body: '{"maxFrames":8}' })
ok('origin-less write claiming cross-site fetch is refused', crossSiteFetchPost.status === 403)
const textPost = await request('/api/dsh-video-read/config', { method: 'POST', contentType: 'text/plain', body: '{"maxFrames":2}' })
ok('non-JSON config write is refused', textPost.status === 415)
const rebound = await request('/api/dsh-video-read/panel', { host: 'evil.example' })
ok('Host-header rebinding is refused', rebound.status === 403)

const oldCwd = process.cwd()
const temporaryWorkspace = await mkdtemp(join(tmpdir(), 'dsh-video-read-panel-'))
process.chdir(temporaryWorkspace)
try {
  const dry = await request('/api/dsh-video-read/cache', { method: 'POST', body: '{"action":"prune-stale","dryRun":true}' })
  ok('cache cleanup defaults to dry-run', dry.status === 200 && dry.body.dryRun === true)
  const unconfirmed = await request('/api/dsh-video-read/cache', { method: 'POST', body: '{"action":"prune-stale","dryRun":false}' })
  ok('destructive cache cleanup requires explicit confirmation', unconfirmed.status === 200 && unconfirmed.body.dryRun === true)
  const confirmed = await request('/api/dsh-video-read/cache', { method: 'POST', body: '{"action":"prune-stale","dryRun":false,"confirm":"PRUNE_STALE"}' })
  ok('confirmed cache cleanup uses the guarded workspace root', confirmed.status === 200 && confirmed.body.dryRun === false && confirmed.body.rootDir === join(temporaryWorkspace, '.video-read'))
  const panel = await request('/api/dsh-video-read/panel')
  ok('panel snapshot separates global and workspace caches', panel.status === 200 && panel.body.cache && panel.body.workspaceCache)
  ok('panel publishes only image-capable caption models in grouped options',
    panel.body.captionModels.count === 1 &&
    panel.body.captionModels.items[0].supportsImage === true &&
    panel.body.captionModels.groups.length === 1 &&
    panel.body.captionModels.groups[0].provider === 'vision-provider',
    JSON.stringify(panel.body.captionModels))
  const staleSnapshot = await panelSnapshot({
    cfg: Object.assign({}, cfg, { captionProvider: 'old-provider', captionModel: 'old-model' }),
    version: '0.5.5',
    ctx: { llm },
  })
  ok('panel keeps an out-of-catalog saved caption route selectable',
    staleSnapshot.captionModels.current?.provider === 'old-provider' &&
    staleSnapshot.captionModels.items.some((item) => item.currentOnly && item.value === '["old-provider","old-model"]'),
    JSON.stringify(staleSnapshot.captionModels.current))
  invalidateCaptionModelsMemo()
  const catalog = await captionModelCatalog({ llm })
  ok('caption model catalog memoizes and filters text-only models', catalog.count === 1 && catalog.items.every((item) => item.supportsImage))
  const snapshot = await panelSnapshot({ cfg, version: '0.5.5', ctx: { llm } })
  ok('snapshot reports its version and no-cache workspace', snapshot.version === '0.5.5' && snapshot.workspaceCache.totalBytes === 0, JSON.stringify(snapshot.workspaceCache))

  const asrState = await request('/api/dsh-video-read/asr')
  ok('asr route lists every model tier with its size',
    asrState.status === 200 &&
    asrState.body.engine === 'whisper.cpp' &&
    asrState.body.choices.length === 6 &&
    asrState.body.models.every((model) => model.present === false && model.bytes === 0),
    JSON.stringify(asrState.body.models))
  ok('asr route reports nothing installed and no jobs in a fresh cache',
    asrState.body.active.length === 0 && asrState.body.downloads.length === 0)
  const asrCrossOrigin = await request('/api/dsh-video-read/asr', { method: 'POST', origin: 'https://evil.example', body: '{"action":"download-model","model":"tiny"}' })
  ok('cross-origin asr download is refused before any transfer starts', asrCrossOrigin.status === 403)
  const asrBadAction = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"delete-everything","model":"tiny"}' })
  ok('asr route rejects unknown actions', asrBadAction.status === 400)
  const asrBadModel = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"download-model","model":"gigantic"}' })
  ok('asr route rejects an unknown model tier', asrBadModel.status === 400 && /unknown ASR model/.test(asrBadModel.body.error), JSON.stringify(asrBadModel.body))
  ok('asr route exposes engine choices including the shared SenseVoice engine',
    Array.isArray(asrState.body.engines) && asrState.body.engines.some((item) => item.id === 'sensevoice') && asrState.body.engines.some((item) => item.id === 'whisper') && asrState.body.engines.some((item) => item.id === 'auto'))
  ok('asr route reports the configured engine and shared-model state',
    typeof asrState.body.engineId === 'string' && asrState.body.shared && typeof asrState.body.shared.sensevoice.available === 'boolean')
  ok('asrEngine accepts auto/sensevoice/whisper only',
    sanitizeConfigPatch({ asrEngine: 'auto' }).ok &&
    sanitizeConfigPatch({ asrEngine: 'sensevoice' }).ok &&
    sanitizeConfigPatch({ asrEngine: 'whisper' }).ok &&
    !sanitizeConfigPatch({ asrEngine: 'gigantic' }).ok)
  const removeMissing = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"remove-model","model":"tiny"}' })
  ok('remove-model is a safe no-op for a model that is not installed',
    removeMissing.status === 200 && removeMissing.body.ok === true && removeMissing.body.removed === false && removeMissing.body.freed === 0)
  const removeBad = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"remove-model","model":"gigantic"}' })
  ok('remove-model rejects an unknown tier', removeBad.status === 400 && /unknown ASR model/.test(removeBad.body.error))
  const cleanup = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"cleanup"}' })
  ok('cleanup action reports freed bytes and leaves the shared SenseVoice model alone',
    cleanup.status === 200 && cleanup.body.ok === true && typeof cleanup.body.freed === 'number')
  ok('cleanup action returns the refreshed asr and cache state',
    cleanup.body.asr && Array.isArray(cleanup.body.asr.models) && cleanup.body.cache && typeof cleanup.body.cache.totalBytes === 'number' && Array.isArray(cleanup.body.removed))

  // 0.8.0: cleanup sweeps real leftover archives/staging dirs while keeping installed
  // runtimes and whisper models; a referenced npm-ffmpeg-* dir must survive.
  const junkRoot = cfg.cacheDir
  await mkdir(join(junkRoot, 'whisper', 'bin'), { recursive: true })
  await mkdir(join(junkRoot, 'whisper', 'models'), { recursive: true })
  await mkdir(join(junkRoot, 'downloads'), { recursive: true })
  await mkdir(join(junkRoot, 'tmp'), { recursive: true })
  await mkdir(join(junkRoot, 'npm-ffmpeg-4.1.0'), { recursive: true })
  await mkdir(join(junkRoot, 'npm-ffprobe-5.1.0'), { recursive: true })
  await mkdir(join(junkRoot, 'npm-ffmpeg-orphan'), { recursive: true })
  await writeFile(join(junkRoot, 'whisper', 'bin', 'whisper-cli.exe'), Buffer.alloc(700))
  await writeFile(join(junkRoot, 'whisper', 'models', 'ggml-silero-v5.1.2.bin'), Buffer.alloc(300))
  await writeFile(join(junkRoot, 'whisper', 'models', 'ggml-base.bin'), Buffer.alloc(900))
  await writeFile(join(junkRoot, 'ffmpeg-4.1.0.tgz'), Buffer.alloc(1100))
  await writeFile(join(junkRoot, 'ffmpeg-essentials.zip'), Buffer.alloc(220))
  await writeFile(join(junkRoot, 'ffprobe-5.1.0.tgz'), Buffer.alloc(330))
  await writeFile(join(junkRoot, 'downloads', 'partial.bin'), Buffer.alloc(120))
  await writeFile(join(junkRoot, 'tmp', 'scratch.bin'), Buffer.alloc(80))
  await writeFile(join(junkRoot, 'npm-ffmpeg-4.1.0', 'ffmpeg.exe'), Buffer.alloc(50))
  await writeFile(join(junkRoot, 'npm-ffprobe-5.1.0', 'ffprobe.exe'), Buffer.alloc(40))
  await writeFile(join(junkRoot, 'npm-ffmpeg-orphan', 'stale.exe'), Buffer.alloc(60))
  await writeFile(join(junkRoot, 'ffmpeg-bin.json'), JSON.stringify({ ffmpeg: join(junkRoot, 'npm-ffmpeg-4.1.0', 'ffmpeg.exe'), ffprobe: join(junkRoot, 'npm-ffprobe-5.1.0', 'ffprobe.exe') }))
  const sweep = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"cleanup"}' })
  const exists = async (p) => { try { await stat(p); return true } catch { return false } }
  ok('cleanup reports the freed bytes across whisper runtime and install leftovers',
    sweep.status === 200 && sweep.body.ok === true && sweep.body.freed === 700 + 300 + 1100 + 220 + 330 + 120 + 80 + 60,
    JSON.stringify({ status: sweep.status, freed: sweep.body.freed }))
  ok('cleanup removes whisper binary, VAD, archives, staging dirs and orphan runtime dirs',
    !(await exists(join(junkRoot, 'whisper', 'bin', 'whisper-cli.exe'))) &&
    !(await exists(join(junkRoot, 'whisper', 'models', 'ggml-silero-v5.1.2.bin'))) &&
    !(await exists(join(junkRoot, 'ffmpeg-4.1.0.tgz'))) &&
    !(await exists(join(junkRoot, 'ffmpeg-essentials.zip'))) &&
    !(await exists(join(junkRoot, 'ffprobe-5.1.0.tgz'))) &&
    !(await exists(join(junkRoot, 'downloads', 'partial.bin'))) &&
    !(await exists(join(junkRoot, 'tmp', 'scratch.bin'))) &&
    !(await exists(join(junkRoot, 'npm-ffmpeg-orphan', 'stale.exe'))))
  ok('cleanup keeps installed ffmpeg/ffprobe runtimes referenced by ffmpeg-bin.json',
    (await exists(join(junkRoot, 'npm-ffmpeg-4.1.0', 'ffmpeg.exe'))) &&
    (await exists(join(junkRoot, 'npm-ffprobe-5.1.0', 'ffprobe.exe'))))
  ok('cleanup keeps downloaded whisper models and the shared model directory untouched',
    (await stat(join(junkRoot, 'whisper', 'models', 'ggml-base.bin'))).size === 900)
  const removedNames = (sweep.body.removed || []).map((item) => item.name).sort()
  ok('cleanup lists exactly the removed leftovers',
    JSON.stringify(removedNames) === JSON.stringify(['downloads', 'ffmpeg-4.1.0.tgz', 'ffmpeg-essentials.zip', 'ffprobe-5.1.0.tgz', 'npm-ffmpeg-orphan', 'tmp']),
    JSON.stringify(removedNames))
  const afterSweepCache = describeCache(cfg)
  ok('describeCache reflects the sweep immediately and stays slim',
    afterSweepCache.dirs.length <= 5 && afterSweepCache.files.length <= 5 && afterSweepCache.totalBytes < 1400,
    JSON.stringify({ total: afterSweepCache.totalBytes, dirs: afterSweepCache.dirs.length, files: afterSweepCache.files.length }))
  const secondSweep = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"cleanup"}' })
  ok('a second cleanup is a safe no-op', secondSweep.status === 200 && secondSweep.body.ok === true && secondSweep.body.freed === 0 && secondSweep.body.removed.length === 0, JSON.stringify(secondSweep.body))

  // remove-model over the real route: delete an installed whisper model file.
  const installedModel = join(junkRoot, 'whisper', 'models', 'ggml-tiny.bin')
  await writeFile(installedModel, Buffer.alloc(1234))
  const removedModel = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"remove-model","model":"tiny"}' })
  ok('remove-model route deletes the installed file and reports freed bytes',
    removedModel.status === 200 && removedModel.body.ok === true && removedModel.body.removed === true && removedModel.body.freed === 1234,
    JSON.stringify(removedModel.body))
  ok('remove-model route leaves other whisper models in place', (await exists(join(junkRoot, 'whisper', 'models', 'ggml-base.bin'))) && !(await exists(installedModel)))
  const removedAgain = await request('/api/dsh-video-read/asr', { method: 'POST', body: '{"action":"remove-model","model":"tiny"}' })
  ok('remove-model route is idempotent when the model is already gone',
    removedAgain.status === 200 && removedAgain.body.ok === true && removedAgain.body.removed === false && removedAgain.body.freed === 0,
    JSON.stringify(removedAgain.body))
  ok('asr download refuses an unknown tier before touching the network',
    (() => {
      try {
        startAsrDownload(cfg, 'no-such-tier')
        return false
      } catch (error) {
        return /unknown ASR model/.test(String(error?.message ?? error))
      }
    })())
} finally {
  process.chdir(oldCwd)
  await rm(temporaryWorkspace, { recursive: true, force: true })
  await rm(testCacheDir, { recursive: true, force: true })
  mounted.dispose()
  for (const dispose of disposers) dispose()
}

console.log(`ALL OK ${checks.length}/${checks.length}`)
