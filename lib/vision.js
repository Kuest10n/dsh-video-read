/**
 * Shared image-capable LLM plumbing.
 *
 * Both the caption bridge (one frame -> one description) and the default OCR
 * engine (one contact sheet -> transcript lines) send image blocks to a model
 * through the Host LLM service. Keeping the route resolution and the streaming
 * call in one place means the two features can never disagree about which
 * provider/model is allowed to see pixels.
 */

/**
 * Decide which provider/model may be asked to look at an image.
 *
 * A caption/OCR request contains image blocks, so it must use ONE complete
 * route: never combine a configured provider with the current text-only
 * route's model, and never fall back to a route that did not declare image
 * input.
 * @returns {{provider:string, model:string, source:'configured'|'session'}|null}
 */
export function resolveVisionRoute({ cfg = {}, route = null } = {}) {
  const configuredProvider = String(cfg.captionProvider ?? cfg.visionProvider ?? '').trim()
  const configuredModel = String(cfg.captionModel ?? cfg.visionModel ?? '').trim()
  if (configuredProvider && configuredModel) return { provider: configuredProvider, model: configuredModel, source: 'configured' }
  const routeProvider = String(route?.provider ?? '').trim()
  const routeModel = String(route?.model ?? '').trim()
  if (route?.capable && routeProvider && routeModel) return { provider: routeProvider, model: routeModel, source: 'session' }
  return null
}

/** Human-readable reason a vision call cannot be made. */
export function visionRouteProblem({ cfg = {}, route = null } = {}) {
  const resolved = resolveVisionRoute({ cfg, route })
  if (resolved) return null
  if (String(cfg.captionProvider ?? '').trim() && !String(cfg.captionModel ?? '').trim()) {
    return 'captionProvider is set but captionModel is empty: an image request needs both halves of one route'
  }
  if (route && !route.capable) {
    return 'the current model route does not accept images and no captionProvider/captionModel pair is configured'
  }
  return 'no image-capable route is configured (select a vision model in the Video Reader settings panel)'
}

/**
 * Stream one vision request and return the concatenated text.
 * @returns {Promise<{text:string, chunks:string[], finishReason:string|null}>}
 */
export async function streamVisionText({ ctx, route, system, prompt, imageAttachments = [], maxTokens = 800, signal, timeoutMs = 120_000 } = {}) {
  let llm = null
  try {
    llm = ctx.get('llm')
  } catch {}
  if (!llm?.stream) {
    const error = new Error('the llm service is unavailable')
    error.code = 'E_NO_LLM'
    throw error
  }
  const signals = [signal, AbortSignal.timeout(timeoutMs)].filter(Boolean)
  const callSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
  const content = [{ type: 'text', text: prompt }]
  for (const attachment of imageAttachments) content.push({ type: 'image', attachment })
  const messages = [
    {
      id: `video-vision-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content,
      source: { kind: 'plugin', plugin: 'dsh-video-read' },
    },
  ]
  let text = ''
  const chunkTypes = new Set()
  let finishReason = null
  for await (const chunk of llm.stream({
    provider: route.provider,
    model: route.model,
    messages,
    system,
    maxTokens,
    purpose: 'compaction',
    signal: callSignal,
  })) {
    chunkTypes.add(chunk?.type)
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    if (chunk?.type === 'finish') finishReason = chunk.reason ?? 'unknown'
  }
  return { text, chunks: [...chunkTypes].filter(Boolean), finishReason }
}
