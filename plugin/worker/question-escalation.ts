import type { OrcaCliRunner } from './fleet-collector'

export const QUESTION_GRACE_MS = 60_000
export const QUESTION_MAX_AGE_MS = 15 * 60_000
export const QUESTION_SENDER_HANDLE = 'agent-packs'
const OWNER_INDEX_TTL_MS = 30_000
const EXCERPT_LIMIT = 1500
const TERMINAL_ONLY_PROMPT_MARKER = 'A message does not answer it'

export interface InboxMessage {
  id: string
  run_id?: string | null
  from_handle?: string | null
  to_handle?: string | null
  subject?: string | null
  body?: string | null
  type?: string | null
  thread_id?: string | null
  payload?: string | Record<string, unknown> | null
  sequence?: number | null
  created_at?: string | null
}

export type PendingQuestionKind = 'question' | 'prompt'

export interface PendingQuestion {
  messageId: string
  kind: PendingQuestionKind
  dispatchId: string
  runId: string | null
  fromHandle: string | null
  text: string
  options: string[]
  askedAt: number | null
}

export type QuestionClassification =
  | { kind: 'pending'; question: PendingQuestion }
  | { kind: 'permission' | 'terminal-only' | 'other' }

export interface QuestionEscalatorBot {
  name: string
  standby: boolean
}

export interface QuestionEscalatorDeps {
  runOrca: OrcaCliRunner
  listBots: () => QuestionEscalatorBot[]
  log: (line: string) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  graceMs?: number
  maxAgeMs?: number
}

export interface QuestionEscalator {
  scan: () => Promise<void>
  dispose: () => void
  pendingIds: () => string[]
  escalatedIds: () => string[]
}

function parsePayload(raw: InboxMessage['payload']): Record<string, unknown> {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseTimestamp(raw: string | null | undefined): number | null {
  if (!raw) return null
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function dispatchFromHandle(handle: string | null | undefined): string | null {
  return handle?.startsWith('dispatch:') ? handle.slice('dispatch:'.length) : null
}

function messageDispatchId(msg: InboxMessage): string | null {
  return str(parsePayload(msg.payload).dispatchId) ?? dispatchFromHandle(msg.from_handle)
}

export function classifyInboxMessage(msg: InboxMessage): QuestionClassification {
  const payload = parsePayload(msg.payload)
  const dispatchId = messageDispatchId(msg)
  const base = {
    messageId: msg.id,
    runId: msg.run_id ?? null,
    fromHandle: msg.from_handle ?? null,
    askedAt: parseTimestamp(msg.created_at)
  }
  if (msg.type === 'question') {
    if (!dispatchId) return { kind: 'other' }
    const options = Array.isArray(payload.options)
      ? payload.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : []
    return {
      kind: 'pending',
      question: { ...base, kind: 'question', dispatchId, text: str(payload.question) ?? msg.body ?? '', options }
    }
  }
  if (msg.type === 'escalation') {
    if (payload.approval) return { kind: 'permission' }
    if (payload.stopReason !== 'needs-input' || !dispatchId) return { kind: 'other' }
    if ((msg.body ?? '').includes(TERMINAL_ONLY_PROMPT_MARKER)) return { kind: 'terminal-only' }
    return {
      kind: 'pending',
      question: { ...base, kind: 'prompt', dispatchId, text: msg.body ?? msg.subject ?? '', options: [] }
    }
  }
  return { kind: 'other' }
}

function isAfter(later: InboxMessage, earlier: InboxMessage): boolean {
  if (typeof later.sequence === 'number' && typeof earlier.sequence === 'number') {
    return later.sequence > earlier.sequence
  }
  const a = parseTimestamp(later.created_at)
  const b = parseTimestamp(earlier.created_at)
  return a !== null && b !== null && a >= b
}

export function isQuestionResolved(question: PendingQuestion, original: InboxMessage, messages: InboxMessage[]): boolean {
  const dispatchHandle = `dispatch:${question.dispatchId}`
  return messages.some((m) => {
    if (m.id === original.id) return false
    if (m.thread_id === original.id) return true
    if (!isAfter(m, original)) return false
    if (m.to_handle === dispatchHandle) return true
    const fromSameWorker =
      (question.fromHandle && m.from_handle === question.fromHandle) || messageDispatchId(m) === question.dispatchId
    return Boolean(fromSameWorker && m.type !== 'escalation')
  })
}

function excerpt(text: string): string {
  const clean = text.trim()
  return clean.length > EXCERPT_LIMIT ? `${clean.slice(0, EXCERPT_LIMIT)}…` : clean
}

export function buildCaptainWakeBody(question: PendingQuestion, graceMs: number): string {
  const seconds = Math.round(graceMs / 1000)
  const answerCommand =
    question.kind === 'question'
      ? `orca orchestration reply --id ${question.messageId} --body "<your choice and one-line reason>"`
      : `orca orchestration send --to dispatch:${question.dispatchId} --subject "Answer" --body "<your choice and one-line reason>"`
  return [
    `agent-packs: a worker you own asked a question that nobody has answered for ${seconds} seconds, so the choice is yours now.`,
    '',
    `Worker: dispatch:${question.dispatchId}${question.runId ? ` (run ${question.runId})` : ''}`,
    `Question mail: ${question.messageId} (${question.kind === 'question' ? 'worker question' : 'worker waiting on a prompt'})`,
    '',
    'Question:',
    excerpt(question.text),
    ...(question.options.length > 0 ? ['', `Options: ${question.options.join(' | ')}`] : []),
    '',
    'Do this now:',
    `1. If it is already answered (read it with \`orca orchestration worker-show --dispatch ${question.dispatchId} --json\`), stop; do nothing else.`,
    '2. Pick the recommended option, or the best reversible option when none is marked, and unblock the worker:',
    `   ${answerCommand}`,
    `3. Record what you chose in one line on the worker's item (\`orca bot item comment <n> --text "Auto-chose <option> after the owner did not answer in ${seconds}s; reply to override."\`).`,
    '',
    'Leave it for your owner instead (item needs-you, worker keeps waiting) when answering needs credentials, sign-in or 2FA, spends money or changes billing, runs a destructive or outward-facing external action (deploy, publish, delete, push to a shared or production target), or makes an irreversible product decision. When one option is the safe, non-destructive default for such a question, you may choose that one. Never approve a permission prompt.'
  ].join('\n')
}

interface OwnerIndex {
  at: number
  botByDispatch: Map<string, string>
  botByRun: Map<string, string>
}

export function createQuestionEscalator(deps: QuestionEscalatorDeps): QuestionEscalator {
  const now = deps.now ?? (() => Date.now())
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  })
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const graceMs = deps.graceMs ?? QUESTION_GRACE_MS
  const maxAgeMs = deps.maxAgeMs ?? QUESTION_MAX_AGE_MS

  const timers = new Map<string, unknown>()
  const escalated = new Set<string>()
  const settled = new Set<string>()
  const firstSeen = new Map<string, number>()
  const runByDispatch = new Map<string, string | null>()
  let ownerIndex: OwnerIndex | null = null
  let disposed = false
  let inFlight: Promise<void> | null = null

  async function readInbox(): Promise<InboxMessage[]> {
    const raw = await deps.runOrca(['orchestration', 'inbox', '--json', '--full', '--limit', '300'], 5000)
    const parsed = JSON.parse(raw) as { ok?: boolean; result?: { messages?: InboxMessage[] } }
    return parsed.result?.messages ?? []
  }

  async function runOfDispatch(dispatchId: string): Promise<string | null> {
    if (runByDispatch.has(dispatchId)) return runByDispatch.get(dispatchId) ?? null
    const raw = await deps
      .runOrca(['orchestration', 'worker-show', '--dispatch', dispatchId, '--json'], 4000)
      .catch(() => '')
    let runId: string | null = null
    try {
      runId = str((JSON.parse(raw) as { result?: { dispatch?: { runId?: unknown } } }).result?.dispatch?.runId)
    } catch {
      runId = null
    }
    runByDispatch.set(dispatchId, runId)
    return runId
  }

  async function buildOwnerIndex(messages: InboxMessage[]): Promise<OwnerIndex> {
    const botByDispatch = new Map<string, string>()
    for (const bot of deps.listBots()) {
      if (bot.standby) continue
      const raw = await deps.runOrca(['bot', 'work', 'list', '--bot', bot.name, '--json'], 4000).catch(() => '')
      try {
        const items = (JSON.parse(raw) as { result?: { items?: { dispatchId?: unknown }[] } }).result?.items ?? []
        for (const item of items) {
          const id = str(item.dispatchId)
          if (id) botByDispatch.set(id, bot.name)
        }
      } catch {
        // Unreadable work list: that bot owns nothing this round.
      }
    }
    const botByRun = new Map<string, string>()
    for (const msg of messages) {
      const id = messageDispatchId(msg) ?? dispatchFromHandle(msg.to_handle)
      const bot = id ? botByDispatch.get(id) : undefined
      if (bot && msg.run_id && !botByRun.has(msg.run_id)) botByRun.set(msg.run_id, bot)
    }
    return { at: now(), botByDispatch, botByRun }
  }

  async function resolveOwner(question: PendingQuestion, messages: InboxMessage[]): Promise<string | null> {
    if (!ownerIndex || now() - ownerIndex.at > OWNER_INDEX_TTL_MS) {
      ownerIndex = await buildOwnerIndex(messages)
    }
    const index = ownerIndex
    const direct = index.botByDispatch.get(question.dispatchId)
    if (direct) return direct
    const runId = question.runId ?? (await runOfDispatch(question.dispatchId))
    if (!runId) return null
    const byRun = index.botByRun.get(runId)
    if (byRun) return byRun
    for (const [dispatchId, bot] of index.botByDispatch) {
      if ((await runOfDispatch(dispatchId)) === runId) {
        index.botByRun.set(runId, bot)
        return bot
      }
    }
    return null
  }

  function cancel(id: string): void {
    const handle = timers.get(id)
    if (handle !== undefined) clearTimer(handle)
    timers.delete(id)
  }

  async function wakeOwner(question: PendingQuestion, botName: string): Promise<void> {
    const raw = await deps.runOrca(
      [
        'orchestration',
        'send',
        '--from',
        QUESTION_SENDER_HANDLE,
        '--to',
        `bot:${botName}`,
        '--type',
        'handoff',
        '--subject',
        `Worker question unanswered for ${Math.round(graceMs / 1000)}s: choose for your owner`,
        '--body',
        buildCaptainWakeBody(question, graceMs),
        '--json'
      ],
      8000
    )
    const parsed = JSON.parse(raw) as { ok?: boolean; error?: { message?: string } }
    if (parsed.ok === false) throw new Error(parsed.error?.message ?? 'orchestration send failed')
  }

  async function fire(question: PendingQuestion): Promise<void> {
    timers.delete(question.messageId)
    if (disposed || escalated.has(question.messageId)) return
    const messages = await readInbox()
    const original = messages.find((m) => m.id === question.messageId)
    if (!original || isQuestionResolved(question, original, messages)) {
      settled.add(question.messageId)
      return
    }
    const owner = await resolveOwner(question, messages)
    const bot = owner ? deps.listBots().find((b) => b.name === owner) : undefined
    if (!bot || bot.standby) {
      settled.add(question.messageId)
      return
    }
    escalated.add(question.messageId)
    try {
      await wakeOwner(question, bot.name)
    } catch (error) {
      escalated.delete(question.messageId)
      throw error
    }
    deps.log(`Question ${question.messageId} from dispatch:${question.dispatchId} unanswered for ${Math.round(graceMs / 1000)}s; woke bot "${bot.name}" to choose.`)
  }

  async function runScan(): Promise<void> {
    if (deps.listBots().length === 0) {
      for (const id of [...timers.keys()]) cancel(id)
      return
    }
    const messages = await readInbox()
    const live = new Set<string>()
    for (const msg of messages) {
      if (escalated.has(msg.id) || settled.has(msg.id)) continue
      const classified = classifyInboxMessage(msg)
      if (classified.kind !== 'pending') continue
      const question = classified.question
      live.add(question.messageId)
      if (isQuestionResolved(question, msg, messages)) {
        cancel(question.messageId)
        settled.add(question.messageId)
        continue
      }
      if (timers.has(question.messageId)) continue
      const seenAt = firstSeen.get(question.messageId) ?? now()
      firstSeen.set(question.messageId, seenAt)
      const askedAt = question.askedAt ?? seenAt
      if (now() - askedAt > maxAgeMs) {
        settled.add(question.messageId)
        continue
      }
      const owner = await resolveOwner(question, messages)
      const bot = owner ? deps.listBots().find((b) => b.name === owner) : undefined
      if (!bot || bot.standby) {
        settled.add(question.messageId)
        continue
      }
      const delay = Math.max(0, askedAt + graceMs - now())
      timers.set(
        question.messageId,
        setTimer(() => {
          void fire(question).catch((error) => {
            deps.log(`Question escalation for ${question.messageId} failed: ${error instanceof Error ? error.message : String(error)}`)
          })
        }, delay)
      )
    }
    for (const id of [...timers.keys()]) {
      if (!live.has(id)) cancel(id)
    }
  }

  return {
    scan: () => {
      if (disposed) return Promise.resolve()
      if (!inFlight) {
        inFlight = runScan()
          .catch((error) => {
            deps.log(`Question scan failed: ${error instanceof Error ? error.message : String(error)}`)
          })
          .finally(() => {
            inFlight = null
          })
      }
      return inFlight
    },
    dispose: () => {
      disposed = true
      for (const id of [...timers.keys()]) cancel(id)
    },
    pendingIds: () => [...timers.keys()],
    escalatedIds: () => [...escalated]
  }
}
