// Offline contract test for the prebuilt client bundle (lib/client.js).
//
// The browser loads this file as a classic script that calls
// window.__ModuleLoader__.load({ id, factory }). We run exactly that shape in a
// sandbox with a stub require(), then drive the plugin's apply() against a stub
// slots service, so a broken factory, a bad registration or a missing export
// fails here instead of silently in the page.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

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

const file = resolve(import.meta.dirname, '..', 'lib', 'client.js')
const source = readFileSync(file, 'utf8')
const registrations = []
let loadCall = null

let confirmCalls = 0
let confirmAnswer = true
const windowStub = {
  __ModuleLoader__: {
    load(options) {
      loadCall = options
    },
  },
  confirm(message) {
    confirmCalls += 1
    return confirmAnswer
  },
}

// Classic-script body; `window` is the only free global it may touch at load.
Function('window', source)(windowStub)
check('bundle calls load once', loadCall !== null)
check('bundle id matches package', loadCall?.id === 'dsh-video-read', String(loadCall?.id))
check('bundle factory is a function', typeof loadCall?.factory === 'function')

const hooks = {
  createElement: () => null,
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
}
const requireStub = (specifier) => {
  if (specifier === 'react') return hooks
  if (specifier === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null }
  if (specifier === '@deepseek-ai/cordis') return {}
  throw new Error(`client bundle requested unexpected module ${specifier}`)
}

let exportsObject = null
try {
  exportsObject = loadCall.factory(requireStub)
} catch (error) {
  check('bundle factory runs', false, String(error?.stack ?? error))
}
check('bundle factory runs', exportsObject !== null)
check('bundle exports name', typeof exportsObject?.name === 'string', String(exportsObject?.name))
check('bundle exports apply', typeof exportsObject?.apply === 'function')
check('bundle injects slots', Array.isArray(exportsObject?.inject) && exportsObject.inject.includes('slots'), JSON.stringify(exportsObject?.inject))

const ctx = {
  slots: {
    inject(slotName, callback) {
      check('applied injects settings.section', slotName === 'settings.section', String(slotName))
      return callback()
    },
    register(registration, component) {
      registrations.push({ registration, component })
      return () => {}
    },
  },
}
try {
  exportsObject.apply(ctx)
} catch (error) {
  check('apply runs against stub context', false, String(error?.stack ?? error))
}
check('apply runs against stub context', registrations.length === 1)
const entry = registrations[0]
check('registration name', entry?.registration?.name === 'settings.section', JSON.stringify(entry?.registration?.name))
check('registration id', entry?.registration?.id === 'dsh-video-read', JSON.stringify(entry?.registration?.id))
check('registration order', entry?.registration?.order === 140, String(entry?.registration?.order))
check('registration label', typeof entry?.registration?.label === 'function' && entry.registration.label() === 'Video Reader')
check('component is a function', typeof entry?.component === 'function')

// A registration rejected by the shell (duplicate id, slot not mounted) must not
// crash the plugin: apply() swallows and keeps the rest of the bundle alive.
const failingCtx = {
  slots: {
    inject(slotName, callback) {
      return callback()
    },
    register() {
      throw new Error('slot unavailable')
    },
  },
}
let survived = true
try {
  exportsObject.apply(failingCtx)
} catch {
  survived = false
}
check('apply survives a rejected registration', survived)

// Render the panel with a populated response, including the live model
// catalog. The old useState stub always returned `loading`, so it never
// exercised the real settings form; this one returns a ready snapshot and
// captures the draft setter so the caption <select> can be driven offline.
const rendered = []
let effect = null
let hookIndex = 0
let capturedDraft = null
const captionValue = '["vision-provider","vision-model"]'
const draftEdits = {
  captionProvider: 'vision-provider',
  captionModel: 'vision-model',
  captionRoute: captionValue,
}
const renderHooks = {
  createElement: (type, props, ...children) => {
    const node = { type, props: props || {}, children }
    rendered.push(node)
    return node
  },
  useState: (initial) => {
    hookIndex += 1
    if (hookIndex === 1) return [{ status: 'ready', data: fixture, error: null, stale: false }, () => {}]
    if (hookIndex === 2) {
      return [draftEdits, (updater) => {
        capturedDraft = typeof updater === 'function' ? updater(draftEdits) : updater
      }]
    }
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect: (callback) => { effect = callback },
  __effects: () => effect,
}
const panelModule = loadCall.factory((specifier) => {
  if (specifier === 'react') return renderHooks
  return requireStub(specifier)
})
registrations.length = 0
panelModule.apply(ctx)
const panelEntry = registrations[0]
const fixture = {
  version: '0.5.5',
  config: { maxFrames: 16, quality: 3, bilibiliQuality: 64, autoDownloadFfmpeg: true, captionProvider: 'vision-provider', captionModel: 'vision-model', asrEngine: 'auto', asrModel: '', asrLanguage: 'auto', ocrEngine: 'auto' },
  asr: {
    models: [{ id: 'base', file: 'ggml-base.bin', label: 'Base', expectedBytes: 147951465, present: true, bytes: 147951465 }],
    choices: [{ id: 'tiny', label: 'Tiny', bytes: 77691713 }, { id: 'base', label: 'Base', bytes: 147951465 }],
    downloads: [],
    active: [],
    engines: [
      { id: 'auto', label: '自动检测（优先共享 SenseVoice，其次 whisper.cpp）', available: true },
      { id: 'sensevoice', label: 'SenseVoice（共享 dsh-voice-mode 模型）', available: true },
      { id: 'whisper', label: 'whisper.cpp（本插件独立模型）', available: true },
    ],
    engine: 'whisper.cpp',
    engineId: 'auto',
    shared: { sensevoice: { available: true, note: '', modelBytes: 228000000 } },
  },
  captionModels: {
    selected: captionValue,
    current: { provider: 'vision-provider', model: 'vision-model' },
    count: 1,
    note: null,
    items: [{ provider: 'vision-provider', model: 'vision-model', value: captionValue, label: 'Vision Model', providerName: 'Vision Provider', supportsImage: true }],
    groups: [{ provider: 'vision-provider', providerName: 'Vision Provider', models: [{ value: captionValue, label: 'Vision Model' }] }],
  },
  progress: { phase: 'downloading', bytes: 50, totalBytes: 100, done: false },
  cache: { root: 'C:/cache', totalBytes: 1024, settingsPath: 'C:/cache/settings.json', dirs: [] },
  workspaceCache: { rootDir: 'C:/workspace/.video-read', totalBytes: 2048, staleBytes: 512, dirCount: 1, ttlDays: 14 },
}
const originalFetch = globalThis.fetch
const originalDocument = globalThis.document
let fetchedPath = ''
let postedConfig = null
const postedBodies = []
let removedVisibilityListener = false
globalThis.fetch = async (path, options) => {
  fetchedPath = String(path)
  if (options?.body) {
    postedBodies.push({ path: String(path), body: JSON.parse(options.body) })
    try { postedConfig = JSON.parse(options.body).config } catch {}
    if (String(path).endsWith('/asr')) {
      return { ok: true, json: async () => ({ ok: true, freed: 4096, removed: [] }) }
    }
  }
  return { ok: true, json: async () => fixture }
}
globalThis.document = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() { removedVisibilityListener = true },
}
let tree = null
let cleanup = null
const tick = () => new Promise((resolve) => setTimeout(resolve, 1))
try {
  tree = panelEntry.component()
  check('panel renders a populated response', tree !== null)
  if (typeof effect === 'function') cleanup = effect()
  await tick()
  check('panel polls the namespaced host route', fetchedPath === '/api/dsh-video-read/panel', fetchedPath)
  check('panel renders without guessing legacy theme tokens', !source.includes('--dsh-surface') && source.includes('--dsw-alias-bg-layer-1'))
  check('panel includes actionable onboarding', source.includes('三步开始') && source.includes('先看文本，再看画面'))
  check('coverage setting defaults to 30s and warns that full-span is not continuous', /coverageMaxGapSec:\s*30/.test(source) && /最大间隔超过其两倍/.test(source) && /全片跨度不代表内容连续覆盖/.test(source), 'coverage helper/default mismatch')
  check('panel cleans through the dedicated cache route', source.includes('API + "/cache"') && source.includes('PRUNE_STALE'))
  check('config fields use block-scoped fieldSpec', source.includes('const fieldSpec') && !source.includes('var spec = byKey'))
  const select = rendered.find((node) => node.type === 'select' && node.props['aria-label'] === '视觉描述模型')
  check('caption model renders as a select', Boolean(select) && select.props.value === captionValue, JSON.stringify(select?.props))
  check('caption model options are grouped by provider', rendered.some((node) => node.type === 'optgroup' && node.props.label === 'Vision Provider'))
  check('caption model list contains the image-capable option', rendered.some((node) => node.type === 'option' && node.props.value === captionValue))
  select.props.onChange({ target: { value: '["vision-provider","vision-model-2"]' } })
  check('selecting a caption route splits provider and model into two config keys',
    capturedDraft &&
    capturedDraft.captionProvider === 'vision-provider' &&
    capturedDraft.captionModel === 'vision-model-2' &&
    !Object.prototype.hasOwnProperty.call(capturedDraft, 'captionRoute'),
    JSON.stringify(capturedDraft))
  const saveButton = rendered.find((node) => node.type === 'button' && node.children.includes('保存设置'))
  check('save button is rendered', Boolean(saveButton))
  saveButton.props.onClick({ stopPropagation() {} })
  await tick()
  check('save posts both whitelisted caption keys and drops the UI-only composite',
    postedConfig &&
    postedConfig.captionProvider === 'vision-provider' &&
    postedConfig.captionModel === 'vision-model' &&
    !Object.prototype.hasOwnProperty.call(postedConfig, 'captionRoute'),
    JSON.stringify(postedConfig))

  // 0.8.0: dropdowns backed by live panel state + model management actions.
  const asrEngineSelect = rendered.find((node) => node.type === 'select' && node.props['aria-label'] === '语音识别引擎')
  check('ASR engine renders as a select with the live engine options', Boolean(asrEngineSelect) && asrEngineSelect.props.value === 'auto' &&
    rendered.some((node) => node.type === 'option' && node.props.value === 'sensevoice') &&
    rendered.some((node) => node.type === 'option' && node.props.value === 'whisper'),
    JSON.stringify(asrEngineSelect?.props))
  asrEngineSelect.props.onChange({ target: { value: 'sensevoice' } })
  check('selecting the ASR engine writes the whitelisted key', capturedDraft && capturedDraft.asrEngine === 'sensevoice', JSON.stringify(capturedDraft))
  const asrModelSelect = rendered.find((node) => node.type === 'select' && node.props['aria-label'] === 'whisper 模型档位')
  check('whisper model renders as a select with an auto-detect option', Boolean(asrModelSelect) && asrModelSelect.props.value === '' &&
    rendered.some((node) => node.type === 'option' && node.props.value === '' && String(node.children).includes('自动检测')),
    JSON.stringify(asrModelSelect?.props))
  const baseOption = rendered.find((node) => node.type === 'option' && node.props.value === 'base')
  check('installed whisper model option explains it is already installed', Boolean(baseOption) && String(baseOption.children).includes('已安装'), JSON.stringify(baseOption?.children))
  asrModelSelect.props.onChange({ target: { value: 'tiny' } })
  check('selecting a whisper model writes the tier id', capturedDraft && capturedDraft.asrModel === 'tiny', JSON.stringify(capturedDraft))
  const biliSelect = rendered.find((node) => node.type === 'select' && node.props['aria-label'] === 'B站下载清晰度')
  check('B站 quality renders as a numeric select with the recommended 720p option', Boolean(biliSelect) && biliSelect.props.value === '64' &&
    rendered.some((node) => node.type === 'option' && node.props.value === '120'), JSON.stringify(biliSelect?.props))
  biliSelect.props.onChange({ target: { value: '80' } })
  check('B站 quality select coerces the value to a number', capturedDraft && capturedDraft.bilibiliQuality === 80, JSON.stringify(capturedDraft))
  const langSelect = rendered.find((node) => node.type === 'select' && node.props['aria-label'] === '语音识别语言')
  check('ASR language renders as a select including Cantonese', Boolean(langSelect) && rendered.some((node) => node.type === 'option' && node.props.value === 'yue'), JSON.stringify(langSelect?.props))
  const ocrSelect = rendered.find((node) => node.type === 'select' && node.props['aria-label'] === '硬字幕识别引擎')
  check('OCR engine renders as a select with auto/local/vision choices', Boolean(ocrSelect) &&
    rendered.some((node) => node.type === 'option' && node.props.value === 'local') &&
    rendered.some((node) => node.type === 'option' && node.props.value === 'vision'), JSON.stringify(ocrSelect?.props))
  check('ASR model card shows the shared SenseVoice availability badge', rendered.some((node) => node.type === 'span' && String(node.children).includes('共享 SenseVoice 可用')))
  const cleanupButton = rendered.find((node) => node.type === 'button' && node.children.includes('清理运行时缓存'))
  check('cleanup runtime cache button is rendered', Boolean(cleanupButton))
  if (cleanupButton) {
    cleanupButton.props.onClick({ stopPropagation() {} })
    await tick()
    await tick()
    const cleanupPost = postedBodies.find((item) => item.path.endsWith('/asr') && item.body.action === 'cleanup')
    check('cleanup button posts the cleanup action to the asr route', Boolean(cleanupPost), JSON.stringify(postedBodies))
  }
  const deleteBase = rendered.find((node) => node.type === 'button' && node.props['aria-label'] === '删除 whisper 模型 base')
  check('installed whisper model renders a delete button', Boolean(deleteBase))
  if (deleteBase) {
    const before = confirmCalls
    confirmAnswer = false
    deleteBase.props.onClick({ stopPropagation() {} })
    await tick()
    check('declining the confirm dialog does not post remove-model', confirmCalls === before + 1 && !postedBodies.some((item) => item.body.action === 'remove-model'))
    confirmAnswer = true
    deleteBase.props.onClick({ stopPropagation() {} })
    await tick()
    await tick()
    const removePost = postedBodies.find((item) => item.path.endsWith('/asr') && item.body.action === 'remove-model')
    check('confirming posts remove-model with the model id', removePost && removePost.body.model === 'base', JSON.stringify(postedBodies))
  }
  check('no download button is offered for an installed model', !rendered.some((node) => node.type === 'button' && node.children.includes('下载')))
} catch (error) {
  check('panel renders a populated response', false, String(error?.stack ?? error))
} finally {
  if (typeof cleanup === 'function') cleanup()
  globalThis.fetch = originalFetch
  if (originalDocument === undefined) delete globalThis.document
  else globalThis.document = originalDocument
}
check('panel removes its visibility listener on unmount', removedVisibilityListener)

console.log(`
${fail ? 'FAILED' : 'ALL OK'} ${pass}/${pass + fail}`)
if (fail) process.exitCode = 1
