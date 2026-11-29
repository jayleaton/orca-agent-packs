import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import type {
  AnswerGateRequest,
  FleetBotGroup,
  FleetCounts,
  FleetGateOption,
  FleetGateQuestion,
  FleetHostHealth,
  FleetItemGroup,
  FleetPackDrift,
  FleetQuotaWarning,
  FleetSnapshot,
  FleetWorkerRow,
  InstalledOrcaBotSummary,
  OpenThreadRequest,
  OpenThreadResponse,
  PackAgentSummary,
  PackBotSummary,
  PackSummary,
  WorkspaceRecordEntry
} from '../src/protocol'
import { listWorkspaceRecords } from './workspace-records'

const execFileAsync = promisify(execFile)

export interface FleetWorkspaceSummary {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  path: string
  branch: string | null
  hostId: string | null
  status?: {
    state: 'working' | 'permission' | 'done' | 'active' | 'inactive'
    unread: boolean
    terminalCount: number
    lastActivityAt: number | null
  }
}

export interface FleetLiveAgentSummary {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

export type OrcaCliRunner = (args: string[], timeoutMs?: number) => Promise<string>
export type LocalListenChecker = () => Promise<{
  localhostOnly: boolean
  summary: string
}>

const ORCA_BIN_CANDIDATES = [
  'orca',
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  `${process.env.HOME ?? ''}/.local/bin/orca`
]

export async function runOrcaCli(args: string[], timeoutMs = 4500): Promise<string> {
  let lastError: unknown
  for (const bin of ORCA_BIN_CANDIDATES) {
    if (!bin) continue
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024
      })
      return stdout
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stdout?: string }
      if (e.code === 'ENOENT') {
        lastError = err
        continue
      }
      // Orca CLI returns structured JSON even on non-zero exit for domain errors; pass stdout if valid JSON.
      if (typeof e.stdout === 'string' && e.stdout.trim().startsWith('{')) {
        return e.stdout
      }
      throw err
    }
  }
  throw lastError ?? new Error('orca CLI not found')
}

function parseJsonSafe<T>(raw: string): T | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as T
  } catch {
    return null
  }
}

export async function checkLocalOrcaListenBind(): Promise<{
  localhostOnly: boolean
  summary: string
}> {
  if (process.platform === 'win32') {
    return { localhostOnly: false, summary: 'local runtime' }
  }
  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP:6768', '-sTCP:LISTEN'], {
      timeout: 2500
    })
    const lines = stdout
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length === 0) {
      return { localhostOnly: false, summary: 'port 6768 inactive' }
    }
    const hasWildcardOrLan = lines.some(
      (l) => l.includes('*:6768') || l.includes('0.0.0.0:6768') || /TCP\s+(?!127\.0\.0\.1|\[::1\])\S+:6768/.test(l)
    )
    if (hasWildcardOrLan) {
      return { localhostOnly: false, summary: '*:6768 (LAN)' }
    }
    return { localhostOnly: true, summary: '127.0.0.1:6768 only (restart drift)' }
  } catch {
    // lsof exits 1 when no process listens on 6768; also check if Orca listens only on localhost.
    return { localhostOnly: false, summary: 'local runtime' }
  }
}

export function parseRemotePluginLogs(logLines: readonly { line?: string }[]): {
  records: WorkspaceRecordEntry[]
  packCommits: Map<string, string>
} {
  const recordsByKey = new Map<string, WorkspaceRecordEntry>()
  const packCommits = new Map<string, string>()
  for (const item of logLines) {
    const line = typeof item?.line === 'string' ? item.line : ''
    if (!line) continue
    const syncMatch = /^Synced pack (\S+) \(([0-9a-f]{6,40})\):/i.exec(line)
    if (syncMatch) {
      packCommits.set(syncMatch[1], syncMatch[2].slice(0, 7))
      continue
    }
    if (line.startsWith('[agent-packs:record] ')) {
      const parsed = parseJsonSafe<{
        workspace?: string
        workspacePath?: string
        host?: string
        mode?: 'chat-provision' | 'terminal-launch'
        agent?: string
        harness?: string
        requestedModel?: string | null
        requestedEffort?: string | null
        observedModel?: string | null
        observedEffort?: string | null
        observedSource?: string | null
        skillsDir?: string
        skills?: string[]
        instructionsFile?: string | null
        envVarsConfigured?: string[]
        updatedAt?: string
      }>(line.slice('[agent-packs:record] '.length))
      if (parsed?.workspace && parsed.agent) {
        const entry: WorkspaceRecordEntry = {
          workspaceName: parsed.workspace,
          workspacePath: parsed.workspacePath ?? parsed.workspace,
          host: parsed.host ?? 'remote',
          mode: parsed.mode ?? 'chat-provision',
          agentSlug: parsed.agent,
          agentName: parsed.agent,
          packSlug: '',
          harness: parsed.harness ?? '',
          ...(parsed.requestedModel ? { requestedModel: parsed.requestedModel } : {}),
          ...(parsed.requestedEffort ? { requestedEffort: parsed.requestedEffort } : {}),
          ...(parsed.observedModel ? { observedModel: parsed.observedModel } : {}),
          ...(parsed.observedEffort ? { observedEffort: parsed.observedEffort } : {}),
          ...(parsed.observedSource ? { observedSource: parsed.observedSource } : {}),
          skillsDir: parsed.skillsDir ?? '.agents/skills',
          skills: Array.isArray(parsed.skills) ? parsed.skills : [],
          ...(parsed.instructionsFile ? { instructionsFile: parsed.instructionsFile } : {}),
          envVarsConfigured: Array.isArray(parsed.envVarsConfigured) ? parsed.envVarsConfigured : [],
          recordedAt: parsed.updatedAt ?? new Date().toISOString(),
          updatedAt: parsed.updatedAt ?? new Date().toISOString()
        }
        recordsByKey.set(`${entry.host}:${entry.workspaceName.toLowerCase()}`, entry)
      }
    }
  }
  return { records: [...recordsByKey.values()], packCommits }
}

function pathLeaf(p: string | null | undefined): string {
  if (!p) return ''
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = norm.lastIndexOf('/')
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

function inferWorktreeNameFromTitle(title: string | null | undefined, workspace: string | null | undefined): string {
  if (workspace) {
    const sep = workspace.indexOf('::')
    const p = sep >= 0 ? workspace.slice(sep + 2) : workspace
    const b = pathLeaf(p)
    if (b) return b
  }
  if (title) {
    const m = /(?:Worker\s+|worktree\s+|\()([a-z0-9][a-z0-9._-]{2,})/i.exec(title)
    if (m?.[1]) return m[1]
  }
  return 'worker'
}

function titleCaseToken(token: string): string {
  if (!token) return 'Worker'
  return token
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function inferAgentSlugFromName(
  worktreeName: string,
  agents: readonly PackAgentSummary[]
): { slug: string; name: string } {
  const lower = worktreeName.toLowerCase()
  const sorted = [...agents].sort((a, b) => b.slug.length - a.slug.length)
  for (const agent of sorted) {
    if (
      lower === agent.slug ||
      lower.startsWith(`${agent.slug}-`) ||
      lower.startsWith(`${agent.slug}_`) ||
      lower.startsWith(`${agent.slug}/`)
    ) {
      return { slug: agent.slug, name: agent.name }
    }
  }
  const firstToken = lower.split(/[-_/]/)[0] || lower
  return { slug: firstToken, name: titleCaseToken(firstToken) }
}

function mapWorkerState(
  rawState: string | undefined,
  liveness?: string,
  attention?: readonly string[]
): FleetWorkerRow['state'] {
  const s = (rawState ?? '').toLowerCase()
  if (s === 'failed' || s === 'error' || (attention && attention.includes('failure'))) return 'failed'
  if (s === 'permission' || s === 'needs_you' || s === 'needs-you' || s === 'blocked') return 'needs-you'
  if (s === 'waiting' || s === 'queued' || s === 'pending') return 'waiting'
  if (s === 'succeeded' || s === 'completed' || s === 'done' || s === 'stopped') return 'done'
  if (s === 'working' || s === 'running' || s === 'active' || s === 'in_progress') return 'running'
  if (liveness === 'live' || liveness === 'running') return 'running'
  return 'done'
}

interface RawWorktreePsEntry {
  worktreeId?: string
  path?: string
  sidebarStatus?: string
  status?: string
  agents?: {
    agentType?: string | null
    state?: string | null
    mainAgent?: {
      state?: string | null
      outcome?: string | null
    } | null
  }[]
}

interface RawWorkerShowResponse {
  ok?: boolean
  result?: {
    dispatch?: {
      id?: string
      status?: string | null
      lastFailure?: string | null
      terminationReason?: string | null
    }
    worker?: {
      state?: string | null
      stage?: string | null
      lastError?: string | null
      worktreeId?: string | null
      startOptions?: {
        name?: string | null
        agent?: string | null
        launch?: {
          requested?: { agent?: string | null; model?: string | null; effort?: string | null } | null
          effective?: { agent?: string | null; model?: string | null; effort?: string | null } | null
        } | null
      } | null
    }
    projection?: {
      provider?: { id?: string | null; model?: string | null } | null
      outcome?: string | null
      stage?: { activity?: string | null; dispatch?: string | null; worker?: string | null } | null
      attention?: { categories?: string[] } | null
    } | null
    server?: {
      name?: string | null
    } | null
  }
}

function hasRichWorkerShowDetails(res: RawWorkerShowResponse['result'] | null | undefined): boolean {
  if (!res) return false
  const eff = res.worker?.startOptions?.launch?.effective
  const req = res.worker?.startOptions?.launch?.requested
  const prov = res.projection?.provider
  return Boolean(
    eff?.agent ||
      eff?.model ||
      req?.agent ||
      req?.model ||
      res.worker?.startOptions?.agent ||
      prov?.id ||
      prov?.model
  )
}

function mergeWorkerShowResults(
  base: NonNullable<RawWorkerShowResponse['result']>,
  extra: NonNullable<RawWorkerShowResponse['result']>
): NonNullable<RawWorkerShowResponse['result']> {
  return {
    ...base,
    dispatch: { ...(base.dispatch ?? {}), ...(extra.dispatch ?? {}) },
    worker: {
      ...(base.worker ?? {}),
      ...(extra.worker ?? {}),
      worktreeId: extra.worker?.worktreeId || base.worker?.worktreeId || null,
      startOptions: extra.worker?.startOptions ?? base.worker?.startOptions ?? null
    },
    projection: extra.projection ?? base.projection ?? null,
    server: base.server ?? extra.server ?? null
  }
}

function resolveWorkerState(params: {
  rawState?: string
  liveness?: string
  attention?: readonly string[]
  show?: RawWorkerShowResponse['result']
  ps?: RawWorktreePsEntry
}): FleetWorkerRow['state'] {
  const { rawState, liveness, attention, show, ps } = params
  const psSidebar = ps?.sidebarStatus?.toLowerCase()
  const psMain = ps?.agents?.[0]?.mainAgent
  const psMainOutcome = psMain?.outcome?.toLowerCase()
  const psMainState = psMain?.state?.toLowerCase()
  const psAgentState = ps?.agents?.[0]?.state?.toLowerCase()

  const showWorkerState = show?.worker?.state?.toLowerCase()
  const showDispatchStatus = show?.dispatch?.status?.toLowerCase()
  const showHasError = Boolean(show?.worker?.lastError || show?.dispatch?.lastFailure)
  const showAttention = show?.projection?.attention?.categories ?? []

  if (
    psSidebar === 'failed' ||
    psMainOutcome === 'failure' ||
    showHasError ||
    showWorkerState === 'failed' ||
    showDispatchStatus === 'failed' ||
    showAttention.includes('failure')
  ) {
    return 'failed'
  }
  if (
    psSidebar === 'permission' ||
    psAgentState === 'blocked' ||
    psAgentState === 'permission' ||
    psMainState === 'blocked'
  ) {
    return 'needs-you'
  }
  if (psSidebar === 'working' || psMainState === 'working' || psAgentState === 'working') {
    return 'running'
  }
  if (psSidebar === 'done' || psMainOutcome === 'success') {
    return 'done'
  }
  if (showWorkerState === 'succeeded' || showDispatchStatus === 'completed') {
    return 'done'
  }
  return mapWorkerState(rawState, liveness, attention)
}

function resolveActualLaunchInfo(params: {
  packAgent?: PackAgentSummary
  rec?: WorkspaceRecordEntry
  show?: RawWorkerShowResponse['result']
  ps?: RawWorktreePsEntry
}): {
  harness?: string
  model?: string
  effort?: string
  actualSource?: 'session-jsonl' | 'launch-effective' | 'workspace-config' | 'configured'
  observedSource?: string
  configuredHarness?: string
  configuredModel?: string
  configuredEffort?: string
  mismatchWarning?: string
} {
  const { packAgent, rec, show, ps } = params
  const eff = show?.worker?.startOptions?.launch?.effective
  const req = show?.worker?.startOptions?.launch?.requested
  const prov = show?.projection?.provider
  const startAgent = show?.worker?.startOptions?.agent ?? undefined
  const psAgentType = ps?.agents?.[0]?.agentType ?? undefined

  const launchHarness = eff?.agent || prov?.id || req?.agent || startAgent || psAgentType || undefined
  const launchModel = eff?.model || prov?.model || req?.model || undefined
  const launchEffort = eff?.effort || req?.effort || undefined

  const hasSessionJsonl = Boolean(rec?.observedSource?.startsWith('claude-jsonl:') && (rec.observedModel || rec.observedEffort))
  const hasLaunchEffective = Boolean(launchHarness || launchModel || launchEffort)
  const hasWorkspaceConfig = Boolean(rec?.observedSource && (rec.observedModel || rec.observedEffort))

  let harness: string | undefined
  let model: string | undefined
  let effort: string | undefined
  let actualSource: 'session-jsonl' | 'launch-effective' | 'workspace-config' | 'configured' | undefined

  if (hasSessionJsonl) {
    harness = launchHarness ?? rec?.harness ?? packAgent?.harness
    model = rec?.observedModel ?? launchModel
    effort = rec?.observedEffort ?? launchEffort
    actualSource = 'session-jsonl'
  } else if (hasLaunchEffective) {
    harness = launchHarness ?? rec?.harness
    model = launchModel ?? rec?.observedModel
    effort = launchEffort ?? rec?.observedEffort
    actualSource = 'launch-effective'
  } else if (hasWorkspaceConfig) {
    harness = psAgentType ?? rec?.harness
    model = rec?.observedModel
    effort = rec?.observedEffort
    actualSource = 'workspace-config'
  } else {
    harness = psAgentType ?? rec?.harness ?? packAgent?.harness
    model = rec?.requestedModel ?? packAgent?.model
    effort = rec?.requestedEffort ?? packAgent?.effort
    if (harness || model) {
      actualSource = 'configured'
    }
  }

  let mismatchWarning: string | undefined
  if (packAgent && actualSource && actualSource !== 'configured') {
    const harnessMismatch = Boolean(
      harness && packAgent.harness && harness.toLowerCase() !== packAgent.harness.toLowerCase()
    )
    const modelMismatch = Boolean(
      model && packAgent.model && model.toLowerCase() !== packAgent.model.toLowerCase()
    )
    if (harnessMismatch || modelMismatch) {
      const actualDesc = [harness, model].filter(Boolean).join('/')
      const expectedDesc = [packAgent.harness, packAgent.model].filter(Boolean).join('/')
      mismatchWarning = `Launched ${actualDesc} (pack expects ${expectedDesc})`
    }
  }

  return {
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(actualSource ? { actualSource } : {}),
    ...(rec?.observedSource ? { observedSource: rec.observedSource } : {}),
    ...(packAgent?.harness ? { configuredHarness: packAgent.harness } : {}),
    ...(packAgent?.model ? { configuredModel: packAgent.model } : {}),
    ...(packAgent?.effort ? { configuredEffort: packAgent.effort } : {}),
    ...(mismatchWarning ? { mismatchWarning } : {})
  }
}

function looksLikeQuotaWarning(text: string | null | undefined): boolean {
  if (!text) return false
  return /quota|usage limit|rate limit|out of credit|credit limit|weekly limit|extra usage|capacity/i.test(
    text
  )
}

const MAX_BOT_HISTORY_ITEMS = 5

const WORKER_STATE_PRIORITY: Record<FleetWorkerRow['state'], number> = {
  running: 4,
  'needs-you': 3,
  waiting: 2,
  failed: 1,
  done: 0
}

export function dedupeWorkerRows(rows: readonly FleetWorkerRow[]): FleetWorkerRow[] {
  const byKey = new Map<string, FleetWorkerRow>()
  for (const row of rows) {
    const identity = (row.workspaceId || row.worktreeName || row.id).trim().toLowerCase()
    const key = `${identity}@${row.environment.trim().toLowerCase()}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { ...row })
      continue
    }
    const nextCount = (existing.dispatchCount ?? 1) + (row.dispatchCount ?? 1)
    const curPrio = WORKER_STATE_PRIORITY[existing.state]
    const newPrio = WORKER_STATE_PRIORITY[row.state]
    const curTs = existing.settledAt ?? existing.startedAt ?? 0
    const newTs = row.settledAt ?? row.startedAt ?? 0
    const curHasModel = Boolean(existing.model || existing.harness)
    const newHasModel = Boolean(row.model || row.harness)
    const preferNew =
      newPrio > curPrio ||
      (newPrio === curPrio && (newTs > curTs || (newTs === curTs && newHasModel && !curHasModel)))
    const winner = preferNew ? row : existing
    const fallback = preferNew ? existing : row
    byKey.set(key, {
      ...winner,
      ...(winner.harness ? {} : fallback.harness ? { harness: fallback.harness } : {}),
      ...(winner.model ? {} : fallback.model ? { model: fallback.model } : {}),
      ...(winner.effort ? {} : fallback.effort ? { effort: fallback.effort } : {}),
      ...(winner.actualSource ? {} : fallback.actualSource ? { actualSource: fallback.actualSource } : {}),
      dispatchCount: nextCount
    })
  }
  return [...byKey.values()]
}

function inferBotProjectName(
  installed: InstalledOrcaBotSummary | undefined,
  specialty: string | null | undefined
): string | undefined {
  if (installed?.syncedProject) return installed.syncedProject
  if (installed?.linkedProject) return installed.linkedProject
  if (specialty) {
    const m = /Project Captain for\s+`([^`]+)`/i.exec(specialty)
    if (m?.[1]?.trim()) return m[1].trim()
  }
  return undefined
}

function startOfLocalDayMs(nowMs: number): number {
  const d = new Date(nowMs)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

interface RawBotListResponse {
  ok?: boolean
  result?: {
    bots?: {
      id: string
      name: string
      agent?: string
      paused?: boolean
      specialty?: string | null
      server?: {
        name?: string | null
        on?: string | null
      } | null
    }[]
  }
}

function resolveBotHomeEnvironment(
  bot: { server?: { name?: string | null; on?: string | null } | null },
  envList: readonly RawEnvironmentEntry[]
): string {
  const raw = (bot.server?.name || bot.server?.on || '').trim()
  if (!raw || raw.toLowerCase() === 'local') return 'local'
  const matched = envList.find((e) => e.name.toLowerCase() === raw.toLowerCase())
  return matched ? matched.name : raw
}

function resolveWorkerEnv(
  rawHost: string | null | undefined,
  ownerEnv: string,
  localHostName: string,
  envList: readonly RawEnvironmentEntry[]
): string {
  const trimmed = (rawHost ?? '').trim()
  if (!trimmed || trimmed.toLowerCase() === 'local') {
    return ownerEnv
  }
  if (trimmed.toLowerCase() === localHostName.toLowerCase()) {
    return 'local'
  }
  const matched = envList.find((e) => e.name.toLowerCase() === trimmed.toLowerCase())
  return matched ? matched.name : trimmed
}

interface RawBotItemLink {
  kind?: string
  ref?: string
  title?: string | null
  state?: string
  host?: string | null
  startedAt?: number | null
  settledAt?: number | null
  reason?: string | null
  report?: { subject?: string; body?: string | null } | null
}

interface RawBotItem {
  uid: string
  number: number
  owner?: { botId?: string; name?: string | null }
  title: string
  status: 'planned' | 'in_progress' | 'waiting' | 'needs_you' | 'done' | 'canceled'
  question?: { eventId?: string; text?: string } | null
  wait?: { text?: string; at?: number } | null
  links?: RawBotItemLink[]
  updatedAt: number
  createdAt: number
  closedAt?: number | null
}

interface RawBotItemShowResponse {
  ok?: boolean
  result?: {
    item?: RawBotItem
    events?: {
      id?: string
      kind?: string
      data?: {
        text?: string
        ask?: {
          context?: string
          questions?: {
            prompt?: string
            options?: { label?: string; detail?: string }[]
            recommended?: number
          }[]
        }
      }
    }[]
  }
}

interface RawWorkerListEntry {
  dispatchId: string
  taskId?: string
  state?: string
  liveness?: string
  terminal?: string
  terminalState?: string
  workspace?: string
  host?: string
  attention?: string[]
  asOf?: string
}

interface RawEnvironmentEntry {
  id: string
  name: string
  runtimeId?: string
}

interface RawStatusResponse {
  ok?: boolean
  result?: {
    app?: { running?: boolean; desktopWindowStatus?: string }
    runtime?: { reachable?: boolean; state?: string }
  }
}

export interface CollectFleetOptions {
  packs: readonly PackSummary[]
  agents: readonly PackAgentSummary[]
  packBots: readonly PackBotSummary[]
  installedBots: readonly InstalledOrcaBotSummary[]
  workspaces: readonly FleetWorkspaceSummary[]
  liveAgents?: readonly FleetLiveAgentSummary[]
  summaryPopoverOpen: boolean
  localHostName?: string
  nowMs?: number
  home?: string
  runOrca?: OrcaCliRunner
  checkLocalListen?: LocalListenChecker
}

export async function collectFleetSnapshot(options: CollectFleetOptions): Promise<FleetSnapshot> {
  const nowMs = options.nowMs ?? Date.now()
  const localHostName = options.localHostName ?? hostname()
  const runOrca = options.runOrca ?? runOrcaCli
  const checkListen = options.checkLocalListen ?? checkLocalOrcaListenBind
  const todayStart = startOfLocalDayMs(nowMs)

  // Parallel top-level Orca reads (short bounded timeouts so Fleet stays snappy even if a host is offline).
  const [
    botsRaw,
    workersRaw,
    envsRaw,
    localStatusRaw,
    localPsRaw,
    localListen
  ] = await Promise.all([
    runOrca(['bot', 'list', '--json'], 3500).catch(() => ''),
    runOrca(['orchestration', 'worker-list', '--include-remote', '--json'], 4000).catch(() => ''),
    runOrca(['environment', 'list', '--json'], 3000).catch(() => ''),
    runOrca(['status', '--json'], 3000).catch(() => ''),
    runOrca(['worktree', 'ps', '--json'], 3500).catch(() => ''),
    checkListen().catch(() => ({ localhostOnly: false, summary: 'local runtime' }))
  ])

  const botsParsed = parseJsonSafe<RawBotListResponse>(botsRaw)?.result?.bots ?? []
  const localWorkersList =
    parseJsonSafe<{ ok?: boolean; result?: { workers?: RawWorkerListEntry[] } }>(workersRaw)?.result
      ?.workers ?? []
  const envList =
    parseJsonSafe<{ ok?: boolean; result?: { environments?: RawEnvironmentEntry[] } }>(envsRaw)
      ?.result?.environments ?? []
  const localStatus = parseJsonSafe<RawStatusResponse>(localStatusRaw)
  const localPsList =
    parseJsonSafe<{ ok?: boolean; result?: { worktrees?: RawWorktreePsEntry[] } }>(localPsRaw)?.result
      ?.worktrees ?? []

  const botEnvById = new Map<string, string>()
  const remoteBotEnvs = new Set<string>()
  for (const bot of botsParsed) {
    const botEnv = resolveBotHomeEnvironment(bot, envList)
    botEnvById.set(bot.id, botEnv)
    if (botEnv !== 'local') remoteBotEnvs.add(botEnv)
  }

  // Index live workspaces by id, path, and lowercase worktree basename for fast joins & thread opening.
  const wsById = new Map<string, FleetWorkspaceSummary>()
  const wsByNameHost = new Map<string, FleetWorkspaceSummary>()
  for (const ws of options.workspaces) {
    wsById.set(ws.id, ws)
    const isRemote = Boolean(ws.hostId && ws.hostId !== 'local')
    const base = pathLeaf(ws.path || ws.name).toLowerCase()
    if (base) {
      wsByNameHost.set(`${isRemote ? 'remote' : 'local'}:${base}`, ws)
      if (!wsByNameHost.has(`any:${base}`)) wsByNameHost.set(`any:${base}`, ws)
    }
    if (ws.name) {
      wsByNameHost.set(`${isRemote ? 'remote' : 'local'}:${ws.name.toLowerCase()}`, ws)
      if (!wsByNameHost.has(`any:${ws.name.toLowerCase()}`)) {
        wsByNameHost.set(`any:${ws.name.toLowerCase()}`, ws)
      }
    }
  }

  // Query remote environments in parallel for health + plugin records + pack SHA drift + worktree ps + remote bot worker-lists.
  const remoteEnvNamesToCheck = [...envList]
  for (const botEnv of remoteBotEnvs) {
    if (!remoteEnvNamesToCheck.some((e) => e.name.toLowerCase() === botEnv.toLowerCase())) {
      remoteEnvNamesToCheck.push({ id: botEnv, name: botEnv })
    }
  }

  const remoteHealthResults = await Promise.all(
    remoteEnvNamesToCheck.map(async (env) => {
      const isBotHost = [...remoteBotEnvs].some((e) => e.toLowerCase() === env.name.toLowerCase())
      const [statusOut, logsOut, psOut, remoteWorkersOut] = await Promise.all([
        runOrca(['status', '--environment', env.name, '--json'], 3500).catch((err) =>
          JSON.stringify({ ok: false, error: { message: err instanceof Error ? err.message : String(err) } })
        ),
        runOrca(['plugin', 'logs', 'local.agent-packs', '--environment', env.name, '--json'], 3500).catch(
          () => ''
        ),
        runOrca(['worktree', 'ps', '--environment', env.name, '--json'], 3500).catch(() => ''),
        isBotHost
          ? runOrca(['orchestration', 'worker-list', '--include-remote', '--environment', env.name, '--json'], 4000).catch(
              () => ''
            )
          : Promise.resolve('')
      ])
      const statusParsed = parseJsonSafe<RawStatusResponse & { error?: { message?: string } }>(statusOut)
      const logsParsed = parseJsonSafe<{
        ok?: boolean
        result?: { lines?: { line?: string }[]; entries?: { line?: string }[] }
      }>(logsOut)
      const psList =
        parseJsonSafe<{ ok?: boolean; result?: { worktrees?: RawWorktreePsEntry[] } }>(psOut)?.result
          ?.worktrees ?? []
      const remoteWorkers =
        parseJsonSafe<{ ok?: boolean; result?: { workers?: RawWorkerListEntry[] } }>(remoteWorkersOut)?.result
          ?.workers ?? []
      const logLines = logsParsed?.result?.lines ?? logsParsed?.result?.entries ?? []
      const { records, packCommits } = parseRemotePluginLogs(logLines)
      return {
        env,
        reachable: Boolean(statusParsed?.ok && statusParsed.result?.runtime?.reachable !== false),
        orcaWindowOpen: statusParsed?.result?.app?.desktopWindowStatus === 'available',
        error: statusParsed?.ok === false ? statusParsed.error?.message : undefined,
        records,
        packCommits,
        psList,
        remoteWorkers
      }
    })
  )

  interface IndexedWorkerEntry {
    entry: RawWorkerListEntry
    sourceEnv: string
    resolvedEnv: string
  }

  const workersWithSource: IndexedWorkerEntry[] = []
  const workerByDispatch = new Map<string, IndexedWorkerEntry>()
  function addIndexedWorkers(entries: readonly RawWorkerListEntry[], sourceEnv: string): void {
    for (const entry of entries) {
      if (!entry.dispatchId) continue
      const resolvedEnv = resolveWorkerEnv(entry.host, sourceEnv, localHostName, envList)
      const wrapped: IndexedWorkerEntry = { entry, sourceEnv, resolvedEnv }
      const existing = workerByDispatch.get(entry.dispatchId)
      if (!existing) {
        workerByDispatch.set(entry.dispatchId, wrapped)
        workersWithSource.push(wrapped)
      } else {
        const isFreshLive =
          entry.terminalState === 'active' ||
          entry.liveness === 'live' ||
          entry.state === 'running' ||
          entry.state === 'working'
        const wasLive =
          existing.entry.terminalState === 'active' ||
          existing.entry.liveness === 'live' ||
          existing.entry.state === 'running' ||
          existing.entry.state === 'working'
        if (isFreshLive && !wasLive) {
          workerByDispatch.set(entry.dispatchId, wrapped)
          const idx = workersWithSource.findIndex((item) => item.entry.dispatchId === entry.dispatchId)
          if (idx >= 0) workersWithSource[idx] = wrapped
        }
      }
    }
  }
  addIndexedWorkers(localWorkersList, 'local')
  for (const remote of remoteHealthResults) {
    if (remote.remoteWorkers.length > 0) {
      addIndexedWorkers(remote.remoteWorkers, remote.env.name)
    }
  }

  // Index `orca worktree ps` entries across local and paired environments for real agent status & harness.
  const psByWorktreeId = new Map<string, RawWorktreePsEntry>()
  const psByHostName = new Map<string, RawWorktreePsEntry>()
  function indexPsEntries(entries: readonly RawWorktreePsEntry[], hostKey: string): void {
    for (const entry of entries) {
      if (entry.worktreeId) psByWorktreeId.set(entry.worktreeId, entry)
      const leaf = pathLeaf(entry.path).toLowerCase()
      if (leaf) {
        psByHostName.set(`${hostKey}:${leaf}`, entry)
        if (!psByHostName.has(`any:${leaf}`)) psByHostName.set(`any:${leaf}`, entry)
      }
    }
  }
  indexPsEntries(localPsList, 'local')
  for (const remote of remoteHealthResults) {
    indexPsEntries(remote.psList, remote.env.name.toLowerCase())
  }

  function lookupPs(worktreeId: string | undefined, worktreeName: string, envName: string): RawWorktreePsEntry | undefined {
    if (worktreeId) {
      const byId = psByWorktreeId.get(worktreeId)
      if (byId) return byId
    }
    const leaf = worktreeName.toLowerCase()
    const envKey = envName === 'local' ? 'local' : envName.toLowerCase()
    return psByHostName.get(`${envKey}:${leaf}`) ?? psByHostName.get(`any:${leaf}`)
  }

  // Combine local + remote plugin workspace records for real model/effort lookup.
  const localRecords = listWorkspaceRecords({ limit: 100, home: options.home })
  const recordByWsName = new Map<string, WorkspaceRecordEntry>()
  const recordByWsPath = new Map<string, WorkspaceRecordEntry>()
  for (const rec of [...localRecords, ...remoteHealthResults.flatMap((r) => r.records)]) {
    const hostKey = rec.host.toLowerCase()
    const nameKey = rec.workspaceName.toLowerCase()
    if (!recordByWsName.has(`${hostKey}:${nameKey}`)) {
      recordByWsName.set(`${hostKey}:${nameKey}`, rec)
    }
    if (!recordByWsName.has(`any:${nameKey}`)) {
      recordByWsName.set(`any:${nameKey}`, rec)
    }
    if (rec.workspacePath) {
      recordByWsPath.set(rec.workspacePath.toLowerCase(), rec)
    }
  }

  function lookupRecord(worktreeName: string, workspacePath: string | undefined, host: string): WorkspaceRecordEntry | undefined {
    if (workspacePath) {
      const byPath = recordByWsPath.get(workspacePath.toLowerCase())
      if (byPath) return byPath
    }
    const lowerName = worktreeName.toLowerCase()
    return (
      recordByWsName.get(`${host.toLowerCase()}:${lowerName}`) ??
      recordByWsName.get(`any:${lowerName}`)
    )
  }

  // Fetch items for each Orca bot in parallel.
  const botGroups: FleetBotGroup[] = []
  const quotaWarnings: FleetQuotaWarning[] = []
  const seenQuotaKeys = new Set<string>()
  const linkedDispatchIds = new Set<string>()
  const doneTodayIds = new Set<string>()
  const runningByHost = new Map<string, number>()

  function addQuotaWarning(source: string, message: string, host?: string): void {
    const key = `${source}:${message.slice(0, 60)}`
    if (seenQuotaKeys.has(key)) return
    seenQuotaKeys.add(key)
    quotaWarnings.push({ source, message: message.slice(0, 180), ...(host ? { host } : {}) })
  }

  function bumpHostRunning(host: string): void {
    const key = host.toLowerCase()
    runningByHost.set(key, (runningByHost.get(key) ?? 0) + 1)
  }

  const botDataList = await Promise.all(
    botsParsed.map(async (bot) => {
      const botEnv = botEnvById.get(bot.id) ?? 'local'
      const listArgs = ['bot', 'item', 'list', '--bot', bot.name, '--all', '--json']
      if (botEnv !== 'local') listArgs.push('--environment', botEnv)
      const itemsOut = await runOrca(listArgs, 4000).catch(() => '')
      const itemsParsed =
        parseJsonSafe<{ ok?: boolean; result?: { items?: RawBotItem[] } }>(itemsOut)?.result?.items ?? []

      // Enrich any `needs_you` item via `orca bot item show` to get exact ask options.
      const askDetailsByNumber = new Map<number, FleetGateQuestion>()
      await Promise.all(
        itemsParsed
          .filter((it) => it.status === 'needs_you')
          .map(async (it) => {
            const showArgs = ['bot', 'item', 'show', String(it.number), '--json']
            if (botEnv !== 'local') showArgs.push('--environment', botEnv)
            const showOut = await runOrca(showArgs, 3500).catch(() => '')
            const showParsed = parseJsonSafe<RawBotItemShowResponse>(showOut)
            const events = showParsed?.result?.events ?? []
            const targetEvent =
              (it.question?.eventId ? events.find((e) => e.id === it.question?.eventId) : undefined) ??
              [...events].reverse().find((e) => e.data?.ask?.questions?.length)
            const ask = targetEvent?.data?.ask
            const firstQ = ask?.questions?.[0]
            const optionsList: FleetGateOption[] = (firstQ?.options ?? [])
              .filter((o): o is { label: string; detail?: string } => Boolean(o?.label))
              .map((o, idx) => ({
                label: o.label,
                ...(o.detail ? { detail: o.detail } : {}),
                ...(firstQ?.recommended === idx ? { recommended: true } : {})
              }))
            const promptText =
              firstQ?.prompt || it.question?.text || targetEvent?.data?.text || it.title
            askDetailsByNumber.set(it.number, {
              source: 'bot-item',
              itemNumber: it.number,
              botName: bot.name,
              environment: botEnv,
              prompt: promptText,
              ...(ask?.context ? { context: ask.context } : {}),
              options: optionsList
            })
          })
      )
      return { bot, botEnv, items: itemsParsed, askDetailsByNumber }
    })
  )

  // Pre-collect all linked dispatch IDs across every bot before rendering unlinked workers
  // so one bot's linked worker is never misclassified as an unlinked worker under an earlier bot.
  for (const { items } of botDataList) {
    for (const item of items) {
      for (const link of item.links ?? []) {
        if (link.kind === 'dispatch' && link.ref) {
          linkedDispatchIds.add(link.ref)
        }
      }
    }
  }

  // Gather visible dispatch IDs (active/recent/open) to fetch actual launched harness/model/effort via `worker-show`.
  const dispatchesToInspect = new Map<string, { primaryEnv: string; fallbackEnv?: string }>()
  for (const { botEnv, items } of botDataList) {
    for (const item of items) {
      const isClosed = item.status === 'done' || item.status === 'canceled'
      const closedToday = Boolean(item.closedAt && item.closedAt >= todayStart)
      const hasLiveDispatch = (item.links ?? []).some(
        (l) => l.kind === 'dispatch' && (l.state === 'working' || l.state === 'unknown')
      )
      if (isClosed && !closedToday && !hasLiveDispatch) continue
      for (const link of item.links ?? []) {
        if (link.kind !== 'dispatch' || !link.ref) continue
        const liveW = workerByDispatch.get(link.ref)
        const envName = link.host
          ? resolveWorkerEnv(link.host, botEnv, localHostName, envList)
          : (liveW?.resolvedEnv ?? botEnv)
        if (dispatchesToInspect.size < 24 && !dispatchesToInspect.has(link.ref)) {
          dispatchesToInspect.set(link.ref, {
            primaryEnv: envName,
            ...(botEnv !== envName ? { fallbackEnv: botEnv } : {})
          })
        }
      }
    }
  }
  for (const { entry: w, sourceEnv, resolvedEnv } of workersWithSource) {
    if (!w.dispatchId || dispatchesToInspect.has(w.dispatchId) || dispatchesToInspect.size >= 24) continue
    const isRetainedOrActive =
      w.terminalState === 'active' ||
      w.terminalState === 'retained' ||
      w.liveness === 'live' ||
      w.state === 'running' ||
      w.state === 'working'
    if (isRetainedOrActive) {
      dispatchesToInspect.set(w.dispatchId, {
        primaryEnv: resolvedEnv,
        ...(sourceEnv !== resolvedEnv ? { fallbackEnv: sourceEnv } : {})
      })
    }
  }

  const workerShowByDispatch = new Map<string, NonNullable<RawWorkerShowResponse['result']>>()
  await Promise.all(
    [...dispatchesToInspect.entries()].map(async ([dispatchId, target]) => {
      const tryShow = async (envName: string): Promise<RawWorkerShowResponse['result'] | null> => {
        const cliArgs = ['orchestration', 'worker-show', '--dispatch', dispatchId, '--json', '--full']
        if (envName && envName !== 'local') {
          cliArgs.push('--environment', envName)
        }
        const out = await runOrca(cliArgs, 3000).catch(() => '')
        const parsed = parseJsonSafe<RawWorkerShowResponse>(out)
        return parsed?.ok !== false && parsed?.result ? parsed.result : null
      }
      let best = await tryShow(target.primaryEnv)
      const triedEnvs = new Set<string>([target.primaryEnv.toLowerCase()])
      if (!hasRichWorkerShowDetails(best) && target.fallbackEnv && !triedEnvs.has(target.fallbackEnv.toLowerCase())) {
        triedEnvs.add(target.fallbackEnv.toLowerCase())
        const fallbackRes = await tryShow(target.fallbackEnv)
        if (fallbackRes) {
          best = best ? mergeWorkerShowResults(best, fallbackRes) : fallbackRes
        }
      }
      if (!hasRichWorkerShowDetails(best) && best?.server?.name) {
        const serverEnv = resolveWorkerEnv(best.server.name, 'local', localHostName, envList)
        const isKnownEnv =
          serverEnv === 'local' ||
          envList.some((e) => e.name.toLowerCase() === serverEnv.toLowerCase())
        if (isKnownEnv && !triedEnvs.has(serverEnv.toLowerCase())) {
          const serverRes = await tryShow(serverEnv)
          if (serverRes) {
            best = mergeWorkerShowResults(best, serverRes)
          }
        }
      }
      if (best) {
        workerShowByDispatch.set(dispatchId, best)
      }
    })
  )

  const attachedUnlinkedEnvs = new Set<string>()
  for (const { bot, botEnv, items, askDetailsByNumber } of botDataList) {
    const botHostDisplay = botEnv === 'local' ? localHostName : botEnv
    const installed = options.installedBots.find(
      (ib) => ib.id === bot.id || ib.name.toLowerCase() === bot.name.toLowerCase()
    )
    const packBot = installed?.syncedBotSlug
      ? options.packBots.find((pb) => pb.slug === installed.syncedBotSlug)
      : options.packBots[0]
    const maxParallel = packBot?.maxParallelWorkers ?? 15

    const itemGroups: FleetItemGroup[] = []
    let botActiveWorkers = 0

    for (const item of items) {
      const isClosed = item.status === 'done' || item.status === 'canceled'
      const closedToday = Boolean(item.closedAt && item.closedAt >= todayStart)
      // Show active items + items completed today (keep sidebar focused without burying active work).
      const hasLiveDispatch = (item.links ?? []).some(
        (l) => l.kind === 'dispatch' && (l.state === 'working' || l.state === 'unknown')
      )
      if (isClosed && !closedToday && !hasLiveDispatch) continue
      const hasDispatchLinks = (item.links ?? []).some((l) => l.kind === 'dispatch')
      if (isClosed && closedToday && !hasDispatchLinks) {
        doneTodayIds.add(`item:${item.uid}`)
      }

      if (item.wait?.text && looksLikeQuotaWarning(item.wait.text)) {
        addQuotaWarning(`${bot.name} #${item.number}`, item.wait.text, botHostDisplay)
      }
      if (item.question?.text && looksLikeQuotaWarning(item.question.text)) {
        addQuotaWarning(`${bot.name} #${item.number}`, item.question.text, botHostDisplay)
      }

      const itemWorkers: FleetWorkerRow[] = []
      for (const link of item.links ?? []) {
        if (link.kind !== 'dispatch' || !link.ref) continue
        const indexedW = workerByDispatch.get(link.ref)
        const liveW = indexedW?.entry
        const show = workerShowByDispatch.get(link.ref)
        const envName = link.host
          ? resolveWorkerEnv(link.host, botEnv, localHostName, envList)
          : (indexedW?.resolvedEnv ?? botEnv)
        const hostDisplay = envName === 'local' ? localHostName : envName
        const showWorktreeId = show?.worker?.worktreeId ?? undefined
        const showWorktreeName = show?.worker?.startOptions?.name ?? undefined
        const worktreeName =
          showWorktreeName || inferWorktreeNameFromTitle(link.title, liveW?.workspace ?? showWorktreeId)
        const rawWsId = liveW?.workspace ?? showWorktreeId
        const wsPath = rawWsId?.includes('::')
          ? rawWsId.slice(rawWsId.indexOf('::') + 2)
          : undefined
        const matchedWs =
          (rawWsId ? wsById.get(rawWsId) : undefined) ??
          wsByNameHost.get(`${envName === 'local' ? 'local' : 'remote'}:${worktreeName.toLowerCase()}`) ??
          wsByNameHost.get(`any:${worktreeName.toLowerCase()}`)
        const psEntry = lookupPs(matchedWs?.id ?? rawWsId, worktreeName, envName)

        // Hide released historical workers from closed items unless settled today or still open/retained.
        const isRetainedOrActive =
          liveW?.terminalState === 'active' ||
          liveW?.terminalState === 'retained' ||
          Boolean(matchedWs) ||
          Boolean(psEntry)
        const settledToday = Boolean(link.settledAt && link.settledAt >= todayStart)
        const state = resolveWorkerState({
          rawState: liveW?.state ?? link.state,
          liveness: liveW?.liveness,
          attention: liveW?.attention,
          show,
          ps: psEntry
        })
        if (state === 'done' && !isRetainedOrActive && !settledToday && isClosed) {
          continue
        }

        const inferredAgent = inferAgentSlugFromName(worktreeName, options.agents)
        const rec = lookupRecord(worktreeName, matchedWs?.path ?? wsPath, hostDisplay)
        const agentSlug = rec?.agentSlug ?? inferredAgent.slug
        const packAgentMatch = options.agents.find((a) => a.slug === agentSlug)
        const agentName =
          packAgentMatch?.name ??
          (rec?.agentName && rec.agentName !== rec.agentSlug ? rec.agentName : undefined) ??
          inferredAgent.name

        const actual = resolveActualLaunchInfo({
          packAgent: packAgentMatch,
          rec,
          show,
          ps: psEntry
        })

        if (state === 'done' && settledToday) {
          doneTodayIds.add(`dispatch:${link.ref}`)
        }
        const failReason = link.reason ?? show?.worker?.lastError ?? show?.dispatch?.lastFailure ?? undefined
        if (failReason && looksLikeQuotaWarning(failReason)) {
          addQuotaWarning(`${agentName} (${worktreeName})`, failReason, hostDisplay)
        }

        itemWorkers.push({
          id: link.ref,
          dispatchId: link.ref,
          agentSlug,
          agentName,
          ...(actual.harness ? { harness: actual.harness } : {}),
          worktreeName,
          ...(matchedWs?.id || rawWsId ? { workspaceId: matchedWs?.id ?? rawWsId } : {}),
          ...(matchedWs?.path || wsPath ? { workspacePath: matchedWs?.path ?? wsPath } : {}),
          ...(liveW?.terminal ? { terminalId: liveW.terminal } : {}),
          host: hostDisplay,
          environment: envName,
          state,
          ...(link.startedAt ? { startedAt: link.startedAt } : {}),
          ...(link.settledAt ? { settledAt: link.settledAt } : {}),
          ...(actual.model ? { model: actual.model } : {}),
          ...(actual.effort ? { effort: actual.effort } : {}),
          ...(actual.observedSource ? { observedSource: actual.observedSource } : {}),
          ...(actual.actualSource ? { actualSource: actual.actualSource } : {}),
          ...(actual.configuredHarness ? { configuredHarness: actual.configuredHarness } : {}),
          ...(actual.configuredModel ? { configuredModel: actual.configuredModel } : {}),
          ...(actual.configuredEffort ? { configuredEffort: actual.configuredEffort } : {}),
          ...(actual.mismatchWarning ? { mismatchWarning: actual.mismatchWarning } : {}),
          ...(failReason ? { note: failReason } : {})
        })
      }

      const dedupedItemWorkers = dedupeWorkerRows(itemWorkers)
      for (const w of dedupedItemWorkers) {
        if (w.state === 'running') {
          botActiveWorkers += 1
          bumpHostRunning(w.host)
        }
      }

      const gate = askDetailsByNumber.get(item.number)
      if (gate && !gate.threadWorkspaceId && dedupedItemWorkers[0]?.workspaceId) {
        gate.threadWorkspaceId = dedupedItemWorkers[0].workspaceId
        gate.threadTerminalId = dedupedItemWorkers[0].terminalId
      }

      itemGroups.push({
        uid: item.uid,
        number: item.number,
        title: item.title,
        status: item.status,
        environment: botEnv,
        botName: bot.name,
        ...(item.wait?.text ? { waitNote: item.wait.text } : {}),
        ...(gate ? { gate } : {}),
        workers: dedupedItemWorkers,
        updatedAt: item.updatedAt,
        ...(item.closedAt ? { closedAt: item.closedAt } : {})
      })
    }

    // Include active/retained unlinked workers for this bot's home environment once per host.
    const unlinkedWorkersRaw: FleetWorkerRow[] = []
    if (!attachedUnlinkedEnvs.has(botEnv.toLowerCase())) {
      for (const { entry: w, sourceEnv, resolvedEnv } of workersWithSource) {
        if (sourceEnv.toLowerCase() !== botEnv.toLowerCase()) continue
        if (linkedDispatchIds.has(w.dispatchId)) continue
        const isLive =
          w.terminalState === 'active' ||
          w.liveness === 'live' ||
          w.state === 'running' ||
          w.state === 'working'
        const isRetained = w.terminalState === 'retained'
        if (!isLive && !isRetained) continue
        const show = workerShowByDispatch.get(w.dispatchId)
        const envName = resolvedEnv
        const hostDisplay = envName === 'local' ? localHostName : envName
        const rawWsId = w.workspace ?? show?.worker?.worktreeId ?? undefined
        const worktreeName =
          show?.worker?.startOptions?.name || inferWorktreeNameFromTitle(null, rawWsId)
        const wsPath = rawWsId?.includes('::')
          ? rawWsId.slice(rawWsId.indexOf('::') + 2)
          : undefined
        const matchedWs =
          (rawWsId ? wsById.get(rawWsId) : undefined) ??
          wsByNameHost.get(`${envName === 'local' ? 'local' : 'remote'}:${worktreeName.toLowerCase()}`) ??
          wsByNameHost.get(`any:${worktreeName.toLowerCase()}`)
        const psEntry = lookupPs(matchedWs?.id ?? rawWsId, worktreeName, envName)
        // Skip exited prior-owner retained dispatches whose worktree has already been removed.
        if (!isLive && w.liveness === 'exited' && !matchedWs && !psEntry) continue
        const inferredAgent = inferAgentSlugFromName(worktreeName, options.agents)
        const rec = lookupRecord(worktreeName, matchedWs?.path ?? wsPath, hostDisplay)
        const agentSlug = rec?.agentSlug ?? inferredAgent.slug
        const packAgentMatch = options.agents.find((a) => a.slug === agentSlug)
        const agentName =
          packAgentMatch?.name ??
          (rec?.agentName && rec.agentName !== rec.agentSlug ? rec.agentName : undefined) ??
          inferredAgent.name
        const actual = resolveActualLaunchInfo({
          packAgent: packAgentMatch,
          rec,
          show,
          ps: psEntry
        })
        const state = resolveWorkerState({
          rawState: w.state,
          liveness: w.liveness,
          attention: w.attention,
          show,
          ps: psEntry
        })
        unlinkedWorkersRaw.push({
          id: w.dispatchId,
          dispatchId: w.dispatchId,
          agentSlug,
          agentName,
          ...(actual.harness ? { harness: actual.harness } : {}),
          worktreeName,
          ...(matchedWs?.id || rawWsId ? { workspaceId: matchedWs?.id ?? rawWsId } : {}),
          ...(matchedWs?.path || wsPath ? { workspacePath: matchedWs?.path ?? wsPath } : {}),
          ...(w.terminal ? { terminalId: w.terminal } : {}),
          host: hostDisplay,
          environment: envName,
          state,
          ...(actual.model ? { model: actual.model } : {}),
          ...(actual.effort ? { effort: actual.effort } : {}),
          ...(actual.observedSource ? { observedSource: actual.observedSource } : {}),
          ...(actual.actualSource ? { actualSource: actual.actualSource } : {}),
          ...(actual.configuredHarness ? { configuredHarness: actual.configuredHarness } : {}),
          ...(actual.configuredModel ? { configuredModel: actual.configuredModel } : {}),
          ...(actual.configuredEffort ? { configuredEffort: actual.configuredEffort } : {}),
          ...(actual.mismatchWarning ? { mismatchWarning: actual.mismatchWarning } : {})
        })
      }
      if (unlinkedWorkersRaw.length > 0) {
        attachedUnlinkedEnvs.add(botEnv.toLowerCase())
      }
    }

    const unlinkedWorkers = dedupeWorkerRows(unlinkedWorkersRaw)
    for (const w of unlinkedWorkers) {
      if (w.state === 'running') {
        botActiveWorkers += 1
        bumpHostRunning(w.host)
      }
    }

    if (unlinkedWorkers.length > 0) {
      itemGroups.push({
        uid: `direct:${bot.id}`,
        title: 'Direct orchestration workers',
        status: unlinkedWorkers.some((w) => w.state === 'running') ? 'in_progress' : 'done',
        environment: botEnv,
        botName: bot.name,
        workers: unlinkedWorkers,
        updatedAt: nowMs
      })
    }

    // Sort active items first; cap historical (done/canceled) items to the most recent 5 per bot.
    const order: Record<FleetItemGroup['status'], number> = {
      needs_you: 0,
      in_progress: 1,
      waiting: 2,
      planned: 3,
      done: 4,
      canceled: 5
    }
    const activeItems = itemGroups
      .filter((it) => it.status !== 'done' && it.status !== 'canceled')
      .sort((a, b) => order[a.status] - order[b.status] || b.updatedAt - a.updatedAt)
    const historyItems = itemGroups
      .filter((it) => it.status === 'done' || it.status === 'canceled')
      .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt))
      .slice(0, MAX_BOT_HISTORY_ITEMS)
    const combinedItems = [...activeItems, ...historyItems]

    let botRunning = 0
    let botNeedsYou = 0
    let botWaiting = 0
    let botFailed = 0
    for (const item of activeItems) {
      if (item.status === 'needs_you') botNeedsYou += 1
      else if (item.status === 'waiting') botWaiting += 1
      for (const w of item.workers) {
        if (w.state === 'running') botRunning += 1
        else if (w.state === 'failed') botFailed += 1
        else if (w.state === 'needs-you' && item.status !== 'needs_you') botNeedsYou += 1
        else if (w.state === 'waiting' && item.status !== 'waiting') botWaiting += 1
      }
    }

    const projectName = inferBotProjectName(installed, bot.specialty)
    botGroups.push({
      botId: bot.id,
      botName: bot.name,
      ...(projectName ? { projectName } : {}),
      host: botHostDisplay,
      environment: botEnv,
      activeWorkers: botActiveWorkers,
      maxParallelWorkers: maxParallel,
      counts: {
        running: botRunning,
        waiting: botWaiting,
        needsYou: botNeedsYou,
        failed: botFailed
      },
      items: combinedItems
    })
  }

  // Host health + pack drift across local and paired hosts.
  const primaryPack = options.packs[0]
  const defaultMaxSlots = options.packBots[0]?.maxParallelWorkers ?? 15
  const hosts: FleetHostHealth[] = [
    {
      id: 'local',
      name: localHostName,
      isLocal: true,
      reachable: localStatus?.ok !== false,
      orcaWindowOpen: localStatus?.result?.app?.desktopWindowStatus === 'available',
      runningWorkers: runningByHost.get(localHostName.toLowerCase()) ?? 0,
      maxSlots: defaultMaxSlots,
      localhostOnlyWarning: localListen.localhostOnly,
      listenSummary: localListen.summary,
      ...(primaryPack?.commitSha ? { packCommitSha: primaryPack.commitSha } : {})
    }
  ]

  const packDrifts: FleetPackDrift[] = []
  for (const remote of remoteHealthResults) {
    const remotePrimarySha = primaryPack ? remote.packCommits.get(primaryPack.slug) : undefined
    hosts.push({
      id: remote.env.name,
      name: remote.env.name,
      isLocal: false,
      reachable: remote.reachable,
      orcaWindowOpen: remote.orcaWindowOpen,
      runningWorkers: runningByHost.get(remote.env.name.toLowerCase()) ?? 0,
      maxSlots: defaultMaxSlots,
      ...(remotePrimarySha ? { packCommitSha: remotePrimarySha } : {}),
      ...(remote.error ? { error: remote.error } : {})
    })
    for (const pack of options.packs) {
      const remoteSha = remote.packCommits.get(pack.slug)
      const localSha = pack.commitSha
      if (localSha || remoteSha) {
        packDrifts.push({
          packSlug: pack.slug,
          ...(localSha ? { localSha } : {}),
          ...(remoteSha ? { remoteSha } : {}),
          remoteHost: remote.env.name,
          drifted: Boolean(localSha && remoteSha && localSha !== remoteSha)
        })
      }
    }
  }

  // Aggregate top-level counts across active (non-closed) bot work so historical closed items never stick Failed > 0.
  let running = 0
  let needsYou = 0
  let waiting = 0
  let failed = 0
  for (const bot of botGroups) {
    if (bot.counts) {
      running += bot.counts.running
      needsYou += bot.counts.needsYou
      waiting += bot.counts.waiting
      failed += bot.counts.failed
    } else {
      for (const item of bot.items) {
        if (item.status === 'done' || item.status === 'canceled') continue
        if (item.status === 'needs_you') needsYou += 1
        else if (item.status === 'waiting') waiting += 1
        for (const w of item.workers) {
          if (w.state === 'running') running += 1
          else if (w.state === 'failed') failed += 1
          else if (w.state === 'needs-you' && item.status !== 'needs_you') needsYou += 1
          else if (w.state === 'waiting' && item.status !== 'waiting') waiting += 1
        }
      }
    }
  }

  const counts: FleetCounts = {
    running,
    needsYou,
    waiting,
    failed,
    doneToday: doneTodayIds.size
  }

  return {
    updatedAt: nowMs,
    counts,
    bots: botGroups,
    hosts,
    quotaWarnings,
    packDrifts,
    summaryPopoverOpen: options.summaryPopoverOpen
  }
}

export function formatFleetStatusBar(snapshot: FleetSnapshot): {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
} {
  const { running, needsYou, waiting, failed } = snapshot.counts
  const parts: string[] = [`● ${running}`]
  if (failed > 0) parts.push(`${failed} failed`)
  if (needsYou > 0) parts.push(`${needsYou} need you`)
  if (waiting > 0) parts.push(`${waiting} waiting`)

  const hostDown = snapshot.hosts.find((h) => !h.reachable || h.localhostOnlyWarning)
  const drift = snapshot.packDrifts.find((d) => d.drifted)
  if (hostDown) {
    parts.push(hostDown.localhostOnlyWarning ? 'localhost only' : `${hostDown.name} offline`)
  } else if (drift) {
    parts.push('pack drift')
  }

  let text = parts.join(' · ')
  if (text.length > 64) text = text.slice(0, 61) + '…'

  const tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' =
    failed > 0 || needsYou > 0 || Boolean(hostDown)
      ? 'danger'
      : waiting > 0 || snapshot.quotaWarnings.length > 0 || Boolean(drift)
        ? 'warning'
        : running > 0
          ? 'accent'
          : 'neutral'

  const hostNotes = snapshot.hosts
    .map((h) => {
      const flag = !h.reachable
        ? 'offline'
        : h.localhostOnlyWarning
          ? 'localhost-only'
          : !h.orcaWindowOpen
            ? 'window closed'
            : `${h.runningWorkers}/${h.maxSlots}`
      return `${h.name}: ${flag}`
    })
    .join(' | ')
  const rawTooltip = `Fleet: ${running} running, ${failed} failed, ${needsYou} need you, ${waiting} waiting · ${hostNotes} · Click for summary`
  const tooltip = rawTooltip.length > 256 ? rawTooltip.slice(0, 253) + '…' : rawTooltip

  return { text, tone, tooltip }
}

export async function openFleetWorkerThread(args: {
  req: OpenThreadRequest
  workspaces: readonly FleetWorkspaceSummary[]
  focusTerminal?: (terminalId: string) => Promise<{ focused: boolean }>
  openWorkspace?: (workspaceId: string) => Promise<{ opened: boolean }>
  runOrca?: OrcaCliRunner
}): Promise<OpenThreadResponse> {
  const { req, workspaces, focusTerminal, openWorkspace } = args
  const runOrca = args.runOrca ?? runOrcaCli

  // 1. Direct terminal focus when available and local.
  if (req.terminalId && (!req.environment || req.environment === 'local') && focusTerminal) {
    try {
      const res = await focusTerminal(req.terminalId)
      if (res.focused) {
        return {
          opened: true,
          method: 'terminal.focus',
          message: `Focused thread terminal ${req.terminalId}.`
        }
      }
    } catch {
      // Fall through to workspace.open.
    }
  }

  // 2. Resolve workspaceId across local and paired environments (`workspace.list` includes remote worktrees).
  let targetWorkspaceId = req.workspaceId
  if (!targetWorkspaceId && req.worktreeName) {
    const needle = req.worktreeName.toLowerCase()
    const wantsRemote = Boolean(req.environment && req.environment !== 'local')
    const matched =
      workspaces.find(
        (ws) =>
          Boolean(ws.hostId && ws.hostId !== 'local') === wantsRemote &&
          (ws.name.toLowerCase() === needle ||
            pathLeaf(ws.path).toLowerCase() === needle ||
            pathLeaf(ws.branch).toLowerCase() === needle)
      ) ??
      workspaces.find(
        (ws) =>
          ws.name.toLowerCase() === needle ||
          pathLeaf(ws.path).toLowerCase() === needle ||
          pathLeaf(ws.branch).toLowerCase() === needle
      )
    if (matched) targetWorkspaceId = matched.id
  }

  if (targetWorkspaceId && openWorkspace) {
    try {
      await openWorkspace(targetWorkspaceId)
      return {
        opened: true,
        method: 'workspace.open',
        message: `Opened thread ${req.worktreeName ?? targetWorkspaceId}.`
      }
    } catch {
      // Fall through to CLI activate.
    }
  }

  // 3. Fallback: `orca worktree activate` (works for local and optional paired environments).
  const selector = targetWorkspaceId
    ? targetWorkspaceId.startsWith('folder:')
      ? targetWorkspaceId
      : `id:${targetWorkspaceId}`
    : req.worktreeName
      ? `name:${req.worktreeName}`
      : null

  if (selector) {
    const cliArgs = ['worktree', 'activate', '--worktree', selector, '--json']
    if (req.environment && req.environment !== 'local') {
      cliArgs.push('--environment', req.environment)
    }
    try {
      const out = await runOrca(cliArgs, 5000)
      const parsed = parseJsonSafe<{ ok?: boolean; error?: { message?: string } }>(out)
      if (parsed?.ok !== false) {
        return {
          opened: true,
          method: 'worktree.activate',
          message: `Activated worktree ${req.worktreeName ?? selector}.`
        }
      }
    } catch {
      // Fall through to error.
    }
  }

  return {
    opened: false,
    method: 'none',
    message: `Could not locate open thread for ${req.worktreeName ?? req.workspaceId ?? 'worker'}.`
  }
}

export async function resolveFleetGate(args: {
  req: AnswerGateRequest
  runOrca?: OrcaCliRunner
}): Promise<{ resolved: boolean; message: string }> {
  const { req } = args
  const runOrca = args.runOrca ?? runOrcaCli
  const answer = req.answer.trim()
  if (!answer) {
    throw new Error('Answer text is required.')
  }

  if (req.source === 'orchestration-gate' && req.gateId) {
    const cliArgs = ['orchestration', 'gate-resolve', '--id', req.gateId, '--resolution', answer, '--json']
    if (req.environment && req.environment !== 'local') {
      cliArgs.push('--environment', req.environment)
    }
    const out = await runOrca(cliArgs, 6000)
    const parsed = parseJsonSafe<{ ok?: boolean; error?: { message?: string } }>(out)
    if (parsed && parsed.ok === false) {
      throw new Error(parsed.error?.message || `Failed to resolve gate ${req.gateId}`)
    }
    return { resolved: true, message: `Resolved gate ${req.gateId} with "${answer}".` }
  }

  if (req.source === 'bot-item' && typeof req.itemNumber === 'number') {
    const cliArgs = ['bot', 'item', 'comment', String(req.itemNumber), '--text', answer, '--json']
    if (req.environment && req.environment !== 'local') {
      cliArgs.push('--environment', req.environment)
    }
    const out = await runOrca(cliArgs, 6000)
    const parsed = parseJsonSafe<{ ok?: boolean; error?: { message?: string } }>(out)
    if (!parsed || parsed.ok !== false) {
      return { resolved: true, message: `Answered item #${req.itemNumber}: "${answer}".` }
    }
    // Outside a bot chat (e.g. plugin worker), Orca restricts `bot item comment` to bots;
    // deliver the owner's decision directly to the bot's orchestration inbox so the bot updates the item.
    if (req.botName && /Only a bot writes items|from one of its own chats/i.test(parsed.error?.message ?? '')) {
      const termListArgs = ['terminal', 'list', '--json']
      if (req.environment && req.environment !== 'local') {
        termListArgs.push('--environment', req.environment)
      }
      const termListOut = await runOrca(termListArgs, 3500).catch(() => '')
      const termParsed = parseJsonSafe<{ result?: { terminals?: { handle?: string }[] } }>(termListOut)
      const senderHandle = termParsed?.result?.terminals?.[0]?.handle ?? 'plugin:local.agent-packs'
      const sendArgs = [
        'orchestration',
        'send',
        '--from',
        senderHandle,
        '--to',
        `bot:${req.botName}`,
        '--type',
        'handoff',
        '--subject',
        `Owner answer for item #${req.itemNumber}`,
        '--body',
        `Owner answered Needs-you item #${req.itemNumber} from the Fleet panel: "${answer}". Please record this answer on item #${req.itemNumber} and proceed accordingly.`,
        '--json'
      ]
      if (req.environment && req.environment !== 'local') {
        sendArgs.push('--environment', req.environment)
      }
      const sendOut = await runOrca(sendArgs, 6000)
      const sendParsed = parseJsonSafe<{ ok?: boolean; error?: { message?: string } }>(sendOut)
      if (!sendParsed || sendParsed.ok !== false) {
        return {
          resolved: true,
          message: `Delivered answer "${answer}" to ${req.botName} for item #${req.itemNumber}.`
        }
      }
    }
    throw new Error(parsed.error?.message || `Failed to answer item #${req.itemNumber}`)
  }

  throw new Error('Missing gateId or itemNumber to resolve.')
}
