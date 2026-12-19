import { assert, test } from 'orca/testing'
import {
  classifyInboxMessage,
  createQuestionEscalator,
  type InboxMessage,
  type QuestionEscalatorBot
} from './question-escalation'

const T0 = Date.parse('2026-12-19T10:00:00Z')

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function workerQuestion(id: string, dispatchId: string, runId: string, sequence: number, at = T0): InboxMessage {
  return {
    id,
    run_id: runId,
    from_handle: `dispatch:${dispatchId}`,
    to_handle: `run:${runId}`,
    subject: 'Question',
    body: 'Deploy now or hand over the command? (default: B)',
    type: 'question',
    thread_id: id,
    payload: JSON.stringify({ dispatchId, question: 'Deploy now or hand over the command? (default: B)', options: [] }),
    sequence,
    created_at: iso(at)
  }
}

function harness(opts: { bots: QuestionEscalatorBot[]; work: Record<string, string[]>; runs?: Record<string, string> }) {
  let clock = T0
  let inbox: InboxMessage[] = []
  const timers: { fn: () => void; at: number; id: number }[] = []
  let nextTimer = 1
  const sends: string[][] = []
  const runOrca = async (args: string[]): Promise<string> => {
    const cmd = args.slice(0, 3).join(' ')
    if (cmd === 'orchestration inbox --json') return JSON.stringify({ ok: true, result: { messages: inbox } })
    if (cmd.startsWith('bot work list')) {
      const bot = args[args.indexOf('--bot') + 1]
      return JSON.stringify({ ok: true, result: { items: (opts.work[bot] ?? []).map((dispatchId) => ({ dispatchId })) } })
    }
    if (cmd.startsWith('orchestration worker-show')) {
      const dispatchId = args[args.indexOf('--dispatch') + 1]
      return JSON.stringify({ ok: true, result: { dispatch: { runId: opts.runs?.[dispatchId] ?? null } } })
    }
    if (cmd.startsWith('orchestration send')) {
      sends.push(args)
      return JSON.stringify({ ok: true, result: {} })
    }
    throw new Error(`unexpected orca ${args.join(' ')}`)
  }
  const escalator = createQuestionEscalator({
    runOrca,
    listBots: () => opts.bots,
    log: () => undefined,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimer++
      timers.push({ fn, at: clock + ms, id })
      return id
    },
    clearTimer: (id) => {
      const idx = timers.findIndex((t) => t.id === id)
      if (idx >= 0) timers.splice(idx, 1)
    }
  })
  async function advance(ms: number): Promise<void> {
    clock += ms
    for (const t of timers.filter((x) => x.at <= clock)) {
      timers.splice(timers.indexOf(t), 1)
      t.fn()
    }
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    escalator,
    sends,
    timers,
    setInbox: (messages: InboxMessage[]) => {
      inbox = messages
    },
    advance
  }
}

const captain: QuestionEscalatorBot = { name: 'Captain (shop)', standby: false }

test('human answers a bot-owned worker question before 60s: timer cancelled, Captain not woken', async () => {
  const h = harness({ bots: [captain], work: { 'Captain (shop)': ['ctx_a'] } })
  const q = workerQuestion('msg_q1', 'ctx_a', 'run_1', 10)
  h.setInbox([q])
  await h.escalator.scan()
  assert.deepEqual(h.escalator.pendingIds(), ['msg_q1'])

  await h.advance(30_000)
  h.setInbox([
    { id: 'msg_r1', run_id: 'run_1', from_handle: 'run:run_1', to_handle: 'dispatch:ctx_a', type: 'status', thread_id: 'msg_q1', sequence: 11, created_at: iso(T0 + 30_000) },
    q
  ])
  await h.escalator.scan()
  assert.deepEqual(h.escalator.pendingIds(), [])
  await h.advance(60_000)
  assert.equal(h.sends.length, 0)
})

test('bot-owned worker question unanswered for 60s wakes the owning Captain exactly once with details', async () => {
  const h = harness({ bots: [captain], work: { 'Captain (shop)': ['ctx_first'] }, runs: { ctx_first: 'run_1', ctx_followup: 'run_1' } })
  h.setInbox([workerQuestion('msg_q2', 'ctx_followup', 'run_1', 20)])
  await h.escalator.scan()
  await h.advance(59_000)
  assert.equal(h.sends.length, 0)
  await h.advance(1_000)
  assert.equal(h.sends.length, 1)
  const args = h.sends[0]
  assert.equal(args[args.indexOf('--to') + 1], 'bot:Captain (shop)')
  assert.equal(args[args.indexOf('--from') + 1], 'agent-packs')
  assert.equal(args[args.indexOf('--type') + 1], 'handoff')
  const body = args[args.indexOf('--body') + 1]
  assert.ok(body.includes('dispatch:ctx_followup'))
  assert.ok(body.includes('Deploy now or hand over the command?'))
  assert.ok(body.includes('orca orchestration reply --id msg_q2'))
  assert.ok(body.includes('Never approve a permission prompt'))

  await h.escalator.scan()
  await h.advance(120_000)
  await h.escalator.scan()
  assert.equal(h.sends.length, 1)
  assert.deepEqual(h.escalator.escalatedIds(), ['msg_q2'])
})

test('standalone worker with no owning bot is ignored', async () => {
  const h = harness({ bots: [captain], work: { 'Captain (shop)': ['ctx_other'] }, runs: { ctx_other: 'run_bot', ctx_solo: 'run_solo' } })
  h.setInbox([workerQuestion('msg_q3', 'ctx_solo', 'run_solo', 30)])
  await h.escalator.scan()
  assert.deepEqual(h.escalator.pendingIds(), [])
  await h.advance(120_000)
  assert.equal(h.sends.length, 0)
})

test('owning bot in standby is ignored', async () => {
  const h = harness({ bots: [{ name: 'Captain (shop)', standby: true }], work: { 'Captain (shop)': ['ctx_a'] } })
  h.setInbox([workerQuestion('msg_q4', 'ctx_a', 'run_1', 40)])
  await h.escalator.scan()
  await h.advance(120_000)
  assert.equal(h.sends.length, 0)
})

test('permission prompts and terminal-only prompts are never escalated; answerable prompts are', async () => {
  const permission: InboxMessage = {
    id: 'msg_perm',
    run_id: 'run_1',
    from_handle: 'term_x',
    to_handle: 'run:run_1',
    subject: 'Worker is waiting for permission',
    body: 'Bash wants to run rm -rf build',
    type: 'escalation',
    payload: JSON.stringify({ dispatchId: 'ctx_a', handle: 'term_x', stopReason: 'needs-input', approval: { id: 'apr_1' } }),
    sequence: 50,
    created_at: iso(T0)
  }
  const terminalOnly: InboxMessage = {
    ...permission,
    id: 'msg_term',
    subject: 'Worker is waiting on a prompt',
    body: 'Worker needs input. A message does not answer it: a person must, where the worker runs.',
    payload: JSON.stringify({ dispatchId: 'ctx_a', handle: 'term_x', stopReason: 'needs-input' }),
    sequence: 51
  }
  const answerable: InboxMessage = {
    ...terminalOnly,
    id: 'msg_prompt',
    body: 'Worker asked which schema to use. The Dispatch is still open. Answer it with your Orca CLI.',
    sequence: 52
  }
  assert.equal(classifyInboxMessage(permission).kind, 'permission')
  assert.equal(classifyInboxMessage(terminalOnly).kind, 'terminal-only')
  assert.equal(classifyInboxMessage(answerable).kind, 'pending')

  const h = harness({ bots: [captain], work: { 'Captain (shop)': ['ctx_a'] } })
  h.setInbox([answerable, terminalOnly, permission])
  await h.escalator.scan()
  assert.deepEqual(h.escalator.pendingIds(), ['msg_prompt'])
  await h.advance(60_000)
  assert.equal(h.sends.length, 1)
  const body = h.sends[0][h.sends[0].indexOf('--body') + 1]
  assert.ok(body.includes('orca orchestration send --to dispatch:ctx_a'))
})

test('dispose clears pending timers so nothing fires after reload', async () => {
  const h = harness({ bots: [captain], work: { 'Captain (shop)': ['ctx_a'] } })
  h.setInbox([workerQuestion('msg_q5', 'ctx_a', 'run_1', 60)])
  await h.escalator.scan()
  assert.equal(h.timers.length, 1)
  h.escalator.dispose()
  assert.equal(h.timers.length, 0)
  await h.advance(120_000)
  assert.equal(h.sends.length, 0)
})
