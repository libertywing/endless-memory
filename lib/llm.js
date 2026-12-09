/**
 * One-shot auxiliary model calls.
 *
 * Maintenance and pruning are mechanical rewriting, so the call prefers the
 * provider's `off` reasoning effort instead of inheriting the session default.
 */

import { randomUUID } from 'node:crypto'
import { NAME } from './config.js'

function requestMessage(prompt) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: prompt }],
    source: { kind: NAME },
  }
}

function finishFailure(finish, assembledChars) {
  if (finish === undefined) return new Error('dsh-context-manager: model stream ended without a finish reason')
  switch (finish.kind) {
    case 'stop':
      return undefined
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure?.message ?? 'model request failed')
      error.code = finish.failure?.code
      return error
    }
    case 'max-tokens':
      return new Error(`dsh-context-manager: model output reached maxOutputTokens (${assembledChars} chars assembled)`)
    case 'tool-calls':
      return new Error('dsh-context-manager: auxiliary model requested a tool')
    default:
      return new Error(`dsh-context-manager: unsupported finish reason "${String(finish.kind)}"`)
  }
}

/**
 * Run one auxiliary text completion.
 * @param ctx host context with the optional `llm` service.
 * @param request route, system prompt, user prompt, caps, and signal.
 * @returns assembled text.
 */
export async function completeText(ctx, request) {
  const llm = ctx.get?.('llm')
  if (llm === undefined || llm === null) throw new Error('dsh-context-manager: the llm service is not mounted')
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)])
  const controls = {
    provider: request.route.provider,
    model: request.route.model,
    maxTokens: request.maxTokens,
  }
  if (request.route.reasoningEffort !== undefined) controls.reasoningEffort = request.route.reasoningEffort
  const call = await llm.prepareCall(controls, signal, (current, model) => {
    if (current.reasoningEffort !== undefined) return current
    const efforts = model?.reasoning?.efforts ?? []
    if (efforts.some(effort => effort?.id === 'off')) return { ...current, reasoningEffort: 'off' }
    return current
  })
  const options = {
    ...call.config,
    messages: [requestMessage(request.prompt)],
    system: request.system,
    signal,
  }
  let text = ''
  let finish
  for await (const chunk of call.stream(options)) {
    signal.throwIfAborted()
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk?.type === 'finish') finish = chunk.reason
  }
  const failure = finishFailure(finish, text.length)
  if (failure !== undefined) throw failure
  return text
}

/** Strip one optional markdown fence and parse the first JSON object. */
export function parseJsonOutput(text) {
  const trimmed = String(text ?? '').trim()
  const fenced = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/.exec(trimmed)
  const body = fenced === null ? trimmed : fenced[1].trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('model output contains no JSON object')
  return JSON.parse(body.slice(start, end + 1))
}
