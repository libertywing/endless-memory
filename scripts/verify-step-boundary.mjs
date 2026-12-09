// Verification harness for the publish boundary.
//
// The failure this guards against: appending a user message between an
// assistant tool call and that call's result. DeepSeek then rejects the whole
// session with "tool calls need immediate results".
//
// A step marker alone is not the test: `agent/pre-step` runs at a safe point
// even though the step has started. The durable invariant is the set of tool
// calls that still have no result.

import { atSafeBoundary, openToolCalls, stepIsOpen } from '../lib/transcript.js'
import { publishPlan } from '../lib/pruning.js'

const message = (seq, content) => ({
  seq,
  type: 'assistant/message',
  data: { message: { role: 'assistant', content } },
})

const session = (events) => ({
  header: { id: 'session-test', cwd: '.', createdAt: 0, delegationDepth: 0 },
  snapshotEvents: () => events,
  eventAt: (seq) => events.find((event) => event.seq === seq),
  surface: { nodes: events.map((event) => event.seq) },
})

const call = (seq, id) => ({
  seq,
  type: 'assistant/message',
  data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'pwsh', arguments: '{}' }] } },
})

const result = (seq, id) => ({
  seq,
  type: 'tool/result',
  data: { message: { role: 'tool', toolCallId: id, content: [] } },
})

const cases = [
  {
    name: 'turn just opened (pre-step boundary)',
    events: [{ seq: 0, type: 'turn/start' }, { seq: 1, type: 'step/start' }],
    safe: true,
    open: [],
    step: true,
  },
  {
    name: 'tool call running',
    events: [{ seq: 0, type: 'step/start' }, call(1, 'c1')],
    safe: false,
    open: ['c1'],
    step: true,
  },
  {
    name: 'parallel calls, one result still missing',
    events: [{ seq: 0, type: 'step/start' }, call(1, 'c1'), call(2, 'c2'), result(3, 'c1')],
    safe: false,
    open: ['c2'],
    step: true,
  },
  {
    name: 'result arrived',
    events: [{ seq: 0, type: 'step/start' }, call(1, 'c1'), result(2, 'c1')],
    safe: true,
    open: [],
    step: true,
  },
  {
    name: 'assistant text only',
    events: [{ seq: 0, type: 'step/start' }, { ...message(1, [{ type: 'text', text: 'done' }]) }],
    safe: true,
    open: [],
    step: true,
  },
]

let failures = 0
for (const testCase of cases) {
  const live = session(testCase.events)
  const safe = atSafeBoundary(live)
  const open = openToolCalls(live)
  const step = stepIsOpen(live)
  const ok = safe === testCase.safe
    && JSON.stringify(open) === JSON.stringify(testCase.open)
    && step === testCase.step
  if (!ok) {
    failures += 1
    console.log(`FAIL ${testCase.name}: safe=${safe} open=${JSON.stringify(open)} step=${step}`)
  } else {
    console.log(`PASS ${testCase.name} (safe=${safe}, open=${JSON.stringify(open)}, step=${step})`)
  }
}

// publishPlan must refuse while a call is unanswered, and must not append.
const openSession = session([{ seq: 0, type: 'step/start' }, call(1, 'c1')])
const appended = []
openSession.append = (...args) => { appended.push(args) }
const refused = await publishPlan({
  session: openSession,
  plan: { cuts: [] },
  config: {},
  cwd: '.',
  state: {},
  meter: undefined,
  notesDir: '.',
})
if (refused?.deferred !== true) {
  failures += 1
  console.log('FAIL publishPlan did not defer: ' + JSON.stringify(refused))
} else {
  console.log('PASS publishPlan deferred while a tool call is unanswered')
}
if (appended.length !== 0) {
  failures += 1
  console.log(`FAIL publishPlan appended ${appended.length} event(s) mid-call`)
} else {
  console.log('PASS publishPlan appended nothing mid-call')
}

console.log(failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED')
process.exit(failures === 0 ? 0 : 1)
