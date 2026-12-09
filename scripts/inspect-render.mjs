import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { renderSurfaceItems } from '../lib/transcript.js'

const file = process.argv[2]
const buf = readFileSync(file)
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
let starts = []
let cursor = buf.indexOf(magic, 0)
while (cursor !== -1) {
  starts.push(cursor)
  cursor = buf.indexOf(magic, cursor + 4)
}
const chunks = []
for (let i = 0; i < starts.length; i += 1) {
  const end = i + 1 < starts.length ? starts[i + 1] : buf.length
  chunks.push(zstdDecompressSync(buf.subarray(starts[i], end)))
}
const events = Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
const bySeq = new Map(events.map(event => [event.seq, event]))
const nodes = []
for (const event of events) {
  if (!['user/message', 'assistant/message', 'tool/result'].includes(event.type)) continue
  if (event.surfaceOp === 'append') nodes.push(event.seq)
  else if (event.surfaceOp && typeof event.surfaceOp === 'object') {
    const s = nodes.indexOf(event.surfaceOp.startSeq)
    const e = nodes.indexOf(event.surfaceOp.endSeq)
    if (s >= 0 && e >= 0) nodes.splice(s, e - s + 1, event.seq)
  }
}
const session = {
  header: { id: 'x', cwd: '.' },
  snapshotEvents: () => events,
  eventAt: seq => bySeq.get(seq),
  surface: { nodes },
}
const rendered = renderSurfaceItems(session, { maxBytes: 400_000 })
console.log('surface nodes', nodes.length)
console.log('rendered items', rendered.items.length, 'truncated', rendered.truncated, 'bytes', Buffer.byteLength(rendered.text))
console.log('last rendered index', rendered.items.at(-1)?.index, 'last seq', rendered.items.at(-1)?.seq)
const tailCount = Math.max(1, Math.floor(rendered.items.length * 0.25))
console.log('tailStart would be', Math.max(1, rendered.items.length - tailCount))

// How many rendered items are assistant messages with tool calls whose result
// falls outside the rendered prefix?
const index = new Map(rendered.items.map(item => [item.seq, item.index]))
let splitPairs = 0
let dangling = 0
for (const item of rendered.items) {
  const event = bySeq.get(item.seq)
  if (event?.type !== 'assistant/message') continue
  const ids = (event.data?.message?.content ?? []).filter(b => b?.type === 'tool-call').map(b => b.id)
  for (const id of ids) {
    let found = -1
    for (let i = item.index + 1; i < rendered.items.length; i += 1) {
      const next = bySeq.get(rendered.items[i].seq)
      const rid = next?.data?.message?.toolCallId
      if (rid === id) { found = i; break }
      if (next?.type === 'assistant/message') break
    }
    if (found === -1) dangling += 1
  }
}
console.log('calls with result outside rendered prefix (approx)', dangling)
