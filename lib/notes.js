/**
 * Session-scoped Markdown note store.
 *
 * Markdown is the editable authority. Files use codex-lh's header shape:
 *
 *   <Title>
 *   kind: memory | claim
 *   status: proposed | verified | invalidated | superseded
 *   abstract: <one line>
 *
 *   <body>
 */

import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isSafeId } from './paths.js'

export const KINDS = new Set(['memory', 'claim'])
export const STATUSES = new Set(['proposed', 'verified', 'invalidated', 'superseded'])
const MAX_TITLE = 200
const MAX_OPS = 40

function countBytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

/** Turn a title into a stable, filesystem-safe id. */
export function slugify(title, fallback = 'note') {
  const slug = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 80)
  return slug === '' ? fallback : slug
}

/**
 * Parse one note file.
 * @param text file content.
 * @returns parsed header and body.
 */
export function parseNote(text) {
  const lines = text.split(/\r?\n/)
  const title = (lines[0] ?? '').trim()
  const header = { title, kind: 'memory', status: 'proposed', abstract: '' }
  let index = 1
  while (index < lines.length) {
    const line = lines[index]
    if (line.trim() === '') break
    const match = /^([A-Za-z_]+):\s*(.*)$/.exec(line)
    if (match === null) break
    const key = match[1].toLowerCase()
    if (key === 'kind' && KINDS.has(match[2].trim())) header.kind = match[2].trim()
    else if (key === 'status' && STATUSES.has(match[2].trim())) header.status = match[2].trim()
    else if (key === 'abstract') header.abstract = match[2].trim()
    index += 1
  }
  const body = lines.slice(index).join('\n').replace(/^\n+/, '').trimEnd()
  return { ...header, body }
}

/** Render one note file. */
export function renderNote(note) {
  return [
    note.title.trim(),
    `kind: ${note.kind}`,
    `status: ${note.status}`,
    `abstract: ${note.abstract.trim()}`,
    '',
    note.body.trimEnd(),
    '',
  ].join('\n')
}

/**
 * Read every note in one directory.
 * @param dir note directory.
 * @param options maxNotes and maxAbstractBytes bounds.
 * @returns entries with id/path/revision and parsed headers.
 */
export async function readNotes(dir, options = {}) {
  const maxNotes = options.maxNotes ?? 500
  const maxAbstract = options.maxAbstractBytes ?? 350
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return { entries: [], complete: true, unreadable: [] }
    throw error
  }
  // `claims.md` is the adviser's claim ledger from older builds; it is not a note.
  const files = names.filter(name => name.endsWith('.md') && name !== 'claims.md').sort()
  const complete = files.length <= maxNotes
  const entries = []
  const unreadable = []
  for (const name of files.slice(0, maxNotes)) {
    const id = name.slice(0, -3)
    if (!isSafeId(id)) {
      unreadable.push(name)
      continue
    }
    const file = path.join(dir, name)
    try {
      const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
      const parsed = parseNote(text)
      entries.push({
        id,
        file,
        revision: `${Math.trunc(info.mtimeMs)}:${info.size}`,
        title: parsed.title,
        kind: parsed.kind,
        status: parsed.status,
        abstract: parsed.abstract.slice(0, maxAbstract),
        body: parsed.body,
      })
    } catch {
      unreadable.push(name)
    }
  }
  return { entries, complete, unreadable, total: files.length }
}

/**
 * Render the resident catalog injected at bootstrap and after pruning.
 * @param entries parsed notes.
 * @param options byte/count bounds and completeness.
 * @returns bounded catalog text.
 */
export function renderCatalog(entries, options = {}) {
  const maxBytes = options.maxBytes ?? 22_000
  const root = options.root ?? ''
  const complete = options.complete ?? true
  const lines = [
    `Note directory: ${root}`,
    `directory_complete: ${complete}`,
    '',
  ]
  let used = countBytes(lines.join('\n'))
  for (const entry of entries) {
    const line = `- ${entry.title} [${entry.kind}/${entry.status}] — ${entry.abstract} (id: ${entry.id})`
    const cost = countBytes(line) + 1
    if (used + cost > maxBytes) break
    lines.push(line)
    used += cost
  }
  if (!complete) lines.push('', 'Directory list truncated; use file tools to read the rest.')
  return lines.join('\n')
}

function normalizeOperation(raw, config) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('operation must be an object')
  const op = raw.op === 'delete' ? 'delete' : 'upsert'
  if (op === 'delete') {
    if (!isSafeId(raw.id)) throw new Error(`delete requires a safe note id, got ${String(raw.id)}`)
    return { op, id: raw.id }
  }
  const title = String(raw.title ?? '').trim()
  if (title === '' || title.length > MAX_TITLE) throw new Error(`note title must be 1..${MAX_TITLE} characters`)
  const kind = String(raw.kind ?? 'memory')
  const status = String(raw.status ?? 'proposed')
  if (!KINDS.has(kind)) throw new Error(`invalid kind "${kind}"`)
  if (!STATUSES.has(status)) throw new Error(`invalid status "${status}"`)
  const abstract = String(raw.abstract ?? '').replace(/\s+/g, ' ').trim()
  if (countBytes(abstract) > config.maxNoteAbstractBytes) {
    throw new Error(`abstract exceeds ${config.maxNoteAbstractBytes} UTF-8 bytes`)
  }
  const body = String(raw.body ?? '').trimEnd()
  const note = { title, kind, status, abstract, body }
  const text = renderNote(note)
  if (countBytes(text) > config.maxNoteBytes) throw new Error(`note exceeds ${config.maxNoteBytes} bytes`)
  return {
    op,
    id: raw.id === undefined || raw.id === null || raw.id === '' ? undefined : String(raw.id),
    note,
    text,
  }
}

/**
 * Apply model-proposed note operations after strict validation.
 * @param dir note directory.
 * @param rawOps untrusted operations from the curator.
 * @param config resolved plugin config.
 * @returns applied and rejected operations.
 */
export async function applyNoteOperations(dir, rawOps, config) {
  if (!Array.isArray(rawOps)) throw new Error('note operations must be an array')
  if (rawOps.length > MAX_OPS) throw new Error(`at most ${MAX_OPS} note operations per pass`)
  await mkdir(dir, { recursive: true })
  const existing = new Set((await readdir(dir)).filter(name => name.endsWith('.md')).map(name => name.slice(0, -3)))
  const applied = []
  const rejected = []
  for (const raw of rawOps) {
    try {
      const op = normalizeOperation(raw, config)
      if (op.op === 'delete') {
        await rm(path.join(dir, `${op.id}.md`), { force: true })
        existing.delete(op.id)
        applied.push({ op: 'delete', id: op.id })
        continue
      }
      let id = op.id
      if (id !== undefined) {
        if (!isSafeId(id)) throw new Error(`invalid note id "${id}"`)
      } else {
        const base = slugify(op.note.title)
        id = base
        for (let suffix = 2; existing.has(id); suffix += 1) id = `${base}-${suffix}`
      }
      if (!existing.has(id) && existing.size >= 2_000) throw new Error('note directory is full')
      await writeFile(path.join(dir, `${id}.md`), op.text, 'utf8')
      existing.add(id)
      applied.push({ op: 'upsert', id, title: op.note.title })
    } catch (error) {
      rejected.push({ operation: raw, error: error?.message ?? String(error) })
    }
  }
  return { applied, rejected }
}

/** Read one note by id, or undefined. */
export async function readNote(dir, id) {
  if (!isSafeId(id)) return undefined
  try {
    return parseNote(await readFile(path.join(dir, `${id}.md`), 'utf8'))
  } catch {
    return undefined
  }
}
