/**
 * Session-scoped layout.
 *
 *   <cwd>/.sciagent/memory/<session-id>/<note-id>.md      editable notes (authority)
 *   <cwd>/.sciagent/context-manager/<session-id>.disabled per-session off switch
 *   $DSH_HOME/context-manager/<session-id>/state.json     counters and checkpoint
 *   $DSH_HOME/context-manager/<session-id>/archives/...   pruned originals
 */

import path from 'node:path'

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Reject ids that could escape their directory. */
export function isSafeId(value) {
  return typeof value === 'string' && SLUG.test(value) && !value.includes('..')
}

/** Root of all plugin-owned workspace artifacts. */
export function workspaceStateRoot(cwd) {
  return path.join(cwd, '.sciagent')
}

/** Markdown note directory for one session. */
export function notesDir(cwd, sessionId) {
  return path.join(workspaceStateRoot(cwd), 'memory', sessionId)
}

/** Per-session disable marker. */
export function disabledMarker(cwd, sessionId) {
  return path.join(workspaceStateRoot(cwd), 'context-manager', `${sessionId}.disabled`)
}

/** Host-side state directory for one session. */
export function stateDir(stateRoot, sessionId) {
  return path.join(stateRoot, sessionId)
}

/** Host-side counters/checkpoint file. */
export function stateFile(stateRoot, sessionId) {
  return path.join(stateDir(stateRoot, sessionId), 'state.json')
}

/** Archive directory for one pruning pass. */
export function passDir(stateRoot, sessionId, passId) {
  return path.join(stateDir(stateRoot, sessionId), 'archives', passId)
}
