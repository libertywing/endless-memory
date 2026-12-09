/**
 * History repair for a publish that landed mid-step.
 *
 * v0.1 could append a checkpoint between an assistant tool call and that call's
 * result when an HTTP route published on behalf of the session's own tool call.
 * The surface then holds `assistant(tool-call) -> user message -> tool-result`,
 * which the Messages protocol rejects as "tool calls need immediate results" and
 * which makes every later request fail.
 *
 * A repair replaces the whole fragment (call message, intruding messages, the
 * matching results) with one user message that preserves the intruding text —
 * usually a checkpoint and its catalog. The raw events stay in the log.
 */

import { eventAt, surfaceSeqs } from './transcript.js'
import { NAME } from './config.js'

const OPEN = '<system-reminder>'
const CLOSE = '</system-reminder>'
const MAX_PRESERVED_CHARS = 24_000

function toolCallIds(event) {
  if (event?.type !== 'assistant/message') return []
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return []
  return content
    .filter(block => block?.type === 'tool-call')
    .map(block => block.id ?? block.callId ?? block.toolCallId)
    .filter(id => id !== undefined)
}

function resultId(event) {
  if (event?.type !== 'tool/result') return undefined
  return event.data?.message?.toolCallId ?? event.data?.toolCallId
}

function textOf(event) {
  if (event?.type === 'user/message') {
    return (event.data?.content ?? [])
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('\n')
  }
  if (event?.type === 'tool/result') {
    const content = event.data?.message?.content ?? []
    return content
      .flatMap((block) => {
        if (block?.type === 'text') return [block.text]
        if (block?.type === 'tool-result') {
          return (block.content ?? []).filter(inner => inner?.type === 'text').map(inner => inner.text)
        }
        return []
      })
      .join('\n')
  }
  return ''
}

/**
 * Find the first surface fragment that violates the tool-call/result adjacency.
 *
 * Two shapes are repaired: an intruding message between a call and its result,
 * and a call whose results are gone from the surface (pruned away). Both make
 * every later request fail with "tool calls need immediate results".
 *
 * @param session live session.
 * @returns the repair plan, or undefined when the surface is consistent.
 */
export function findBrokenToolCallSpan(session) {
  const seqs = surfaceSeqs(session)
  const events = seqs.map(seq => eventAt(session, seq))
  for (let index = 0; index < seqs.length; index += 1) {
    const ids = toolCallIds(events[index])
    if (ids.length === 0) continue
    const wanted = new Set(ids)
    let end = index
    // Results that sit immediately after the call message.
    let cursor = index + 1
    while (cursor < seqs.length) {
      const rid = resultId(events[cursor])
      if (rid === undefined || !wanted.has(rid)) break
      wanted.delete(rid)
      end = cursor
      cursor += 1
    }
    if (wanted.size === 0) continue
    // Missing results sometimes sit behind an intruding checkpoint. Only claim
    // that stretch when the missing results actually appear inside it.
    let lastMissing = -1
    const limit = Math.min(seqs.length, cursor + 64)
    for (let probe = cursor; probe < limit; probe += 1) {
      const rid = resultId(events[probe])
      if (rid !== undefined && wanted.has(rid)) {
        wanted.delete(rid)
        lastMissing = probe
      }
      if (wanted.size === 0) break
    }
    if (wanted.size === 0) end = lastMissing
    return {
      assistantSeq: seqs[index],
      startSeq: seqs[index],
      endSeq: seqs[end],
      shadowed: seqs.slice(index, end + 1),
      dangling: wanted.size > 0,
      missing: [...wanted],
    }
  }
  return undefined
}

/**
 * Render the replacement that folds a broken fragment into one user message.
 * @param session live session.
 * @param plan output of {@link findBrokenToolCallSpan}.
 * @returns the message body.
 */
export function renderRepair(session, plan) {
  const assistant = eventAt(session, plan.assistantSeq)
  const calls = (assistant?.data?.message?.content ?? [])
    .filter(block => block?.type === 'tool-call')
    .map(block => `${block.name ?? 'tool'} ${String(block.arguments ?? '').slice(0, 600)}`)
  const lines = [
    OPEN,
    '<context_manager_repair>',
    'A tool call and its result were separated or one side was pruned away, which the model protocol rejects. The fragment below is folded so this session can continue. The original events remain in the session log; no information was deleted.',
    '',
    `tool call: ${calls.join('; ') || '(unknown)'}`,
  ]
  const assistantText = (assistant?.data?.message?.content ?? [])
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('\n')
  if (assistantText !== '') lines.push('', 'assistant text:', assistantText.slice(0, MAX_PRESERVED_CHARS))
  if (plan.dangling === true) {
    lines.push('', `unanswered calls: ${plan.missing.join(', ')} (their results are not on the surface; check the pruning archive)`)
  }
  for (const seq of plan.shadowed) {
    const event = eventAt(session, seq)
    const body = textOf(event)
    if (event?.type === 'tool/result') {
      lines.push('', 'tool result:', body.slice(0, MAX_PRESERVED_CHARS))
      continue
    }
    if (event?.type === 'user/message' && body !== '') {
      lines.push('', `preserved message (seq ${seq}):`, body.slice(0, MAX_PRESERVED_CHARS))
    }
  }
  lines.push('</context_manager_repair>', CLOSE)
  return lines.join('\n')
}

/**
 * Append the repair replacement. Callers must pass `apply` consciously.
 * @returns the appended event.
 */
export function applyRepair(session, plan) {
  const text = renderRepair(session, plan)
  const message = {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: NAME, form: 'repair', summary: `repaired seq ${plan.startSeq}..${plan.endSeq}` },
  }
  return session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
    sourceEventSeqs: plan.shadowed,
  })
}
