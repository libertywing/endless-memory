/**
 * Content-addressed pruning archives.
 *
 * Every replaced original is written verbatim under the workspace so ordinary
 * file tools can recover it; the model-visible replacement carries a
 * `memory://pruning/<pass>/<sha256>` pointer plus the relative file path.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** SHA-256 hex digest of one original string. */
export function digestText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Workspace-relative archive root for one session. */
export function archiveRoot(cwd, sessionId) {
  return path.join(cwd, '.sciagent', 'context-manager', 'archives', sessionId)
}

/** Workspace-relative directory for one pass. */
export function archivePassDir(cwd, sessionId, passId) {
  return path.join(archiveRoot(cwd, sessionId), passId)
}

/** Model-visible pointer for one archived original. */
export function pointerFor(passId, sha) {
  return `memory://pruning/${passId}/${sha}`
}

/**
 * Write one pruning pass archive.
 * @param options workspace, session, pass id, and the shadowed nodes.
 * @returns manifest with pointers and relative file paths.
 */
export async function writeArchive({ cwd, sessionId, passId, nodes }) {
  const dir = archivePassDir(cwd, sessionId, passId)
  await mkdir(dir, { recursive: true })
  const entries = []
  for (const node of nodes) {
    const text = `${node.role}\nseq: ${node.seq}\n\n${node.text}`
    const sha = digestText(text)
    const file = path.join(dir, `${sha}.txt`)
    await writeFile(file, text, 'utf8')
    entries.push({
      seq: node.seq,
      role: node.role,
      sha,
      chars: node.text.length,
      pointer: pointerFor(passId, sha),
      file: path.relative(cwd, file).split(path.sep).join('/'),
    })
  }
  const manifest = {
    version: 1,
    sessionId,
    passId,
    createdAt: Date.now(),
    entries,
  }
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { dir, entries, manifest }
}

/** Read one archived original by pointer. */
export async function readArchive(cwd, sessionId, pointer) {
  const match = /^memory:\/\/pruning\/([A-Za-z0-9._-]+)\/([0-9a-f]{64})$/.exec(String(pointer ?? ''))
  if (match === null) throw new Error('invalid pruning pointer')
  return readFile(path.join(archivePassDir(cwd, sessionId, match[1]), `${match[2]}.txt`), 'utf8')
}
