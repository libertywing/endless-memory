/**
 * dsh-context-manager: session-scoped long-horizon context management.
 *
 * - a background ContextManager maintains Markdown notes for the current session;
 * - a reversible pruning pass replaces selected spans with summaries and archives
 *   every original under `.sciagent/context-manager/archives/`;
 * - bootstrap and post-prune checkpoints inject a bounded note catalog.
 *
 * The mechanism is intentionally per-session: a new session starts with no notes,
 * matching codex-lh's thread-scoped memory.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig, NAME } from './lib/config.js'
import { ContextManagerRuntime } from './lib/manager.js'
import { contextMessage, formatAdvice } from './lib/format.js'
import { registerRoutes } from './lib/routes.js'

export const name = NAME

const promptDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'prompts')

function loadPrompts() {
  return Object.freeze({
    adviser: readFileSync(path.join(promptDir, 'adviser.md'), 'utf8'),
    curator: readFileSync(path.join(promptDir, 'curator.md'), 'utf8'),
    pruner: readFileSync(path.join(promptDir, 'pruner.md'), 'utf8'),
  })
}

function isRootSession(session) {
  const header = session?.header
  if (header === undefined) return false
  if (header.parentSession !== undefined && header.parentSession !== null) return false
  if (header.origin === 'subagent') return false
  return (header.delegationDepth ?? 0) === 0
}

function formatCount(value) {
  if (!Number.isFinite(value)) return String(value)
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`
  return String(value)
}

function formatWhen(ms) {
  if (typeof ms !== 'number') return 'never'
  try {
    return new Date(ms).toLocaleString('sv-SE').slice(0, 16)
  } catch {
    return String(ms)
  }
}

function describeStatus(status) {
  const lines = [
    `Context manager: ${status.enabled ? 'on' : 'off (automatic maintenance disabled)'}`,
    `notes ${status.notes} · surface ${status.surface} · ${formatCount(status.total)} tokens (since checkpoint ${formatCount(status.since)}, window ${formatCount(status.window)})`,
    status.pending === undefined
      ? 'pending pruning pass: none'
      : `pending pruning pass: ${status.pending.cuts} cut(s) / ${status.pending.items} item(s), publishes at the next safe boundary`,
    `last prune: ${formatWhen(status.lastPruneAt)} · last curator: ${formatWhen(status.lastCuratorAt)}`,
  ]
  if (status.lastError) lines.push(`last error: ${status.lastError}`)
  return lines.join('\n')
}

/**
 * `/compact`: prune older history like codex-lh's manual compaction.
 *
 * The replacement is prepared now and committed at the next `agent/pre-step`,
 * so the command never writes into the middle of a tool call.
 */
async function runCompact(runtime, invocation) {
  if (invocation.rawInput.trim() !== '') return { kind: 'error', text: 'Usage: /compact (no arguments)' }
  if (!isRootSession(invocation.agent?.session)) {
    return { kind: 'error', text: 'The context manager only runs in a root session.' }
  }
  try {
    const result = await runtime.compactNow(invocation.agent, invocation.signal)
    if (invocation.signal?.aborted) return { kind: 'error', text: 'Pruning cancelled.' }
    if (result.error !== undefined) return { kind: 'error', text: `Pruning unavailable: ${result.error}` }
    if (result.takeover === true) {
      return {
        kind: 'success',
        text: `Using the pruning pass already prepared (${result.cuts} cut(s), ${result.items} item(s)). It publishes before the next model request.`,
      }
    }
    if (result.prepared !== true) {
      return { kind: 'success', text: 'Nothing safe to prune yet; the conversation is unchanged.' }
    }
    return {
      kind: 'success',
      text: `Prepared a pruning pass (${result.cuts} cut(s), ${result.items} item(s)). It publishes before the next model request; originals are archived and linked with memory://pruning/... pointers.`,
    }
  } catch (error) {
    if (invocation.signal?.aborted) return { kind: 'error', text: 'Pruning cancelled.' }
    return { kind: 'error', text: `Pruning failed and the conversation is unchanged: ${error?.message ?? String(error)}` }
  }
}

/** `/contextmanager status|on|off|prune|curate`, mirroring codex-lh's slash command. */
async function runContextManager(runtime, invocation) {
  const session = invocation.agent?.session
  if (!isRootSession(session)) return { kind: 'error', text: 'The context manager only runs in a root session.' }
  const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
  const verb = parts[0] ?? 'status'
  switch (verb) {
    case 'status': {
      const status = await runtime.describe(invocation.agent)
      return { kind: 'success', text: describeStatus(status) }
    }
    case 'on':
    case 'off': {
      const result = await runtime.setEnabled(session, verb === 'on')
      const state = await runtime.describe(invocation.agent)
      return {
        kind: 'success',
        text: `Context manager ${result.enabled ? 'on' : 'off'} for this session.\n${describeStatus(state)}`,
      }
    }
    case 'prune':
      return runCompact(runtime, { ...invocation, rawInput: '' })
    case 'cancel': {
      const cancelled = runtime.cancelPending(session.header.id)
      return {
        kind: 'success',
        text: cancelled ? 'Discarded the prepared pruning pass; history is unchanged.' : 'No prepared pruning pass to discard.',
      }
    }
    case 'curate': {
      try {
        const result = await runtime.curateNow(invocation.agent, invocation.signal)
        if (result.error !== undefined) return { kind: 'error', text: result.error }
        return { kind: 'success', text: `Context manager pass finished; ${result.notes} note(s) on disk.` }
      } catch (error) {
        return { kind: 'error', text: `Maintenance pass failed: ${error?.message ?? String(error)}` }
      }
    }
    case 'model':
    case 'effort':
      return { kind: 'error', text: 'The auxiliary route is configured by the plugin config (provider/model/reasoningEffort) in the profile patch, not at runtime.' }
    case 'replay':
      return { kind: 'error', text: 'Telemetry replay is not ported yet.' }
    default:
      return { kind: 'error', text: 'Usage: /contextmanager status | on | off | prune | curate' }
  }
}

const RUNTIME_KEY = Symbol.for('dsh-context-manager.runtime')
const COMPACT_FIBER_NAME = 'dsh-context-manager/compact-command'

/** The runtime of the most recently mounted plugin instance. */
function activeRuntime() {
  return globalThis[RUNTIME_KEY]
}

/**
 * Mount the context-manager runtime.
 * @param ctx host context.
 * @param config bundle row configuration.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const runtime = new ContextManagerRuntime({ ctx, config: resolved, prompts: loadPrompts() })
  const scopedAgents = new WeakSet()

  // The scoped `/compact` fiber outlives this plugin instance (it hangs off the
  // agent context), so it resolves the runtime through this process-global slot
  // instead of closing over one that a reload may have disposed.
  globalThis[RUNTIME_KEY] = runtime
  ctx.effect(() => () => {
    runtime.dispose()
    if (globalThis[RUNTIME_KEY] === runtime) globalThis[RUNTIME_KEY] = undefined
  }, 'dsh-context-manager.lifecycle')

  /**
   * Mount `/compact` inside one agent's scope so it shadows the preset's native
   * compaction command. The preset mounts `@deepseek-ai/dsh-command-compact`
   * per agent; a host-level registration would be shadowed by it instead.
   */
  function ensureScopedCompact(agent) {
    if (agent === undefined || agent === null || scopedAgents.has(agent)) return
    const agentCtx = agent.ctx
    if (agentCtx === undefined || typeof agentCtx.plugin !== 'function') return
    scopedAgents.add(agent)
    try {
      const plugin = {
        name: COMPACT_FIBER_NAME,
        inject: ['commands'],
        apply(scopedCtx) {
          scopedCtx.effect(() => scopedCtx.commands.register({
            name: 'compact',
            description: 'Prune older history into archived summaries (context manager)',
            handler: (invocation) => {
              const active = activeRuntime()
              if (active === undefined) {
                return { kind: 'error', text: 'The context manager is not running.' }
              }
              return runCompact(active, invocation)
            },
          }), 'dsh-context-manager.scoped-compact')
        },
      }
      agentCtx.plugin(plugin)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-context-manager] scoped /compact not mounted: ${error?.message ?? String(error)}`)
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    // Hard guard: if the surface already reached holdRatio, finish a pruning
    // pass before the model request is built, so native compaction (0.8) never
    // gets the first move. This is the only place where the agent is delayed.
    if (resolved.enabled && payload.signal?.aborted !== true) {
      try {
        const held = await runtime.holdIfNeeded(payload.agent)
        if (held?.held === true) {
          ctx.logger?.warn?.(`[dsh-context-manager] hold: ${held.before} -> ${held.after} tokens in ${held.ms}ms`)
        }
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-context-manager] hold failed: ${error?.message ?? String(error)}`)
      }
    }
    const decision = await next()
    if (!resolved.enabled || decision.kind === 'reject' || payload.signal?.aborted) return decision
    const session = payload.agent?.session
    if (!isRootSession(session) || runtime.disabled(session)) return decision
    ensureScopedCompact(payload.agent)

    let messages = decision.messages
    // Publish a prepared pruning pass at this boundary, before the request is
    // derived. The publish itself re-checks that no tool call is unanswered.
    try {
      const published = await runtime.publishPending(payload.agent)
      if (published?.published === true) {
        ctx.logger?.info?.(`[dsh-context-manager] pruning published: ${published.replacements} replacement(s)`)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-context-manager] pruning publish failed: ${error?.message ?? String(error)}`)
    }
    // Re-inject the catalog whenever it is no longer on the surface: the native
    // compaction checkpoint can shadow it long before the turn ends.
    if (!runtime.hasVisibleContext(session)) {
      try {
        const message = await runtime.bootstrapMessage(session)
        if (message !== undefined) messages = [...messages, message]
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-context-manager] bootstrap failed: ${error?.message ?? String(error)}`)
      }
    }
    // Deliver adviser feedback staged by the step cadence.
    try {
      const advice = await runtime.pendingAdvice(session)
      if (advice !== undefined) {
        messages = [...messages, contextMessage(formatAdvice({
          fingerprint: advice.fingerprint,
          evidence: advice.evidence,
          advice: advice.advice,
          supersedes: advice.supersedes,
        }), 'advice')]
        await runtime.markAdviceInjected(session, advice.fingerprint)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-context-manager] advice injection failed: ${error?.message ?? String(error)}`)
    }
    if (payload.step > 1 && resolved.stepCadenceMs > 0) {
      // Long turns cross the maintenance thresholds mid-run; the pass only
      // prepares state and publishing still happens at a later pre-step.
      void runtime.stepCadence(session.header.id, payload.step).catch(() => {})
    }
    return messages === decision.messages ? decision : { ...decision, messages }
  }, { prepend: true })

  ctx.on('agent/created', ({ agent }) => {
    if (!isRootSession(agent?.session)) return
    ensureScopedCompact(agent)
  })

  // Agents created before this plugin mounted (for example a resumed session
  // whose agent is already live) still need the scoped command.
  for (const agent of ctx.get?.('agents')?.list?.() ?? []) {
    if (isRootSession(agent?.session)) ensureScopedCompact(agent)
  }

  ctx.on('session/event', (session, event) => {
    if (!resolved.enabled) return
    if (typeof event?.type === 'string' && event.type.startsWith('compaction/')) {
      ctx.logger?.warn?.(`[dsh-context-manager] native compaction fired (${event.type}); pruning did not take the threshold first`)
    }
    const agent = ctx.get?.('agents')?.get?.(session?.header?.id)
    if (agent !== undefined) ensureScopedCompact(agent)
    if (event?.type !== 'turn/end') return
    if (!isRootSession(session)) return
    if (event.data?.reason?.kind !== 'completed') return
    // Run directly: a timer loses the race against the headless exit.
    void runtime.afterTurn(session.header.id, 'turn-end').catch(() => {})
  })

  ctx.inject(['webServer'], webCtx => {
    webCtx.effect(() => registerRoutes(webCtx, activeRuntime), 'dsh-context-manager.routes')
  })

  ctx.inject(['commands'], commandCtx => {
    commandCtx.effect(() => {
      const disposers = []
      const register = (definition) => {
        try {
          disposers.push(commandCtx.commands.register(definition))
        } catch (error) {
          // Another bundle (for example @deepseek-ai/dsh-command-compact) may own
          // the name; leave that definition in charge instead of failing mount.
          ctx.logger?.warn?.(`[dsh-context-manager] /${definition.name} not registered: ${error?.message ?? String(error)}`)
        }
      }
      register({
        name: 'contextmanager',
        description: 'Context manager: status | on | off | prune | cancel | curate',
        input: { hint: 'status' },
        handler: (invocation) => {
          const active = activeRuntime()
          if (active === undefined) return { kind: 'error', text: 'The context manager is not running.' }
          return runContextManager(active, invocation)
        },
      })
      return () => {
        for (const dispose of disposers) dispose?.()
      }
    }, 'dsh-context-manager.commands')
  })

  ctx.logger?.info?.(`[dsh-context-manager] ready: state root ${resolved.stateRoot}`)
}
