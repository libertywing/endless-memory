/**
 * Local HTTP surface: status, manual maintenance, dry-run pruning, and the
 * per-session off switch.
 */

import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { disabledMarker } from './paths.js'
import { applyRepair, findBrokenToolCallSpan, renderRepair } from './repair.js'

const PREFIX = '/dsh-context/api'

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function sameOrigin(request) {
  const origin = request.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

async function readJson(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > 32 * 1024) throw new Error('request body too large')
    chunks.push(Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? {} : JSON.parse(text)
}

/** Pick the requested live session, or the only root session. */
function pickAgent(ctx, sessionId) {
  const agents = ctx.get?.('agents')?.list?.() ?? []
  const roots = agents.filter(agent => {
    const header = agent?.session?.header
    return header !== undefined && header.parentSession === undefined && header.origin !== 'subagent'
  })
  if (typeof sessionId === 'string' && sessionId !== '') {
    return roots.find(agent => agent.session.header.id === sessionId)
  }
  return roots.length === 1 ? roots[0] : undefined
}

/**
 * Register the plugin's HTTP surface.
 *
 * Every action has a fixed path, so each one is registered as an exact route.
 * Exact routes win over prefixes in the server's matcher; that lets a freshly
 * mounted instance supersede a prefix route left behind by an earlier instance
 * (registration is keyed by kind+path and duplicates throw). Re-registering an
 * exact route that a previous instance already owns is tolerated: that handler
 * resolves the live runtime through the same getter.
 *
 * @param ctx host context.
 * @param getRuntime resolves the runtime of the newest plugin instance.
 * @returns route disposer.
 */
export function registerRoutes(ctx, getRuntime) {
  const handler = async (request, response) => {
      if (!sameOrigin(request)) {
        sendJson(response, 403, { error: 'cross-origin request rejected' })
        return
      }
      const runtime = getRuntime()
      if (runtime === undefined) {
        sendJson(response, 503, { error: 'the context manager is not running' })
        return
      }
      const url = new URL(request.url ?? '/', 'http://localhost')
      const action = url.pathname.slice(PREFIX.length).replace(/^\/+/, '')
      try {
        if (request.method === 'GET' && action === 'status') {
          sendJson(response, 200, { ok: true, ...await runtime.status() })
          return
        }
        if (request.method === 'GET' && action === 'commands') {
          const sessionId = url.searchParams.get('sessionId')
          const agent = pickAgent(ctx, sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const commands = ctx.get?.('commands')
          if (commands === undefined) throw new Error('the commands service is not mounted')
          sendJson(response, 200, {
            ok: true,
            commands: commands.list(agent).map(command => ({ name: command.name, description: command.description })),
          })
          return
        }
        if (request.method === 'GET' && action === 'probe') {
          const sessionId = url.searchParams.get('sessionId')
          const agent = pickAgent(ctx, sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          sendJson(response, 200, { ok: true, ...await runtime.probe(agent.session.header.id) })
          return
        }
        if (request.method === 'POST' && action === 'curate') {
          const body = await readJson(request)
          const agent = pickAgent(ctx, body.sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const out = await runtime.runNow(agent.session.header.id, { curate: true, prune: false })
          sendJson(response, 200, { ok: true, ...out })
          return
        }
        if (request.method === 'POST' && action === 'prune') {
          const body = await readJson(request)
          const agent = pickAgent(ctx, body.sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const sessionId = agent.session.header.id
          if (body.publish === true) {
            const out = await runtime.runNow(sessionId, { curate: false, prune: true })
            sendJson(response, 200, { ok: true, ...out })
            return
          }
          const plan = await runtime.dryRun(sessionId)
          sendJson(response, 200, { ok: true, dryRun: true, ...plan })
          return
        }
        if (request.method === 'POST' && action === 'prune-publish') {
          const body = await readJson(request)
          const agent = pickAgent(ctx, body.sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const sessionId = agent.session.header.id
          // Never publish from an HTTP handler: the caller may be one of this
          // session's own tool calls, and a user message appended now would land
          // between that call and its result. Prepare only; the next pre-step
          // boundary publishes.
          if (!runtime.pendingPlans.has(sessionId)) await runtime.runNow(sessionId, { curate: false, prune: true })
          const pending = runtime.pendingPlans.has(sessionId)
          sendJson(response, 200, {
            ok: true,
            prepared: pending,
            pending,
            deferred: true,
            note: pending
              ? 'plan prepared; it publishes before the next model request'
              : 'nothing safe to cut',
          })
          return
        }
        if (request.method === 'POST' && action === 'repair') {
          const body = await readJson(request)
          const agent = pickAgent(ctx, body.sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const session = agent.session
          const plan = findBrokenToolCallSpan(session)
          if (plan === undefined) {
            sendJson(response, 200, { ok: true, needsRepair: false })
            return
          }
          const summary = {
            sessionId: session.header.id,
            startSeq: plan.startSeq,
            endSeq: plan.endSeq,
            shadowed: plan.shadowed,
          }
          if (body.apply !== true) {
            sendJson(response, 200, {
              ok: true,
              needsRepair: true,
              applied: false,
              plan: summary,
              preview: renderRepair(session, plan).slice(0, 4_000),
            })
            return
          }
          const event = applyRepair(session, plan)
          sendJson(response, 200, { ok: true, needsRepair: true, applied: true, seq: event.seq, plan: summary })
          return
        }
        if (request.method === 'POST' && action === 'prune-cancel') {
          const body = await readJson(request)
          const agent = pickAgent(ctx, body.sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const cancelled = runtime.cancelPending(agent.session.header.id)
          sendJson(response, 200, { ok: true, cancelled })
          return
        }
        if (request.method === 'POST' && action === 'command') {
          const body = await readJson(request)
          const agent = pickAgent(ctx, body.sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const line = String(body.line ?? '').trim()
          if (!line.startsWith('/')) throw new Error('line must start with "/"')
          const commands = ctx.get?.('commands')
          if (commands === undefined) throw new Error('the commands service is not mounted')
          const name = line.slice(1).split(/\s+/)[0].toLowerCase()
          const known = commands.find(agent, name)
          if (known === undefined) {
            sendJson(response, 200, { ok: true, registered: false, name })
            return
          }
          const execution = await commands.execute(agent, line, [], AbortSignal.timeout(10 * 60_000))
          sendJson(response, 200, {
            ok: true,
            registered: true,
            commandId: execution?.commandId,
            result: execution?.result,
          })
          return
        }
        if (request.method === 'POST' && (action === 'off' || action === 'on')) {
          const body = await readJson(request)
          const agent = pickAgent(ctx, body.sessionId)
          if (agent === undefined) throw new Error('no unambiguous live session; pass sessionId')
          const marker = disabledMarker(runtime.cwdOf(agent.session), agent.session.header.id)
          if (action === 'off') {
            await mkdir(path.dirname(marker), { recursive: true })
            await writeFile(marker, 'disabled\n', 'utf8')
          } else {
            await rm(marker, { force: true })
          }
          sendJson(response, 200, { ok: true, enabled: !existsSync(marker), marker })
          return
        }
        sendJson(response, 404, { error: `unknown endpoint: ${action}` })
      } catch (error) {
        const message = error?.message ?? String(error)
        ctx.logger?.warn?.(`[dsh-context-manager] ${message}`)
        sendJson(response, 400, { error: message, stack: error?.stack })
      }
  }

  const actions = ['status', 'probe', 'commands', 'command', 'curate', 'prune', 'prune-publish', 'prune-cancel', 'repair', 'off', 'on']
  const disposers = []
  for (const action of actions) {
    try {
      disposers.push(ctx.webServer.register({ kind: 'exact', path: `${PREFIX}/${action}`, handler }))
    } catch (error) {
      // An earlier instance still owns this exact path; its handler resolves the
      // same live runtime, so the endpoint keeps working across reloads.
      ctx.logger?.warn?.(`[dsh-context-manager] route ${action} already registered: ${error?.message ?? String(error)}`)
    }
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose?.()
      } catch {
        // Already removed by an earlier instance's cleanup.
      }
    }
  }
}