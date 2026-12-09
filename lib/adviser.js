/**
 * One adviser pass: record the agent's current claim and, when warranted, one
 * piece of actionable advice. The adviser reads a tail of the model-visible
 * surface and writes nothing itself; the manager persists its output.
 */

import { completeText, parseJsonOutput } from './llm.js'
import { eventAt, surfaceItem, surfaceSeqs } from './transcript.js'

const MAX_CLAIM = 500
const MAX_ADVICE = 400
const MAX_EVIDENCE = 400
const MAX_ITEM_CHARS = 6_000

function clip(text, limit) {
  const value = String(text ?? '').replaceAll('\u0000', '').trim()
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

/** Render the most recent model-visible items, newest last. */
export function recentTranscript(session, options = {}) {
  const maxBytes = options.maxBytes ?? 24_000
  const maxItems = options.maxItems ?? 30
  const seqs = surfaceSeqs(session)
  const blocks = []
  let used = 0
  for (let index = seqs.length - 1; index >= 0 && blocks.length < maxItems; index -= 1) {
    const event = eventAt(session, seqs[index])
    if (event === undefined) continue
    const item = surfaceItem(event)
    const text = clip(item.text === '' ? '(no text content)' : item.text, MAX_ITEM_CHARS)
    const block = `[surface item ${index}] ${item.role}${item.human ? ' (human instruction)' : ''}\n${text}\n`
    const cost = Buffer.byteLength(block, 'utf8')
    if (used + cost > maxBytes) break
    used += cost
    blocks.push(block)
  }
  return blocks.reverse().join('\n')
}

function buildPrompt({ transcript, notesDir, currentAdvice }) {
  const lines = ['Recent transcript (oldest first; the [surface item N] labels are positions in the model-visible context, not task steps):', transcript, '', `Notes directory: ${notesDir}`]
  lines.push(currentAdvice === undefined ? 'No active advice.' : `Active advice: ${currentAdvice}`)
  lines.push('', 'Return the JSON object described in the system prompt.')
  return lines.join('\n')
}

/**
 * Run one adviser call.
 * @param ctx host context with the optional `llm` service.
 * @param config resolved plugin config.
 * @param session live session.
 * @param notesDir session note directory.
 * @param route auxiliary model route.
 * @param prompts system prompt.
 * @param signal cancellation.
 * @param currentAdvice advice text currently active, if any.
 * @returns validated claim, advice, and evidence.
 */
export async function runAdviser({ ctx, config, session, notesDir, route, prompts, signal, currentAdvice }) {
  const transcript = recentTranscript(session, {
    maxBytes: config.adviserTranscriptBytes,
    maxItems: config.adviserMaxItems,
  })
  if (transcript.trim() === '') throw new Error('dsh-context-manager: adviser has no transcript')
  const output = await completeText(ctx, {
    route,
    system: prompts.adviser,
    prompt: buildPrompt({ transcript, notesDir, currentAdvice }),
    maxTokens: config.adviserMaxOutputTokens,
    timeoutMs: config.requestTimeoutMs,
    signal,
  })
  const parsed = parseJsonOutput(output)
  const claim = clip(parsed.claim, MAX_CLAIM)
  if (claim === '') throw new Error('dsh-context-manager: adviser returned no claim')
  const advice = parsed.advice === null || parsed.advice === undefined ? null : clip(parsed.advice, MAX_ADVICE)
  const evidence = clip(parsed.evidence, MAX_EVIDENCE)
  return {
    claim,
    advice: advice === null || advice === '' ? null : advice,
    evidence,
  }
}
