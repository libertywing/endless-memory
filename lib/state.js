/**
 * Host-side per-session counters kept outside the workspace.
 *
 * The session log remains the source of truth for what is visible; this file
 * only records the checkpoint seq and cadence baselines that cannot be derived
 * from the log alone.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const VERSION = 1

function emptyState() {
  return {
    version: VERSION,
    checkpointSeq: null,
    baselineTokens: 0,
    lastCuratorAt: null,
    lastCuratorTokens: 0,
    lastPruneAt: null,
    passCounter: 0,
    lastError: null,
    lastAdviserAt: null,
    adviserStep: 0,
    advice: null,
    injectedAdvice: null,
  }
}

/** Read one session state file, tolerating absence and corruption. */
export async function readState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed?.version !== VERSION) return emptyState()
    return { ...emptyState(), ...parsed }
  } catch {
    return emptyState()
  }
}

/** Commit one session state file atomically. */
export async function writeState(file, state) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

/** Allocate the next stable pass id. */
export function nextPassId(state) {
  state.passCounter = (state.passCounter ?? 0) + 1
  return `p-${Date.now().toString(36)}-${state.passCounter}`
}
