/**
 * Model-visible surface rendering and token accounting.
 *
 * The session log is append-only; the surface lists the seqs the model can see
 * after replacements. Everything here reads that surface, never the raw log.
 */

const MAX_MESSAGE_CHARS = 20_000

/** Concatenate text blocks of one content array. */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'tool-call' && typeof block.name === 'string') {
      const args = typeof block.arguments === 'string' ? block.arguments : ''
      parts.push(`[tool-call ${block.name}${args === '' ? '' : ` ${args.slice(0, 300)}`}]`)
    }
  }
  return parts.join('\n').trim()
}

/** Text of one tool-result message: a typed block when present, else plain text blocks. */
function toolResultText(message) {
  const block = Array.isArray(message?.content)
    ? message.content.find(candidate => candidate?.type === 'tool-result')
    : undefined
  if (block !== undefined) return textOf(block.content)
  // Some builds store tool output as ordinary text blocks on the message.
  return textOf(message?.content)
}

/** Whether one event type joins the model-visible surface. */
function isSurfaceType(type) {
  return type === 'user/message' || type === 'assistant/message' || type === 'tool/result'
}

/** Current surface seqs, falling back to append order without a surface projection. */
export function surfaceSeqs(session) {
  const nodes = session?.surface?.nodes
  if (Array.isArray(nodes)) return [...nodes]
  return eventsOf(session).filter(event => isSurfaceType(event?.type)).map(event => event.seq)
}

/** Read the session log through whichever accessor this build exposes. */
export function eventsOf(session) {
  if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
  if (Array.isArray(session?.events)) return session.events
  if (Array.isArray(session?.log)) return session.log
  return []
}

/** Resolve one seq in the session log. */
export function eventAt(session, seq) {
  if (typeof session?.eventAt === 'function') {
    try {
      return session.eventAt(seq)
    } catch {
      return undefined
    }
  }
  const events = eventsOf(session)
  const direct = events[seq]
  if (direct?.seq === seq) return direct
  return events.find(event => event?.seq === seq)
}

/** Role and text visible for one surface event. */
export function surfaceItem(event) {
  if (event?.type === 'user/message') {
    return {
      role: 'user',
      text: textOf(event.data?.content),
      human: event.data?.source?.kind === 'user',
    }
  }
  if (event?.type === 'assistant/message') {
    return { role: 'assistant', text: textOf(event.data?.message?.content), human: false }
  }
  if (event?.type === 'tool/result') {
    return { role: 'tool', text: toolResultText(event.data?.message), human: false }
  }
  return { role: 'unknown', text: '', human: false }
}

/** Full text of one content block for archival: no truncation, full arguments. */
function archiveBlockText(block) {
  if (block?.type === 'text' && typeof block.text === 'string') return block.text
  if (block?.type === 'tool-call' && typeof block.name === 'string') {
    const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
    return `[tool-call ${block.name}]\n${args}`
  }
  if (block?.type === 'reasoning') {
    const body = typeof block.text === 'string' ? block.text : (typeof block.summary === 'string' ? block.summary : '')
    return body === '' ? '' : `[reasoning]\n${body}`
  }
  if (block?.type === 'image') {
    const data = typeof block.data === 'string' ? block.data : ''
    return `[image mime=${block.mimeType ?? 'unknown'} base64_chars=${data.length}]`
  }
  if (block?.type === 'tool-result') return textOf(block.content)
  return ''
}

/**
 * Verbatim text of one surface event for archive storage.
 *
 * The rendered projection used for prompts truncates tool arguments and drops
 * reasoning blocks, so archives must not reuse it: they are the only copy of a
 * pruned span.
 */
export function rawTextOf(event) {
  const message = event?.type === 'tool/result' ? event.data?.message : event?.data?.message
  const content = event?.type === 'user/message' ? event.data?.content : (message?.content ?? event?.data?.content)
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    const text = archiveBlockText(block)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n').trim()
}

function truncate(text, limit) {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n[... truncated ${text.length - limit} chars ...]`
}

/**
 * Render the surface as numbered items for maintenance and pruning prompts.
 * @param session live session.
 * @param options per-message and total byte bounds.
 * @returns numbered items plus the rendered text.
 */
export function renderSurfaceItems(session, options = {}) {
  const maxBytes = options.maxBytes ?? 120_000
  const perMessage = options.maxMessageChars ?? MAX_MESSAGE_CHARS
  const seqs = surfaceSeqs(session)
  const items = []
  const lines = []
  let used = 0
  for (let index = 0; index < seqs.length; index += 1) {
    const seq = seqs[index]
    const event = eventAt(session, seq)
    if (event === undefined) continue
    const { role, text, human } = surfaceItem(event)
    const bounded = truncate(text === '' ? '(no text content)' : text, perMessage)
    const header = `[${index}] seq=${seq} ${role}${human ? ' (human instruction)' : ''}\n`
    const block = `${header}${bounded}\n`
    const cost = Buffer.byteLength(block, 'utf8')
    if (used + cost > maxBytes) {
      lines.push('[... later items omitted to fit the input budget ...]')
      break
    }
    used += cost
    lines.push(block)
    items.push({ index, seq, role, human, chars: text.length })
  }
  return { items, text: lines.join('\n'), truncated: used >= maxBytes }
}

/** Cheap token estimate used when the token meter is unavailable. */
function approxTokens(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4)
}

/**
 * Measure the surface and the tokens appended after a checkpoint seq.
 * @param session live session.
 * @param meter optional `ctx.tokenMeter`.
 * @param checkpointSeq last checkpoint marker seq, or undefined.
 * @returns total/living tokens, tokens since the checkpoint, and the window.
 */
export function measureSurface(session, meter, checkpointSeq) {
  const seqs = surfaceSeqs(session)
  let total = 0
  let since = 0
  for (const seq of seqs) {
    const event = eventAt(session, seq)
    if (event === undefined) continue
    let tokens
    const message = event.type === 'assistant/message' || event.type === 'tool/result'
      ? event.data?.message
      : event.type === 'user/message' ? event.data : undefined
    if (meter !== undefined && message !== undefined && typeof meter.estimateMessage === 'function') {
      try {
        tokens = meter.estimateMessage(message)
      } catch {
        tokens = approxTokens(surfaceItem(event).text)
      }
    } else {
      tokens = approxTokens(surfaceItem(event).text)
    }
    total += tokens
    if (checkpointSeq !== undefined && seq > checkpointSeq) since += tokens
  }
  // A session without a checkpoint has no baseline: all visible tokens are new.
  if (checkpointSeq === undefined) since = total
  let window
  if (meter !== undefined && typeof meter.contextPressure === 'function') {
    try {
      const pressure = meter.contextPressure(session)
      if (Number.isFinite(pressure?.contextWindow) && pressure.contextWindow > 0) {
        window = pressure.contextWindow
      }
    } catch {
      // A missing projection falls back to the configured window.
    }
  }
  return { total, since, window }
}

/**
 * Whether a step is currently open on this session.
 *
 * Appending a message while a step is open places it between an assistant tool
 * call and that call's result; the DeepSeek Messages protocol rejects such a
 * request ("tool calls need immediate results"). Writers outside the agent loop
 * must therefore wait for a step boundary.
 *
 * This is a best-effort lifecycle read: some builds expose only durable events
 * to `snapshotEvents`, so {@link openToolCalls} is the authoritative check.
 *
 * @param session live session.
 * @returns true while a step is executing.
 */
export function stepIsOpen(session) {
  const events = eventsOf(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]?.type
    if (type === 'step/end') return false
    if (type === 'step/start') return true
    if (type === 'turn/end' || type === 'turn/start') return false
  }
  return false
}

/**
 * Tool calls that were emitted but never answered.
 *
 * A user message appended while this list is non-empty lands between the
 * assistant tool call and its result, which the Messages protocol rejects.
 * Call/result ids, not step markers, are the durable invariant.
 *
 * @param session live session.
 * @returns ids of unanswered tool calls, oldest first.
 */
export function openToolCalls(session) {
  const pending = new Map()
  for (const event of eventsOf(session)) {
    if (event?.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type !== 'tool-call') continue
        const id = block.id ?? block.callId ?? block.toolCallId
        if (id !== undefined && !pending.has(id)) pending.set(id, event.seq)
      }
    } else if (event?.type === 'tool/result') {
      const id = event.data?.message?.toolCallId ?? event.data?.toolCallId
      if (id !== undefined) pending.delete(id)
    }
  }
  return [...pending.keys()]
}

/**
 * Whether an out-of-band writer may append a user message now.
 *
 * The step marker alone is not the invariant: `agent/pre-step` already runs
 * after the current step's `step/start`, which is itself a safe place to append.
 * What must never happen is an append between an assistant tool call and that
 * call's result, so the unanswered-call set is the whole test.
 *
 * @param session live session.
 * @returns true at a protocol-safe boundary.
 */
export function atSafeBoundary(session) {
  return openToolCalls(session).length === 0
}
