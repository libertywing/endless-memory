/**
 * Validate the stored history of one session without the host.
 *
 *   node scripts/check-surface.mjs <session.v4.jsonl.zstd>
 *
 * Rebuilds the model-visible surface from the durable log (append + positional
 * replace) and reports any fragment that the Messages protocol rejects:
 *
 *   - a non-result node between an assistant tool call and its results;
 *   - a tool call with no result left on the surface;
 *   - a tool result whose call is not on the surface.
 *
 * Exit code 0 means the history is request-safe; 1 means a repair is needed.
 */

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const file = process.argv[2]
if (file === undefined) {
  console.error('usage: node scripts/check-surface.mjs <session.v4.jsonl.zstd>')
  process.exit(2)
}

const text = decompress(readFileSync(file)).toString('utf8')

/**
 * The session file is a concatenation of zstd frames (one per flushed append).
 * Node's one-shot decoder stops after the first frame, so split on the frame
 * magic and decode each frame; fall back to a single frame when the layout is
 * unexpected.
 */
function decompress(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  if (buffer.indexOf(magic, 0) !== 0) return zstdDecompressSync(buffer)
  const starts = []
  let cursor = 0
  while (cursor !== -1) {
    starts.push(cursor)
    cursor = buffer.indexOf(magic, cursor + 4)
  }
  const chunks = []
  try {
    for (let index = 0; index < starts.length; index += 1) {
      const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
      chunks.push(zstdDecompressSync(buffer.subarray(starts[index], end)))
    }
  } catch {
    return zstdDecompressSync(buffer)
  }
  return Buffer.concat(chunks)
}
const events = []
for (const line of text.split('\n')) {
  if (line.trim() === '') continue
  try {
    events.push(JSON.parse(line))
  } catch {
    // A torn tail line is not part of the committed log.
  }
}
const bySeq = new Map(events.map(event => [event.seq, event]))

const nodes = []
for (const event of events) {
  if (event.type !== 'user/message' && event.type !== 'assistant/message' && event.type !== 'tool/result') continue
  const op = event.surfaceOp
  if (op === 'append') nodes.push(event.seq)
  else if (op !== undefined && op !== null) {
    const start = nodes.indexOf(op.startSeq)
    const end = nodes.indexOf(op.endSeq)
    if (start < 0 || end < 0) continue
    nodes.splice(start, end - start + 1, event.seq)
  }
}

function callIds(seq) {
  const event = bySeq.get(seq)
  if (event?.type !== 'assistant/message') return []
  return (event.data?.message?.content ?? [])
    .filter(block => block?.type === 'tool-call')
    .map(block => block.id ?? block.callId)
    .filter(id => id !== undefined)
}

function resultId(seq) {
  const event = bySeq.get(seq)
  if (event?.type !== 'tool/result') return undefined
  const message = event.data?.message
  if (message?.toolCallId !== undefined) return message.toolCallId
  if (message?.source?.callId !== undefined) return message.source.callId
  const block = (message?.content ?? []).find(item => item?.type === 'tool-result')
  return block?.toolCallId
}

const problems = []
for (let index = 0; index < nodes.length; index += 1) {
  const ids = callIds(nodes[index])
  if (ids.length === 0) continue
  const pending = new Set(ids)
  let cursor = index + 1
  let foreign
  while (cursor < nodes.length) {
    const rid = resultId(nodes[cursor])
    if (rid !== undefined && pending.has(rid)) {
      pending.delete(rid)
      cursor += 1
      continue
    }
    foreign = nodes[cursor]
    break
  }
  if (pending.size > 0) {
    problems.push({
      seq: nodes[index],
      problem: pending.size === ids.length ? 'call without result' : 'call separated from its result',
      next: foreign,
      missing: [...pending],
    })
  }
}

const orphanResults = []
const seenCalls = new Set()
for (let index = 0; index < nodes.length; index += 1) {
  const rid = resultId(nodes[index])
  if (rid === undefined) continue
  let found = false
  for (let back = index - 1; back >= 0; back -= 1) {
    if (callIds(nodes[back]).includes(rid)) {
      found = true
      break
    }
    if (bySeq.get(nodes[back])?.type === 'assistant/message') break
  }
  if (!found) orphanResults.push({ seq: nodes[index], callId: rid })
  seenCalls.add(index)
}

console.log(`events ${events.length}, surface nodes ${nodes.length}`)
console.log(`problems ${problems.length}, orphan results ${orphanResults.length}`)
for (const problem of problems.slice(0, 20)) console.log('  problem', JSON.stringify(problem))
for (const orphan of orphanResults.slice(0, 20)) console.log('  orphan', JSON.stringify(orphan))
process.exit(problems.length === 0 && orphanResults.length === 0 ? 0 : 1)
