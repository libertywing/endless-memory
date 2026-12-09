/**
 * Offline smoke test for the context-manager mechanism.
 *
 * Uses a fake session with the real surface-replacement contract and a stub
 * model to exercise notes, curation, pruning, archiving, and checkpointing.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { ContextManagerRuntime } from '../lib/manager.js'
import { applyNoteOperations, parseNote, readNotes, renderCatalog, renderNote, slugify } from '../lib/notes.js'
import { assertCutPairs, normalizeCuts, validatePlan, publishPlan } from '../lib/pruning.js'
import { measureSurface, renderSurfaceItems } from '../lib/transcript.js'
import { readArchive, writeArchive } from '../lib/archive.js'
import { formatBootstrap } from '../lib/format.js'
import { readState } from '../lib/state.js'

const prompts = {
  curator: 'curator {{notes_dir}} {{catalog}} {{notes}} {{transcript}}',
  pruner: 'pruner tail={{tail_start}} humans={{human_indices}} items={{items}}',
}

function fakeSession(id, cwd) {
  const events = []
  const nodes = []
  const session = {
    header: { id, version: 4, createdAt: Date.now(), isSeeded: false, cwd },
    events,
    surface: { nodes },
    append(type, data, opts) {
      if ((type === 'user/message' || type === 'assistant/message' || type === 'tool/result')) {
        if (opts === undefined) throw new Error('surface events require surface metadata')
        const seq = events.length
        const event = { type, seq, time: Date.now(), data }
        if (opts.surfaceOp === 'append') nodes.push(seq)
        else {
          const startIdx = nodes.indexOf(opts.surfaceOp.startSeq)
          const endIdx = nodes.indexOf(opts.surfaceOp.endSeq)
          if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) throw new Error('invalid replacement span')
          const shadowed = nodes.slice(startIdx, endIdx + 1)
          for (const source of opts.sourceEventSeqs ?? []) {
            if (!shadowed.includes(source)) throw new Error(`missing shadowed source ${source}`)
          }
          nodes.splice(startIdx, endIdx - startIdx + 1, seq)
        }
        events.push(event)
        return event
      }
      const seq = events.length
      const event = { type, seq, time: Date.now(), data }
      events.push(event)
      return event
    },
  }
  return session
}

function addUser(session, text, human = true) {
  return session.append('user/message', {
    id: `u${session.events.length}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: human ? { kind: 'user' } : { kind: 'test' },
  }, { surfaceOp: 'append' })
}

function addAssistant(session, text) {
  return session.append('assistant/message', {
    message: {
      id: `a${session.events.length}`,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    },
  }, { surfaceOp: 'append' })
}

/** An assistant message that emitted a tool call and is awaiting its result. */
function addAssistantToolCall(session, callId) {
  return session.append('assistant/message', {
    message: {
      id: `a${session.events.length}`,
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'test', arguments: '{}' }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    },
  }, { surfaceOp: 'append' })
}

/** The result for one outstanding tool call. */
function addToolResult(session, callId, text) {
  return session.append('tool/result', {
    message: {
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text }] }],
      source: { kind: 'tool', callId },
    },
  }, { surfaceOp: 'append' })
}

function addTool(session, text) {
  return session.append('tool/result', {
    message: {
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text }] }],
      source: { kind: 'tool', callId: 'c1' },
    },
  }, { surfaceOp: 'append' })
}

function fakeMeter(window = 1_000) {
  return {
    estimateMessage(message) {
      const text = JSON.stringify(message?.content ?? '')
      return Math.max(1, Math.ceil(text.length / 4))
    },
    contextPressure() {
      return { pressureTokens: 0, contextWindow: window }
    },
  }
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-context-manager-'))
  const cwd = path.join(root, 'workspace')
  const stateRoot = path.join(root, 'state')
  const notesDir = path.join(cwd, '.sciagent', 'memory', 'session-a')

  // Notes: render/parse/catalog/operations.
  const noteText = renderNote({ title: 'Finding', kind: 'claim', status: 'verified', abstract: 'A is 3.', body: 'Measured A=3.' })
  const parsed = parseNote(noteText)
  assert.equal(parsed.title, 'Finding')
  assert.equal(parsed.kind, 'claim')
  assert.equal(parsed.status, 'verified')
  assert.equal(parsed.abstract, 'A is 3.')
  assert.equal(parsed.body, 'Measured A=3.')
  assert.equal(slugify('A Finding!'), 'a-finding')

  const config = resolveConfig({
    maintenanceRatio: 0.01,
    pruneNewRatio: 0.05,
    pruneLivingRatio: 0.5,
    tailRatio: 0.2,
    contextWindowFallback: 8_192,
    maxPruneInputBytes: 200_000,
    maxTranscriptBytes: 200_000,
    maxNoteAbstractBytes: 350,
    idleDelayMs: 0,
  }, { DSH_HOME: root })

  const ops = await applyNoteOperations(notesDir, [
    { op: 'upsert', title: 'Finding', kind: 'claim', status: 'verified', abstract: 'A is 3.', body: 'Measured A=3.' },
    { op: 'upsert', title: 'Plan', kind: 'memory', status: 'proposed', abstract: 'Try B.', body: 'Try B next.' },
    { op: 'delete', id: 'missing' },
    { op: 'upsert', title: 'Bad', kind: 'other', status: 'proposed', abstract: 'x', body: 'y' },
  ], config)
  assert.equal(ops.applied.length, 3)
  assert.equal(ops.rejected.length, 1)
  const listed = await readNotes(notesDir, { maxNotes: 10, maxAbstractBytes: 350 })
  assert.equal(listed.entries.length, 2)
  const catalog = renderCatalog(listed.entries, { maxBytes: 2_000, root: notesDir, complete: true })
  assert.ok(catalog.includes('Finding'))

  // Archive round-trip.
  const archive = await writeArchive({
    cwd,
    sessionId: 'session-a',
    passId: 'p-1',
    nodes: [{ seq: 3, role: 'assistant', text: 'original answer' }],
  })
  assert.equal(archive.entries.length, 1)
  const recovered = await readArchive(cwd, 'session-a', archive.entries[0].pointer)
  assert.ok(recovered.includes('original answer'))
  assert.match(archive.entries[0].sha, /^[0-9a-f]{64}$/)

  // Plan validation: humans, tail, overlap, and byte reduction.
  const items = [
    { index: 0, seq: 0, role: 'user', human: true, chars: 100 },
    { index: 1, seq: 1, role: 'assistant', human: false, chars: 100 },
    { index: 2, seq: 2, role: 'tool', human: false, chars: 100 },
    { index: 3, seq: 3, role: 'assistant', human: false, chars: 100 },
    { index: 4, seq: 4, role: 'assistant', human: false, chars: 100 },
  ]
  const valid = validatePlan({ protect: [2], cuts: [{ from: 1, through: 3, summary: 'short' }] }, items, 4)
  assert.equal(valid.cuts.length, 1)
  assert.deepEqual(valid.cuts[0].protectedSeqs, [2])
  assert.equal(validatePlan({ cuts: [{ from: 0, through: 2, summary: 'x' }] }, items, 4).cuts.length, 0)
  assert.equal(validatePlan({ cuts: [{ from: 3, through: 4, summary: 'x' }] }, items, 4).cuts.length, 0)
  assert.throws(() => validatePlan({ cuts: [
    { from: 1, through: 2, summary: 'a' },
    { from: 2, through: 3, summary: 'b' },
  ] }, items, 4), /overlap/)

  // Pair-aware cuts: a tool call and its result must stay in the same span.
  const pairSession = fakeSession('session-pairs', cwd)
  const pairEvents = [
    addUser(pairSession, 'go', true),
    addAssistant(pairSession, 'thinking aloud'),
    addAssistantToolCall(pairSession, 'c1'),
    addToolResult(pairSession, 'c1', 'tool out'),
    addAssistant(pairSession, 'more'),
    addUser(pairSession, 'next', true),
  ]
  const pairItems = pairEvents.map((event, index) => ({
    index,
    seq: event.seq,
    role: event.type === 'tool/result' ? 'tool' : event.type === 'user/message' ? 'user' : 'assistant',
    human: event.type === 'user/message',
    chars: 100,
  }))
  const widened = normalizeCuts([{ from: 1, through: 2, summary: 's', protectedSeqs: [] }], pairItems, pairSession, 5)
  assert.equal(widened.length, 1)
  assert.deepEqual(widened[0].seqs, [pairEvents[1].seq, pairEvents[2].seq, pairEvents[3].seq])
  assert.throws(() => assertCutPairs(pairSession, { seqs: [pairEvents[1].seq, pairEvents[2].seq] }, pairItems.map(item => item.seq)), /splits tool call/)
  const overlapping = normalizeCuts([
    { from: 1, through: 2, summary: 's', protectedSeqs: [] },
    { from: 3, through: 3, summary: 't', protectedSeqs: [] },
  ], pairItems, pairSession, 5)
  assert.equal(overlapping.length, 1)

  // Fake model: curator writes one note; pruner cuts indices 1..2.
  let calls = 0
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'llm') {
        return {
          async prepareCall(controls) {
            return {
              config: { ...controls },
              stream(options) {
                const prompt = options.messages?.[0]?.content?.[0]?.text ?? ''
                calls += 1
                let text
                if (prompt.startsWith('curator')) {
                  text = JSON.stringify({ operations: [
                    { op: 'upsert', title: 'Live note', kind: 'memory', status: 'proposed', abstract: 'live evidence', body: 'Observed in the smoke fixture.' },
                  ] })
                } else {
                  text = JSON.stringify({ protect: [2], cuts: [{ from: 1, through: 2, summary: 'Condensed early work; A=3 remains.' }] })
                }
                return (async function* stream() {
                  yield { type: 'text-delta', text }
                  yield { type: 'finish', reason: { kind: 'stop' } }
                })()
              },
            }
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'test' }) }
      if (name === 'tokenMeter') return fakeMeter(1_000)
      if (name === 'agents') return { list: () => [], get: () => undefined }
      return undefined
    },
    on() {},
    effect() {},
    inject() {},
    webServer: { register: () => () => {} },
  }

  const runtime = new ContextManagerRuntime({ ctx, config, prompts })
  const session = fakeSession('session-a', cwd)
  addUser(session, 'Please implement the task.', true)
  for (let index = 0; index < 6; index += 1) {
    const filler = 'with enough text to measure and to make a prune worthwhile '.repeat(24)
    addAssistant(session, `assistant step ${index} ${filler}`)
    addTool(session, `tool output ${index} ${filler}`)
  }

  const metricsBefore = measureSurface(session, fakeMeter(1_000), undefined)
  assert.ok(metricsBefore.total > 0)

  const bootstrap = await runtime.bootstrapMessage(session)
  assert.ok(bootstrap.content[0].text.includes('<context_manager_catalog>'))
  assert.ok(bootstrap.content[0].text.includes('Note directory'))
  assert.ok(formatBootstrap({ catalog: catalog, notesDir }).includes('background ContextManager'))

  // Curator pass through the real runtime path.
  await runtime.runNow('session-a', { curate: true, prune: false }).catch((error) => {
    // runNow resolves the agent from ctx.agents; supply one below instead.
    assert.match(String(error.message), /no live session/)
  })
  const agent = { session, status: 'idle' }
  ctx.get = (name) => {
    if (name === 'agents') return { list: () => [agent], get: () => agent }
    if (name === 'llm') {
      return {
        async prepareCall(controls) {
          return {
            config: { ...controls },
            stream(options) {
              const prompt = options.messages?.[0]?.content?.[0]?.text ?? ''
              calls += 1
              const text = prompt.startsWith('curator')
                ? JSON.stringify({ operations: [
                  { op: 'upsert', title: 'Live note', kind: 'memory', status: 'proposed', abstract: 'live evidence', body: 'Observed in the smoke fixture.' },
                ] })
                : JSON.stringify({ protect: [2], cuts: [{ from: 1, through: 2, summary: 'Condensed early work; A=3 remains.' }] })
              return (async function* stream() {
                yield { type: 'text-delta', text }
                yield { type: 'finish', reason: { kind: 'stop' } }
              })()
            },
          }
        },
      }
    }
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'test' }) }
    if (name === 'tokenMeter') return fakeMeter(1_000)
    return undefined
  }

  await runtime.runNow('session-a', { curate: true, prune: true })
  assert.ok(runtime.pendingPlans.has('session-a'), 'a pruning plan should be pending')
  assert.ok(calls >= 2)

  const nodesBefore = [...session.surface.nodes]

  // Regression: never publish between an assistant tool call and its result.
  // The Messages protocol rejects that history, so the plan must stay pending.
  addAssistantToolCall(session, 'call-smoke-1')
  const boundaryEvents = session.events.length
  const deferred = await runtime.publishPending(agent)
  assert.equal(deferred.published, false, 'a publish must be refused while a call is unanswered')
  assert.equal(deferred.deferred, true)
  assert.equal(session.events.length, boundaryEvents, 'a deferred publish must not touch history')
  assert.ok(runtime.pendingPlans.has('session-a'), 'the deferred plan stays pending')

  addToolResult(session, 'call-smoke-1', 'tool finished')
  const published = await runtime.publishPending(agent)
  assert.equal(published.published, true, 'the next safe boundary publishes')
  assert.equal(runtime.pendingPlans.size, 0)
  const replacement = session.events.find(event => event.data?.source?.kind === 'dsh-context-manager' && event.data?.source?.form === 'notice')
  assert.ok(replacement !== undefined, 'replacement message exists')
  assert.ok(replacement.data.content[0].text.includes('memory://pruning/'))
  const checkpoint = session.events.find(event => Array.isArray(event.data?.source?.sections))
  assert.ok(checkpoint !== undefined, 'checkpoint message exists')

  const state = await readState(path.join(config.stateRoot, 'session-a', 'state.json'))
  assert.equal(typeof state.checkpointSeq, 'number')
  assert.ok(state.checkpointSeq > 0)

  const noteFiles = await readdir(notesDir)
  assert.ok(noteFiles.includes('finding.md'))
  const note = await readFile(path.join(notesDir, 'finding.md'), 'utf8')
  assert.ok(note.includes('abstract: A is 3.'))

  const archiveDirs = await readdir(path.join(cwd, '.sciagent', 'context-manager', 'archives', 'session-a'))
  assert.ok(archiveDirs.length >= 1)
  let archivedEntries = 0
  for (const dirName of archiveDirs) {
    const manifest = JSON.parse(await readFile(path.join(cwd, '.sciagent', 'context-manager', 'archives', 'session-a', dirName, 'manifest.json'), 'utf8'))
    archivedEntries += manifest.entries.length
  }
  assert.ok(archivedEntries >= 3, 'expected one manual and one pruning archive pass')

  runtime.dispose()
  await rm(root, { recursive: true, force: true })
  console.log('dsh-context-manager smoke: ok')
  console.log(`  notes: ${noteFiles.length}, archive passes: ${archiveDirs.length}, model calls: ${calls}`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
