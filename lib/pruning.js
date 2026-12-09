/**
 * Reversible pruning.
 *
 * The pruner selects contiguous surface spans; the host archives every replaced
 * original, appends one replacement message per span with a replace surfaceOp,
 * and then publishes a checkpoint plus the refreshed catalog.
 *
 * Publishing is split into "prepare" (I/O and model work) and "commit" (the
 * synchronous appends), so a plan can never be half published.
 */

import { writeArchive } from './archive.js'
import { formatCheckpoint, formatReplacement } from './format.js'
import { completeText, parseJsonOutput } from './llm.js'
import { readNotes, renderCatalog } from './notes.js'
import { atSafeBoundary, eventAt, measureSurface, rawTextOf, renderSurfaceItems, surfaceItem, surfaceSeqs } from './transcript.js'
import { NAME } from './config.js'

const MAX_CUTS = 40
const MAX_SUMMARY_CHARS = 4_000

function fill(template, values) {
  return template.replace(/\{\{([a-z_]+)\}\}/g, (match, key) => values[key] ?? match)
}

function boundSummary(text) {
  const value = String(text ?? '').trim()
  return value.length > MAX_SUMMARY_CHARS ? `${value.slice(0, MAX_SUMMARY_CHARS)}…` : value
}

/**
 * Validate the pruner JSON against the rendered item list.
 * @param raw parsed model output.
 * @param items rendered surface items.
 * @param tailStart first index of the protected working tail.
 * @returns normalized plan, or undefined when nothing is safe to cut.
 */
export function validatePlan(raw, items, tailStart) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('pruning output must be an object')
  const protect = new Set()
  if (raw.protect !== undefined) {
    if (!Array.isArray(raw.protect)) throw new Error('protect must be an array')
    for (const value of raw.protect) {
      if (!Number.isInteger(value)) continue
      protect.add(value)
    }
  }
  const cuts = []
  const rawCuts = raw.cuts === undefined ? [] : raw.cuts
  if (!Array.isArray(rawCuts)) throw new Error('cuts must be an array')
  if (rawCuts.length > MAX_CUTS) throw new Error(`at most ${MAX_CUTS} cuts per pass`)
  for (const candidate of rawCuts) {
    if (candidate === null || typeof candidate !== 'object') continue
    const from = candidate.from
    const through = candidate.through
    if (!Number.isInteger(from) || !Number.isInteger(through)) continue
    if (from < 0 || through < from || through >= items.length) continue
    if (through >= tailStart) continue
    const nodes = items.slice(from, through + 1)
    if (nodes.length !== through - from + 1) continue
    if (nodes.some(node => node.human)) continue
    const summary = boundSummary(candidate.summary)
    if (summary === '') continue
    const originalChars = nodes.reduce((total, node) => total + node.chars, 0)
    if (summary.length >= originalChars) continue
    const protectedSeqs = nodes
      .map(node => node.index)
      .filter(index => protect.has(index))
      .map(index => items[index].seq)
    cuts.push({
      from,
      through,
      summary,
      protectedSeqs,
      seqs: nodes.map(node => node.seq),
      originalChars,
      summaryChars: summary.length,
    })
  }
  cuts.sort((left, right) => left.from - right.from)
  for (let index = 1; index < cuts.length; index += 1) {
    if (cuts[index].from <= cuts[index - 1].through) throw new Error('pruning cuts overlap')
  }
  return { cuts }
}

/** Ask the pruner model for a plan; no archive or history change happens here. */
export async function planPrune({ ctx, config, session, notesDir, route, prompts, signal, onDiagnostics }) {
  const { items, text } = renderSurfaceItems(session, { maxBytes: config.maxPruneInputBytes })
  if (items.length === 0) return undefined
  const tailCount = Math.max(1, Math.floor(items.length * config.tailRatio))
  const tailStart = Math.max(1, items.length - tailCount)
  const humanIndices = items.filter(item => item.human).map(item => item.index).join(', ')
  const prompt = fill(prompts.pruner, {
    tail_start: `${tailStart} (items ${tailStart}..${items.length - 1} are the protected working tail)`,
    human_indices: humanIndices === '' ? '(none)' : humanIndices,
    items: text,
  })
  const output = await completeText(ctx, {
    route,
    system: undefined,
    prompt,
    maxTokens: config.prunerMaxOutputTokens,
    timeoutMs: config.requestTimeoutMs,
    signal,
  })
  const raw = validatePlan(parseJsonOutput(output), items, tailStart)
  const cuts = normalizeCuts(raw.cuts, items, session, tailStart)
  onDiagnostics?.({
    itemCount: items.length,
    tailStart,
    inputBytes: Buffer.byteLength(text, 'utf8'),
    rawCuts: raw.cuts.length,
    cuts: cuts.length,
    outputChars: output.length,
  })
  if (cuts.length === 0) return undefined
  return {
    cuts,
    tailStart,
    itemCount: items.length,
    createdAt: Date.now(),
    sessionId: session.header.id,
  }
}

/**
 * Index the tool-call/result pairing of one rendered surface.
 * @returns maps from seq to call ids, seq to result id, and both owners by id.
 */
function toolIndex(items, session) {
  const callsAt = new Map()
  const resultAt = new Map()
  const callOwner = new Map()
  const resultOwner = new Map()
  for (const item of items) {
    const event = eventAt(session, item.seq)
    if (event?.type === 'assistant/message') {
      const ids = (event.data?.message?.content ?? [])
        .filter(block => block?.type === 'tool-call')
        .map(block => block.id ?? block.callId ?? block.toolCallId)
        .filter(id => id !== undefined)
      if (ids.length > 0) {
        callsAt.set(item.seq, ids)
        for (const id of ids) callOwner.set(id, item.seq)
      }
    } else if (event?.type === 'tool/result') {
      const id = event.data?.message?.toolCallId ?? event.data?.toolCallId
      if (id !== undefined) {
        resultAt.set(item.seq, id)
        resultOwner.set(id, item.seq)
      }
    }
  }
  return { callsAt, resultAt, callOwner, resultOwner }
}

/**
 * Widen every cut so a tool call and its results move together, then drop the
 * cuts that cannot be widened safely.
 *
 * A surface that keeps a call but loses its result (or keeps a result without
 * its call) is rejected by the Messages protocol exactly like a mid-step
 * publish, so this is a hard invariant rather than a heuristic.
 *
 * @returns cuts whose spans are pair-complete, non-overlapping, tail-safe, and
 *   still smaller than their summaries.
 */
export function normalizeCuts(cuts, items, session, tailStart) {
  if (cuts.length === 0) return []
  const seqs = items.map(item => item.seq)
  const indexOf = new Map(seqs.map((seq, index) => [seq, index]))
  const { callsAt, resultAt, callOwner, resultOwner } = toolIndex(items, session)
  const kept = []
  for (const cut of cuts) {
    let from = cut.from
    let through = cut.through
    let usable = true
    // Widening can cascade (a newly included result belongs to an earlier call),
    // so repeat until the span stops growing.
    for (let guard = 0; guard < seqs.length && usable; guard += 1) {
      let changed = false
      for (let index = from; index <= through; index += 1) {
        const seq = seqs[index]
        const ids = callsAt.get(seq)
        if (ids !== undefined) {
          for (const id of ids) {
            const owner = resultOwner.get(id)
            const resultIndex = owner === undefined ? undefined : indexOf.get(owner)
            if (resultIndex === undefined) {
              // The call has no result left on the surface: no safe span exists.
              usable = false
              break
            }
            if (resultIndex > through) {
              through = resultIndex
              changed = true
            } else if (resultIndex < from) {
              from = resultIndex
              changed = true
            }
          }
          if (!usable) break
        }
        const id = resultAt.get(seq)
        if (id !== undefined) {
          const owner = callOwner.get(id)
          const callIndex = owner === undefined ? undefined : indexOf.get(owner)
          if (callIndex === undefined) {
            usable = false
            break
          }
          if (callIndex < from) {
            from = callIndex
            changed = true
          } else if (callIndex > through) {
            through = callIndex
            changed = true
          }
        }
      }
      if (!changed) break
    }
    if (!usable) continue
    if (from > through || through >= tailStart) continue
    const nodes = items.slice(from, through + 1)
    if (nodes.some(node => node.human)) continue
    const originalChars = nodes.reduce((total, node) => total + node.chars, 0)
    if (cut.summary.length >= originalChars) continue
    const protectedSeqs = cut.protectedSeqs.filter(seq => {
      const index = indexOf.get(seq)
      return index !== undefined && index >= from && index <= through
    })
    kept.push({
      ...cut,
      from,
      through,
      protectedSeqs,
      seqs: nodes.map(node => node.seq),
      originalChars,
    })
  }
  kept.sort((left, right) => left.from - right.from)
  const nonOverlapping = []
  for (const cut of kept) {
    if (nonOverlapping.length > 0 && cut.from <= nonOverlapping[nonOverlapping.length - 1].through) continue
    nonOverlapping.push(cut)
  }
  return nonOverlapping
}

/** Throw when one cut would split a tool call from its result. */
export function assertCutPairs(session, cut, surfaceSeqList) {
  const inside = new Set(cut.seqs)
  const index = toolIndex(surfaceSeqList.map(seq => ({ seq })), session)
  for (const seq of cut.seqs) {
    const ids = index.callsAt.get(seq)
    if (ids !== undefined) {
      for (const id of ids) {
        const owner = index.resultOwner.get(id)
        if (owner === undefined || !inside.has(owner)) {
          throw new Error(`pruning cut splits tool call ${id} from its result`)
        }
      }
    }
    const id = index.resultAt.get(seq)
    if (id !== undefined) {
      const owner = index.callOwner.get(id)
      if (owner === undefined || !inside.has(owner)) {
        throw new Error(`pruning cut keeps tool result ${id} without its call`)
      }
    }
  }
}

/**
 * Publish one prepared plan at a safe boundary.
 *
 * All I/O and model work happens first; the appends themselves run with no
 * `await` in between, so the history can never contain half a pass. The plan is
 * abandoned as deferred when a tool call is still unanswered, because a user
 * message appended there would land between that call and its result.
 *
 * @returns the pass summary, or `{ deferred: true }` when the caller must retry.
 */
export async function publishPlan({ session, plan, config, cwd, state, meter, notesDir }) {
  if (!atSafeBoundary(session)) return { deferred: true }

  const currentSeqs = surfaceSeqs(session)
  const positionOf = new Map(currentSeqs.map((seq, index) => [seq, index]))
  // Validate every span before mutating anything.
  for (const cut of plan.cuts) {
    const positions = cut.seqs.map(seq => positionOf.get(seq))
    if (positions.some(position => position === undefined)) throw new Error('pruning span is no longer visible')
    for (let index = 1; index < positions.length; index += 1) {
      if (positions[index] !== positions[index - 1] + 1) throw new Error('pruning span is no longer contiguous')
    }
    assertCutPairs(session, cut, currentSeqs)
  }

  const passId = `p-${Date.now().toString(36)}-${(state.passCounter ?? 0) + 1}`

  // Drop cuts whose formatted replacement would not actually shrink the surface.
  const keptCuts = plan.cuts.filter((cut) => {
    const protectedChars = cut.protectedSeqs.reduce((total, seq) => total + surfaceItem(eventAt(session, seq)).text.length, 0)
    const estimate = cut.summary.length + protectedChars + cut.seqs.length * 150 + 400
    return estimate < cut.originalChars
  })
  if (keptCuts.length === 0) {
    return { replacements: 0, skipped: true, passId: `p-${Date.now().toString(36)}-${(state.passCounter ?? 0) + 1}` }
  }

  // Archive every shadowed original in one pass manifest, then load the catalog.
  const nodes = []
  for (const cut of keptCuts) {
    for (const seq of cut.seqs) {
      const event = eventAt(session, seq)
      const item = surfaceItem(event)
      nodes.push({ seq, role: item.role, text: rawTextOf(event) || item.text })
    }
  }
  const archive = await writeArchive({ cwd, sessionId: session.header.id, passId, nodes })
  const bySeq = new Map(archive.entries.map(entry => [entry.seq, entry]))

  const notes = await readNotes(notesDir, {
    maxNotes: config.maxNotesForCurator,
    maxAbstractBytes: config.maxNoteAbstractBytes,
  })
  const catalog = renderCatalog(notes.entries, {
    maxBytes: config.maxCatalogBytes,
    root: notesDir,
    complete: notes.complete,
  })

  // Re-check after the I/O: if a tool call opened meanwhile, keep the plan for
  // the next boundary instead of corrupting this one.
  if (!atSafeBoundary(session)) return { deferred: true, passId, archiveDir: archive.dir }

  // Commit synchronously: no await from here to the checkpoint append.
  state.passCounter = (state.passCounter ?? 0) + 1
  for (const cut of keptCuts) {
    const protectedNodes = cut.protectedSeqs.map((seq) => {
      const item = surfaceItem(eventAt(session, seq))
      return { seq, role: item.role, text: item.text }
    })
    const current = surfaceSeqs(session)
    const fromIndex = current.indexOf(cut.seqs[0])
    const throughIndex = current.indexOf(cut.seqs[cut.seqs.length - 1])
    const text = formatReplacement({
      summary: cut.summary,
      fromIndex: fromIndex >= 0 ? fromIndex : cut.from,
      throughIndex: throughIndex >= 0 ? throughIndex : cut.through,
      passId,
      protectedNodes,
      entries: cut.seqs.map(seq => bySeq.get(seq)).filter(Boolean),
    })
    const message = {
      id: crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: NAME, form: 'notice', summary: `pruned ${cut.seqs.length} items` },
    }
    session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: cut.seqs[0], endSeq: cut.seqs[cut.seqs.length - 1] },
      sourceEventSeqs: cut.seqs,
    })
  }

  const checkpointText = formatCheckpoint({ catalog, notesDir, passId })
  const checkpoint = {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: checkpointText }],
    source: {
      kind: NAME,
      form: 'snapshot',
      sections: [{ name: 'checkpoint', text: checkpointText }],
    },
  }
  const event = session.append('user/message', checkpoint, { surfaceOp: 'append' })
  state.checkpointSeq = event.seq
  state.baselineTokens = measureSurface(session, meter, event.seq).total
  state.lastPruneAt = Date.now()
  return { passId, replacements: plan.cuts.length, checkpointSeq: event.seq, archiveDir: archive.dir }
}
