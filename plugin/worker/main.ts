import { execFile } from 'node:child_process'
import { existsSync, rmSync, watch, type FSWatcher } from 'node:fs'
import { hostname } from 'node:os'
import { basename, delimiter } from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AgentCollisionInfo,
  FleetSnapshot,
  InstalledOrcaBotSummary,
  OrcaProjectSummary,
  PackAgentSummary,
  PackBotSummary,
  PackSummary,
  PacksSnapshot,
  PendingCaptainSetup
} from '../src/protocol'
import { agyShimDir, ensureAgyShim, hasAgyShimInstalled } from './agy-shim'
import { hasStandbyBanner } from './bot-backup'
import { createBackupService } from './backup-service'
import { createQuestionEscalator } from './question-escalation'
import {
  appendBotIntentResult,
  ensureBotCli,
  matchInstalledBotForIntent,
  readBotIntentResults,
  readPendingBotIntents,
  registerPendingBotIntent,
  removePendingBotIntent,
  toPendingCaptainSetup,
  writePackStatusIndex,
  type PendingBotIntent
} from './bot-intent'
import {
  collectFleetSnapshot,
  formatFleetStatusBar,
  openFleetWorkerThread,
  resolveFleetGate,
  type FleetWorkspaceSummary
} from './fleet-collector'
import {
  botForAgent,
  botTemplateFingerprint,
  findInstalledPackBot,
  findMatchingInstalledBot,
  findReachablePackBot,
  listInstalledOrcaBots,
  orcaBotsRoots,
  PACK_BOT_SLUG,
  readBotSyncFingerprint,
  runOrcaCli,
  suggestedProjectBotName,
  syncBotAutomations,
  syncPackBotToHome,
  type ReachableOrcaBot
} from './bot-sync'
import { harnessesCompatible, slugify, validatePackDir, type LoadedPack, type PackAgent, type PackBot } from './pack-parser'
import {
  detectPackSourceKind,
  expandLocalPackPath,
  localPackDir,
  normalizePackGitUrl,
  packSlugFromUrl,
  parsePackUrls,
  readPackHeadInfo,
  syncPackSource,
  type PackSourceKind
} from './pack-sync'
import {
  isStarterPackUrl,
  resolveStarterPackDir,
  scaffoldNewPack,
  STARTER_PACK_SLUG,
  STARTER_PACK_URL
} from './starter-pack'
import {
  applyUpstreamUpdates,
  checkUpstreamUpdates,
  clearPendingBotProjectLinks,
  detectPackWriteAccess,
  makePackMine,
  queuePendingBotProjectLink,
  readPackMeta,
  retryPendingBotProjectLinks,
  savePackMeta,
  skipUpstreamUpdates
} from './pack-upstream'
import {
  listPendingOverrides,
  loadPackWithOverrides,
  removeLocalAgentOverride,
  removeLocalBotOverride,
  retryPendingOverrides,
  saveAgentToPack,
  saveBotToPack,
  saveSkillToPack
} from './pack-writer'
import { buildPackLaunchCommand } from './shell-builder'
import { renameWorktreeAgentChats } from './worker-naming'
import { provisionWorkspaceForAgent, type ProvisionResult } from './workspace-provisioner'
import {
  formatWorkspaceRecordLogLine,
  listWorkspaceRecords,
  recordWorkspaceEntry
} from './workspace-records'

const execFileAsync = promisify(execFile)
const PERIODIC_SYNC_INTERVAL_MS = 45_000
const SYNC_WATCHDOG_MS = 90_000
const SETTINGS_READ_TIMEOUT_MS = 5_000
const FLEET_SAFETY_REFRESH_MS = 60_000
const FLEET_EVENT_DEBOUNCE_MS = 600
const BOT_BACKUP_INTERVAL_MS = 10 * 60_000
const BOT_BACKUP_STARTUP_DELAY_MS = 20_000
const WRITE_ACCESS_CACHE_MS = 10 * 60_000
const QUESTION_SCAN_INTERVAL_MS = 10_000

let activePeriodicTimer: ReturnType<typeof setInterval> | null = null
let activeFleetTimer: ReturnType<typeof setInterval> | null = null
let activeFleetDebounce: ReturnType<typeof setTimeout> | null = null
let activeCaptainWatchTimer: ReturnType<typeof setInterval> | null = null
let activeBackupTimer: ReturnType<typeof setInterval> | null = null
let activeQuestionTimer: ReturnType<typeof setInterval> | null = null
let activeQuestionEscalator: { dispose: () => void } | null = null
let activeBotsFsWatchers: FSWatcher[] = []
let activeDisposer: (() => void) | null = null

interface WorkspaceRecord {
  id: string
  name: string
  branch: string
  path: string
  hostId: string | null
}

interface PendingCreate {
  name: string
  branch?: string
  projectId: string
  ts: number
}

interface PendingLaunch {
  workspaceId: string
  harness: string
  agent: PackAgent
  expiresAt: number
}

interface TerminalAgentBinding {
  agent: PackAgent
  prompted: boolean
  launchedAt: number
}

export function matchAgentByLabel(
  label: string | null | undefined,
  agents: readonly PackAgent[],
  harness?: string
): PackAgent | null {
  if (!label) return null
  const normalized = label.trim().toLowerCase()
  if (!normalized) return null

  // Check whole label and the last path segment (e.g. "feat/doug-auth" -> "doug-auth").
  const segments = [normalized]
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash >= 0 && lastSlash + 1 < normalized.length) {
    segments.push(normalized.slice(lastSlash + 1))
  }

  // Longest slug first so "doug-fast" matches before "doug".
  const sorted = [...agents].sort((a, b) => b.slug.length - a.slug.length)
  for (const agent of sorted) {
    const harnessMatches =
      !harness ||
      harnessesCompatible(agent.harness, harness) ||
      agent.fallbacks.some((fb) => harnessesCompatible(fb.harness, harness))
    if (!harnessMatches) continue

    for (const seg of segments) {
      if (
        seg === agent.slug ||
        seg.startsWith(`${agent.slug}-`) ||
        seg.startsWith(`${agent.slug}_`) ||
        seg.startsWith(`${agent.slug}/`) ||
        seg.startsWith(`${agent.slug} `)
      ) {
        return agent
      }
    }
  }
  return null
}

export function extractWorkspacePathFromId(workspaceId: string | null | undefined): string | null {
  if (!workspaceId) return null
  const sep = workspaceId.indexOf('::')
  if (sep >= 0 && sep + 2 < workspaceId.length) {
    return workspaceId.slice(sep + 2)
  }
  return null
}

export function matchAgentForWorkspace(
  ws: { name?: string | null; branch?: string | null; path?: string | null } | null | undefined,
  agents: readonly PackAgent[],
  harness?: string
): PackAgent | null {
  if (!ws) return null
  return (
    matchAgentByLabel(ws.name, agents, harness) ??
    matchAgentByLabel(ws.branch, agents, harness) ??
    matchAgentByLabel(ws.path ? basename(ws.path) : null, agents, harness)
  )
}

export function formatPromptWithInstructions(agent: PackAgent, prompt: string): string {
  const instructions = agent.instructions.trim()
  if (!instructions) return prompt
  return `<agent-instructions agent="${agent.name}">\n${instructions}\n</agent-instructions>\n\n${prompt}`
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const packsBySlug = new Map<string, LoadedPack>()
  const packStatus = new Map<string, PackSummary>()
  const agentsBySlug = new Map<string, PackAgent>()
  const botsBySlug = new Map<string, PackBot>()
  const agentShadowedPacks = new Map<string, string[]>()
  const botShadowedPacks = new Map<string, string[]>()
  let orderedPackSlugs: string[] = []
  let usingStarterFallback = false
  let starterPackDismissed = false
  let packBotOnboardingDismissed = false
  let packBotOnboardingCompleted = false
  let reachableBots: ReachableOrcaBot[] = []
  let reachableBotsLoadedAt = 0
  let inFlightReachableBots: Promise<void> | null = null
  const workspacesById = new Map<string, WorkspaceRecord>()
  const fleetWorkspacesById = new Map<string, FleetWorkspaceSummary>()
  const projectNamesById = new Map<string, string>()
  const projectsByKey = new Map<string, OrcaProjectSummary>()
  const pendingCreates: PendingCreate[] = []
  const pendingLaunches: PendingLaunch[] = []
  const terminalBindings = new Map<string, TerminalAgentBinding>()
  const pendingPromptAgents: { harness: string; agent: PackAgent; expiresAt: number }[] = []

  let syncing = false
  let inFlightSync: Promise<PacksSnapshot> | null = null
  let inFlightSyncStartedAt = 0
  let syncQueued = false
  let lastFullSyncAt = 0
  let packUrlsText = ''
  let selectedAgentSlug: string | null = null
  let pendingCaptain: PendingCaptainSetup | null = null
  let fleetSnapshot: FleetSnapshot = {
    updatedAt: 0,
    counts: { running: 0, needsYou: 0, waiting: 0, failed: 0, doneToday: 0 },
    bots: [],
    hosts: [],
    quotaWarnings: [],
    packDrifts: [],
    summaryPopoverOpen: false
  }
  let inFlightFleetRefresh: Promise<FleetSnapshot> | null = null
  let activeContext: {
    workspaceId?: string
    branch: string
    displayName: string
  } | null = null
  let disposed = false
  const writeAccessCache = new Map<string, { canPush: boolean; checkedAt: number }>()

  function clearAllTimers(): void {
    if (activePeriodicTimer) {
      clearInterval(activePeriodicTimer)
      activePeriodicTimer = null
    }
    if (activeFleetTimer) {
      clearInterval(activeFleetTimer)
      activeFleetTimer = null
    }
    if (activeFleetDebounce) {
      clearTimeout(activeFleetDebounce)
      activeFleetDebounce = null
    }
    if (activeCaptainWatchTimer) {
      clearInterval(activeCaptainWatchTimer)
      activeCaptainWatchTimer = null
    }
    if (activeBackupTimer) {
      clearInterval(activeBackupTimer)
      activeBackupTimer = null
    }
    if (activeQuestionTimer) {
      clearInterval(activeQuestionTimer)
      activeQuestionTimer = null
    }
    activeQuestionEscalator?.dispose()
    activeQuestionEscalator = null
    if (activeBotsFsWatchers.length > 0) {
      for (const w of activeBotsFsWatchers) {
        try {
          w.close()
        } catch {
          // Ignore watcher close errors.
        }
      }
      activeBotsFsWatchers = []
    }
  }
  clearAllTimers()
  activeDisposer = () => {
    disposed = true
    clearAllTimers()
  }

  const backupService = createBackupService({
    log: (line) => orca.log(line),
    notify: (title, body) => {
      void orca.host.call('notifications.show', { title, body }).catch(() => undefined)
    },
    publish: () => publishSnapshot(),
    listInstalledBots: () => enrichInstalledBotsWithProjectLinks(listInstalledOrcaBots()),
    registerRestoreIntent: (intent) => {
      registerPendingBotIntent({ ...intent, host: hostname(), acceptAnyNewBot: true })
      refreshPendingCaptainFromDisk()
    }
  })

  const questionEscalator = createQuestionEscalator({
    runOrca: runOrcaCli,
    listBots: () => listInstalledOrcaBots().map((bot) => ({ name: bot.name, standby: hasStandbyBanner(bot.folderPath) })),
    log: (line) => orca.log(line)
  })
  activeQuestionEscalator = questionEscalator

  function resolvePackDir(packSlug: string, packUrl?: string): string {
    const loaded = packsBySlug.get(packSlug)
    if (loaded?.dir) return loaded.dir
    const status = packStatus.get(packSlug)
    if (status?.localPath) return status.localPath
    const url = packUrl ?? status?.url ?? ''
    if (isStarterPackUrl(url) || packSlug === STARTER_PACK_SLUG) {
      return resolveStarterPackDir()
    }
    if (url && detectPackSourceKind(url) === 'local') {
      return expandLocalPackPath(url)
    }
    return localPackDir(packSlug)
  }

  function orderedPacksList(): LoadedPack[] {
    const out: LoadedPack[] = []
    const seen = new Set<string>()
    for (const slug of orderedPackSlugs) {
      const p = packsBySlug.get(slug)
      if (p && !seen.has(slug)) {
        seen.add(slug)
        out.push(p)
      }
    }
    for (const [slug, p] of packsBySlug) {
      if (!seen.has(slug)) {
        seen.add(slug)
        out.push(p)
      }
    }
    return out
  }

  function rebuildAgentIndex(): void {
    agentsBySlug.clear()
    botsBySlug.clear()
    agentShadowedPacks.clear()
    botShadowedPacks.clear()
    // Deterministic collision rule: Primary pack (index 0) wins, then pack list order top-to-bottom.
    for (const pack of orderedPacksList()) {
      for (const agent of pack.agents) {
        if (!agentsBySlug.has(agent.slug)) {
          agentsBySlug.set(agent.slug, agent)
        } else {
          const list = agentShadowedPacks.get(agent.slug) ?? []
          if (!list.includes(pack.slug)) list.push(pack.slug)
          agentShadowedPacks.set(agent.slug, list)
        }
      }
      for (const bot of pack.bots) {
        if (!botsBySlug.has(bot.slug)) {
          botsBySlug.set(bot.slug, bot)
        } else {
          const list = botShadowedPacks.get(bot.slug) ?? []
          if (!list.includes(pack.slug)) list.push(pack.slug)
          botShadowedPacks.set(bot.slug, list)
        }
      }
    }
  }

  function listAgents(): PackAgent[] {
    return [...agentsBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  }

  function listBots(): PackBot[] {
    return [...botsBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  }

  function toBotSummary(bot: PackBot): PackBotSummary {
    const preview = bot.soul.replace(/\s+/g, ' ').trim()
    const pinned = Boolean(packStatus.get(bot.packSlug)?.pinnedBots.includes(bot.slug))
    const overriddenPacks = botShadowedPacks.get(bot.slug)
    return {
      slug: bot.slug,
      name: bot.name,
      description: bot.description,
      harness: bot.harness,
      ...(bot.model ? { model: bot.model } : {}),
      ...(bot.effort ? { effort: bot.effort } : {}),
      ...(bot.maxParallelWorkers ? { maxParallelWorkers: bot.maxParallelWorkers } : {}),
      skills: bot.skills,
      automations: bot.automations,
      packSlug: bot.packSlug,
      packUrl: bot.packUrl,
      ...(overriddenPacks && overriddenPacks.length > 0 ? { overriddenPacks } : {}),
      soul: bot.soul,
      soulPreview: preview.length > 180 ? `${preview.slice(0, 177)}...` : preview,
      hasLocalChanges: Boolean(bot.hasLocalChanges),
      pinned
    }
  }

  function isBotFolderWorkspace(workspaceId?: string, wsPath?: string): boolean {
    const roots = orcaBotsRoots()
    if (workspaceId && workspaceId.startsWith('folder:')) {
      const folderPath = workspaceId.slice('folder:'.length)
      if (roots.some((r) => folderPath.startsWith(r))) return true
    }
    if (wsPath && roots.some((r) => wsPath.startsWith(r))) return true
    return false
  }

  function resolveActiveProjectName(workspaceId?: string): string | undefined {
    if (!workspaceId) return undefined
    if (isBotFolderWorkspace(workspaceId)) return undefined
    const sep = workspaceId.indexOf('::')
    if (sep > 0) {
      const repoId = workspaceId.slice(0, sep)
      const known = projectNamesById.get(repoId)
      if (known) return known
      const wsPath = workspaceId.slice(sep + 2)
      if (isBotFolderWorkspace(workspaceId, wsPath)) return undefined
      const base = basename(wsPath)
      if (base) return base
    }
    const ws = workspacesById.get(workspaceId)
    if (ws?.path) {
      if (isBotFolderWorkspace(workspaceId, ws.path)) return undefined
      return basename(ws.path)
    }
    return undefined
  }

  function toAgentSummary(agent: PackAgent): PackAgentSummary {
    const preview = agent.instructions.replace(/\s+/g, ' ').trim()
    const pinned = Boolean(packStatus.get(agent.packSlug)?.pinnedAgents.includes(agent.slug))
    const overriddenPacks = agentShadowedPacks.get(agent.slug)
    return {
      slug: agent.slug,
      name: agent.name,
      description: agent.description,
      harness: agent.harness,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.effort ? { effort: agent.effort } : {}),
      fallbacks: agent.fallbacks,
      skills: agent.skills,
      mcp: agent.mcp,
      mcpServers: Object.keys(agent.mcp),
      packSlug: agent.packSlug,
      packUrl: agent.packUrl,
      ...(overriddenPacks && overriddenPacks.length > 0 ? { overriddenPacks } : {}),
      instructions: agent.instructions,
      instructionsPreview: preview.length > 180 ? `${preview.slice(0, 177)}...` : preview,
      hasLocalChanges: Boolean(agent.hasLocalChanges),
      pinned
    }
  }

  function enrichInstalledBotsWithProjectLinks(
    installed: InstalledOrcaBotSummary[]
  ): InstalledOrcaBotSummary[] {
    const linkMap = new Map<string, { projectName: string; host?: string; repoPath?: string }>()
    for (const pack of packsBySlug.values()) {
      const meta = readPackMeta(pack.dir, pack.slug)
      for (const [key, link] of Object.entries(meta.botProjectLinks ?? {})) {
        linkMap.set(key.toLowerCase(), link)
      }
    }
    return installed.map((ib) => {
      const link =
        linkMap.get(ib.folder.toLowerCase()) ??
        linkMap.get(ib.id.toLowerCase()) ??
        linkMap.get(ib.name.toLowerCase())
      const linkedProject = link?.projectName ?? ib.syncedProject
      return {
        ...ib,
        ...(linkedProject ? { linkedProject } : {}),
        ...(link?.host ? { linkedHost: link.host } : {}),
        ...(link?.repoPath ? { linkedRepoPath: link.repoPath } : {})
      }
    })
  }

  function orderedPackSummaries(): PackSummary[] {
    const out: PackSummary[] = []
    const seen = new Set<string>()
    for (const slug of orderedPackSlugs) {
      const s = packStatus.get(slug)
      if (s && !seen.has(slug)) {
        seen.add(slug)
        out.push(s)
      }
    }
    for (const [slug, s] of packStatus) {
      if (!seen.has(slug)) {
        seen.add(slug)
        out.push(s)
      }
    }
    return out.map((pack, idx) => ({
      ...pack,
      priority: idx,
      isPrimary: idx === 0
    }))
  }

  function syncPackStatusIndexToDisk(): void {
    try {
      const ordered = orderedPackSummaries()
      writePackStatusIndex(
        ordered.map((p) => ({
          slug: p.slug,
          url: p.url,
          dir: resolvePackDir(p.slug, p.url),
          sourceKind: p.sourceKind,
          isPrimary: p.isPrimary,
          ...(p.commitSha ? { commitSha: p.commitSha } : {})
        }))
      )
    } catch {
      // Non-fatal.
    }
  }

  function markPackBotOnboardingCompleted(): void {
    if (packBotOnboardingCompleted) return
    packBotOnboardingCompleted = true
    void orca.storage.set('packBotOnboardingCompleted', true).catch(() => undefined)
  }

  async function refreshReachableBots(timeoutMs = 2500): Promise<void> {
    if (inFlightReachableBots) return inFlightReachableBots
    if (process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI === '1') {
      reachableBots = []
      reachableBotsLoadedAt = Date.now()
      return
    }
    inFlightReachableBots = (async () => {
      try {
        const raw =
          typeof process.env.ORCA_AGENT_PACKS_BOT_LIST_JSON === 'string'
            ? process.env.ORCA_AGENT_PACKS_BOT_LIST_JSON
            : await runOrcaCli(['bot', 'list', '--json'], timeoutMs)
        const trimmed = raw.trim()
        if (trimmed) {
          const parsed = JSON.parse(trimmed) as {
            ok?: boolean
            result?: { bots?: ReachableOrcaBot[] }
          }
          if (parsed?.ok !== false && Array.isArray(parsed?.result?.bots)) {
            reachableBots = parsed.result.bots
            if (findReachablePackBot([], reachableBots)) {
              markPackBotOnboardingCompleted()
            }
          }
        }
      } catch {
        // Orca CLI unavailable or timed out; keep last known reachableBots + sticky completed flag.
      } finally {
        reachableBotsLoadedAt = Date.now()
        inFlightReachableBots = null
      }
    })()
    return inFlightReachableBots
  }

  function buildSnapshot(): PacksSnapshot {
    const agents = listAgents()
    const bots = listBots()
    const installedBots = enrichInstalledBotsWithProjectLinks(listInstalledOrcaBots())
    const installedPackBot = findReachablePackBot(installedBots, reachableBots)
    if (installedPackBot) {
      markPackBotOnboardingCompleted()
    }
    const packBotInstalled = Boolean(installedPackBot) || packBotOnboardingCompleted
    const packBotPending = Boolean(
      pendingCaptain &&
        (pendingCaptain.templateSlug === PACK_BOT_SLUG || pendingCaptain.templateSlug === 'shipwright')
    )
    const projects = [...projectsByKey.values()].sort((a, b) =>
      `${a.name}:${a.host}`.localeCompare(`${b.name}:${b.host}`)
    )
    const activeWs = activeContext?.workspaceId
      ? {
          id: activeContext.workspaceId,
          name: activeContext.displayName || activeContext.branch || activeContext.workspaceId,
          branch: activeContext.branch || '',
          ...(resolveActiveProjectName(activeContext.workspaceId)
            ? { projectName: resolveActiveProjectName(activeContext.workspaceId) }
            : {}),
          matchedAgentSlug:
            matchAgentForWorkspace(
              { name: activeContext.displayName, branch: activeContext.branch },
              agents
            )?.slug ?? null
        }
      : null

    const agentCollisions: AgentCollisionInfo[] = []
    for (const [slug, shadowedPacks] of agentShadowedPacks) {
      const winner = agentsBySlug.get(slug)
      if (winner && shadowedPacks.length > 0) {
        agentCollisions.push({
          slug,
          winnerPack: winner.packSlug,
          shadowedPacks: [...shadowedPacks]
        })
      }
    }
    agentCollisions.sort((a, b) => a.slug.localeCompare(b.slug))

    return {
      packUrlsText,
      packs: orderedPackSummaries(),
      usingStarterFallback,
      agentCollisions,
      agents: agents.map(toAgentSummary),
      bots: bots.map(toBotSummary),
      installedBots,
      packBotOnboarding: {
        installed: packBotInstalled,
        ...(installedPackBot ? { installedBot: installedPackBot } : {}),
        dismissed: packBotOnboardingDismissed,
        pending: packBotPending,
        templateAvailable: Boolean(
          botsBySlug.get(PACK_BOT_SLUG) || botsBySlug.get('shipwright') || existsSync(resolveStarterPackDir())
        ),
        hasOtherBots:
          installedBots.some((b) => !installedPackBot || b.id !== installedPackBot.id) ||
          reachableBots.some((b) => !installedPackBot || b.id !== installedPackBot.id)
      },
      projects,
      pendingCaptain,
      backups: backupService.state(),
      workspaceRecords: listWorkspaceRecords({ limit: 20 }),
      syncing,
      selectedAgentSlug,
      activeWorkspace: activeWs
    }
  }

  function publishSnapshot(): void {
    if (disposed) return
    const snapshot = buildSnapshot()
    try {
      orca.panels.post('packs.updated', snapshot)
    } catch {
      // No open panel or worker shutting down.
    }
  }

  function buildPackSummaryEntry(args: {
    slug: string
    url: string
    dir: string
    sourceKind?: PackSourceKind
    priority?: number
    loaded: LoadedPack | null
    status: 'ready' | 'syncing' | 'error'
    existing?: PackSummary
    canPush?: boolean
    commitSha?: string
    commitSubject?: string
    lastSyncedAt?: number
    recoveryNote?: string
    validationWarnings?: string[]
    error?: string
    upstreamHeadSha?: string
    upstreamUpdates?: PackSummary['upstreamUpdates']
    upstreamSkipped?: boolean
    upstreamError?: string
  }): PackSummary {
    const { slug, url, dir, loaded, status, existing } = args
    const meta = readPackMeta(dir, slug)
    const pending = listPendingOverrides(slug)
    const sourceKind: PackSourceKind = args.sourceKind ?? existing?.sourceKind ?? detectPackSourceKind(url)
    const priority = args.priority ?? existing?.priority ?? Math.max(0, orderedPackSlugs.indexOf(slug))
    const canPush =
      sourceKind === 'starter'
        ? false
        : sourceKind === 'local'
          ? true
          : (args.canPush ?? existing?.canPush ?? true)
    const role: 'mine' | 'upstream' =
      sourceKind === 'starter'
        ? 'upstream'
        : canPush || Boolean(meta.upstreamUrl)
          ? 'mine'
          : 'upstream'
    const commitSha = args.commitSha ?? existing?.commitSha
    const commitSubject = args.commitSubject ?? existing?.commitSubject
    const lastSyncedAt = args.lastSyncedAt ?? existing?.lastSyncedAt
    const recoveryNote = args.recoveryNote ?? existing?.recoveryNote
    const validationWarnings = args.validationWarnings ?? existing?.validationWarnings
    const upstreamHeadSha = args.upstreamHeadSha ?? existing?.upstreamHeadSha
    const upstreamUpdates = args.upstreamUpdates ?? existing?.upstreamUpdates ?? []
    const upstreamSkipped = args.upstreamSkipped ?? existing?.upstreamSkipped ?? false
    const upstreamError = args.upstreamError ?? existing?.upstreamError
    return {
      slug,
      url,
      sourceKind,
      isPrimary: priority === 0,
      priority,
      ...(sourceKind === 'local' || sourceKind === 'starter' ? { localPath: dir } : {}),
      role,
      canPush,
      status,
      ...(args.error ? { error: args.error } : {}),
      ...(recoveryNote ? { recoveryNote } : {}),
      ...(validationWarnings && validationWarnings.length > 0 ? { validationWarnings } : {}),
      ...(commitSha ? { commitSha } : {}),
      ...(commitSubject ? { commitSubject } : {}),
      ...(lastSyncedAt ? { lastSyncedAt } : {}),
      agentCount: loaded?.agents.length ?? existing?.agentCount ?? 0,
      botCount: loaded?.bots.length ?? existing?.botCount ?? 0,
      skillCount: loaded?.skills.length ?? existing?.skillCount ?? 0,
      skills: loaded?.skills ?? existing?.skills ?? [],
      hasLocalChanges: Boolean(loaded?.hasLocalChanges || pending.length > 0),
      pendingSyncCount: pending.length,
      ...(pending.length > 0 ? { pendingSyncItems: pending.map((p) => p.label) } : {}),
      ...(meta.upstreamUrl ? { upstreamUrl: meta.upstreamUrl } : {}),
      updatePolicy: meta.updatePolicy,
      pinnedAgents: meta.pinnedAgents,
      pinnedBots: meta.pinnedBots,
      ...(upstreamHeadSha ? { upstreamHeadSha } : {}),
      upstreamUpdates,
      ...(upstreamSkipped ? { upstreamSkipped } : {}),
      ...(upstreamError ? { upstreamError } : {})
    }
  }

  function resolveEffectivePackUrls(configuredUrls: string[]): string[] {
    if (configuredUrls.length > 0) {
      usingStarterFallback = false
      return configuredUrls
    }
    if (!starterPackDismissed && existsSync(resolveStarterPackDir())) {
      usingStarterFallback = true
      return [STARTER_PACK_URL]
    }
    usingStarterFallback = false
    return []
  }

  function loadCachedPacksFromDisk(urls: string[]): void {
    const effectiveUrls = resolveEffectivePackUrls(urls)
    const activeSlugs = new Set<string>()
    const nextOrder: string[] = []
    effectiveUrls.forEach((rawUrl, idx) => {
      const url = normalizePackGitUrl(rawUrl)
      const sourceKind = detectPackSourceKind(url)
      const slug = packSlugFromUrl(url)
      activeSlugs.add(slug)
      if (!nextOrder.includes(slug)) nextOrder.push(slug)
      const dir =
        sourceKind === 'starter'
          ? resolveStarterPackDir()
          : sourceKind === 'local'
            ? expandLocalPackPath(url)
            : localPackDir(slug)
      const existing = packStatus.get(slug)
      if (existsSync(dir)) {
        const loaded = loadPackWithOverrides(dir, slug, url)
        const validation = validatePackDir(dir)
        packsBySlug.set(slug, loaded)
        packStatus.set(
          slug,
          buildPackSummaryEntry({
            slug,
            url,
            dir,
            sourceKind,
            priority: idx,
            loaded,
            status: existing?.status ?? 'ready',
            existing,
            validationWarnings: validation.warnings,
            ...(existing?.error ? { error: existing.error } : {})
          })
        )
      } else if (!existing) {
        packStatus.set(
          slug,
          buildPackSummaryEntry({
            slug,
            url,
            dir,
            sourceKind,
            priority: idx,
            loaded: null,
            status: sourceKind === 'local' ? 'error' : 'syncing',
            ...(sourceKind === 'local' ? { error: `Local pack folder not found: ${dir}` } : {})
          })
        )
      }
    })
    orderedPackSlugs = nextOrder
    for (const slug of [...packsBySlug.keys()]) {
      if (!activeSlugs.has(slug)) packsBySlug.delete(slug)
    }
    for (const slug of [...packStatus.keys()]) {
      if (!activeSlugs.has(slug)) packStatus.delete(slug)
    }
    rebuildAgentIndex()
    syncPackStatusIndexToDisk()
  }

  async function resolveWriteAccessCached(
    url: string,
    dir: string,
    forceRefresh = false
  ): Promise<boolean> {
    const cached = writeAccessCache.get(url)
    if (!forceRefresh && cached && Date.now() - cached.checkedAt < WRITE_ACCESS_CACHE_MS) {
      return cached.canPush
    }
    const res = await detectPackWriteAccess(url, dir)
    writeAccessCache.set(url, { canPush: res.canPush, checkedAt: Date.now() })
    return res.canPush
  }

  async function readConfiguredPackUrls(): Promise<string[]> {
    try {
      const raw = await Promise.race([
        orca.settings.get('packUrls'),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('settings.get(packUrls) timed out')), SETTINGS_READ_TIMEOUT_MS)
        )
      ])
      packUrlsText = typeof raw === 'string' ? raw : ''
      return parsePackUrls(raw)
    } catch {
      return parsePackUrls(packUrlsText)
    }
  }

  function syncIfStale(maxAgeMs = 15_000): Promise<PacksSnapshot> {
    if (inFlightSync && Date.now() - inFlightSyncStartedAt < SYNC_WATCHDOG_MS) {
      return inFlightSync
    }
    if (lastFullSyncAt > 0 && Date.now() - lastFullSyncAt < maxAgeMs) {
      return Promise.resolve(buildSnapshot())
    }
    return syncConfiguredPacks()
  }

  function syncConfiguredPacks(): Promise<PacksSnapshot> {
    if (inFlightSync) {
      const elapsed = Date.now() - inFlightSyncStartedAt
      if (elapsed >= SYNC_WATCHDOG_MS) {
        orca.log(
          `Pack sync watchdog: previous sync exceeded ${Math.round(elapsed / 1000)}s; resetting in-flight lock and retrying without restart.`
        )
        inFlightSync = null
        inFlightSyncStartedAt = 0
        syncing = false
        syncQueued = false
      } else {
        syncQueued = true
        return inFlightSync.then(() => {
          if (syncQueued) {
            syncQueued = false
            return syncConfiguredPacks()
          }
          return buildSnapshot()
        })
      }
    }
    const startedAt = Date.now()
    inFlightSyncStartedAt = startedAt
    const runPromise = runSyncConfiguredPacks()
      .catch((error) => {
        syncing = false
        orca.log(`Pack sync failed: ${error instanceof Error ? error.message : String(error)}`)
        return buildSnapshot()
      })
      .finally(() => {
        if (inFlightSync === runPromise) {
          inFlightSync = null
          inFlightSyncStartedAt = 0
        }
      })
    inFlightSync = runPromise
    return runPromise
  }

  async function resyncInstalledPackBots(): Promise<void> {
    const agents = listAgents()
    for (const installed of enrichInstalledBotsWithProjectLinks(listInstalledOrcaBots())) {
      const template = installed.syncedBotSlug ? botsBySlug.get(installed.syncedBotSlug) : undefined
      if (!template || hasStandbyBanner(installed.folderPath)) continue
      const bot = botForAgent(template, installed.agent)
      const packDir = resolvePackDir(bot.packSlug, bot.packUrl)
      if (!existsSync(packDir)) continue
      const project = installed.syncedProject
        ? {
            name: installed.syncedProject,
            ...(installed.linkedRepoPath ? { path: installed.linkedRepoPath } : {})
          }
        : undefined
      try {
        const fingerprint = botTemplateFingerprint({ bot, packDir, project, agents })
        if (readBotSyncFingerprint(installed.folderPath) === fingerprint) continue
        const res = syncPackBotToHome({
          bot,
          botHomeDir: installed.folderPath,
          botName: installed.name,
          packDir,
          project,
          agents
        })
        const autoRes = await syncBotAutomations({
          bot,
          botName: installed.name,
          botId: installed.id,
          botAgent: installed.agent,
          project
        })
        orca.log(
          `Re-applied updated pack template to existing bot: ${res.message}` +
            (autoRes.updated.length > 0 ? ` Updated automation(s): ${autoRes.updated.join(', ')}.` : '') +
            (autoRes.warnings.length > 0 ? ` Automation warning: ${autoRes.warnings[0]}` : '')
        )
      } catch (error) {
        orca.log(
          `Failed to re-apply pack template to bot "${installed.name}": ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  async function runSyncConfiguredPacks(): Promise<PacksSnapshot> {
    const configuredUrls = await readConfiguredPackUrls()
    const effectiveUrls = resolveEffectivePackUrls(configuredUrls)
    loadCachedPacksFromDisk(configuredUrls)
    if (effectiveUrls.length === 0) {
      syncing = false
      lastFullSyncAt = Date.now()
      syncPackStatusIndexToDisk()
      publishSnapshot()
      return buildSnapshot()
    }

    syncing = true
    effectiveUrls.forEach((rawUrl, idx) => {
      const url = normalizePackGitUrl(rawUrl)
      const sourceKind = detectPackSourceKind(url)
      const slug = packSlugFromUrl(url)
      const dir =
        sourceKind === 'starter'
          ? resolveStarterPackDir()
          : sourceKind === 'local'
            ? expandLocalPackPath(url)
            : localPackDir(slug)
      const prev = packStatus.get(slug)
      packStatus.set(
        slug,
        buildPackSummaryEntry({
          slug,
          url,
          dir,
          sourceKind,
          priority: idx,
          loaded: packsBySlug.get(slug) ?? null,
          status: 'syncing',
          existing: prev
        })
      )
    })
    publishSnapshot()

    await Promise.all(
      effectiveUrls.map(async (rawUrl, idx) => {
        const url = normalizePackGitUrl(rawUrl)
        const sourceKind = detectPackSourceKind(url)
        const slug = packSlugFromUrl(url)
        try {
          const synced = await syncPackSource(url)
          let commitSha = synced.commitSha
          let commitSubject = synced.commitSubject
          const notes: string[] = []
          if (synced.recoveryNote) notes.push(synced.recoveryNote)

          // Automatically retry any pending offline overrides and bot links on every sync (git packs).
          if (sourceKind === 'git') {
            const pendingBefore = listPendingOverrides(slug)
            if (pendingBefore.length > 0) {
              const retried = await retryPendingOverrides({
                packDir: synced.dir,
                packSlug: slug,
                packUrl: url
              })
              if (retried.pushed) {
                notes.push(retried.message)
                const head = await readPackHeadInfo(synced.dir)
                commitSha = head.commitSha ?? commitSha
                commitSubject = head.commitSubject ?? commitSubject
              } else {
                orca.log(retried.message)
              }
            }
            const retriedLinks = await retryPendingBotProjectLinks({
              packDir: synced.dir,
              packSlug: slug,
              packUrl: url
            })
            if (retriedLinks.retried) {
              if (retriedLinks.pushed) {
                notes.push(`Synced pending bot link(s): ${retriedLinks.folders.join(', ')}.`)
                const head = await readPackHeadInfo(synced.dir)
                commitSha = head.commitSha ?? commitSha
                commitSubject = head.commitSubject ?? commitSubject
              } else {
                orca.log(
                  `Pending bot link retry still queued (${retriedLinks.folders.join(', ')}): ${retriedLinks.error ?? 'push unavailable'}`
                )
              }
            }
          }

          const canPush =
            sourceKind === 'starter'
              ? false
              : sourceKind === 'local'
                ? true
                : await resolveWriteAccessCached(url, synced.dir)

          // Check (and auto-apply if policy === 'auto') upstream template updates for git packs.
          const upstream =
            sourceKind === 'git'
              ? await checkUpstreamUpdates({
                  packDir: synced.dir,
                  packSlug: slug,
                  packUrl: url
                })
              : { meta: readPackMeta(synced.dir, slug), updates: [], skipped: false }
          if ('autoAppliedPaths' in upstream && upstream.autoAppliedPaths && upstream.autoAppliedPaths.length > 0) {
            notes.push(`Auto-merged ${upstream.autoAppliedPaths.length} upstream file(s).`)
            const head = await readPackHeadInfo(synced.dir)
            commitSha = head.commitSha ?? commitSha
            commitSubject = head.commitSubject ?? commitSubject
          }

          const validation = validatePackDir(synced.dir)
          const loaded = loadPackWithOverrides(synced.dir, synced.slug, synced.url)
          packsBySlug.set(slug, loaded)
          packStatus.set(
            slug,
            buildPackSummaryEntry({
              slug,
              url: synced.url,
              dir: synced.dir,
              sourceKind,
              priority: idx,
              loaded,
              status: validation.valid ? 'ready' : 'error',
              ...(validation.valid ? {} : { error: validation.errors.join(' ') }),
              canPush,
              commitSha,
              commitSubject,
              lastSyncedAt: Date.now(),
              recoveryNote: notes.length > 0 ? notes.join(' ') : undefined,
              validationWarnings: validation.warnings,
              upstreamHeadSha: 'upstreamHeadSha' in upstream ? upstream.upstreamHeadSha : undefined,
              upstreamUpdates: upstream.updates,
              upstreamSkipped: upstream.skipped,
              upstreamError: 'error' in upstream ? upstream.error : undefined
            })
          )
          const shaTag = commitSha ? ` (${commitSha})` : sourceKind === 'starter' ? ' (starter)' : sourceKind === 'local' ? ' (local)' : ''
          const upTag =
            upstream.updates.length > 0 && !upstream.skipped
              ? `, ${upstream.updates.length} upstream update(s)`
              : ''
          orca.log(
            `Synced pack ${slug}${shaTag}: ${loaded.agents.length} agents, ${loaded.bots.length} bots, ${loaded.skills.length} skills${upTag}` +
              (notes.length > 0 ? ` — ${notes.join(' ')}` : '')
          )
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const dir =
            sourceKind === 'starter'
              ? resolveStarterPackDir()
              : sourceKind === 'local'
                ? expandLocalPackPath(url)
                : localPackDir(slug)
          const fallbackPack = existsSync(dir) ? loadPackWithOverrides(dir, slug, url) : null
          if (fallbackPack) {
            packsBySlug.set(slug, fallbackPack)
          }
          const head = existsSync(dir) ? await readPackHeadInfo(dir) : {}
          packStatus.set(
            slug,
            buildPackSummaryEntry({
              slug,
              url,
              dir,
              sourceKind,
              priority: idx,
              loaded: fallbackPack,
              status: 'error',
              existing: packStatus.get(slug),
              commitSha: head.commitSha,
              commitSubject: head.commitSubject,
              error: message
            })
          )
          orca.log(`Failed to sync pack ${slug}: ${message}`)
        }
      })
    )

    rebuildAgentIndex()
    await resyncInstalledPackBots()
    syncPackStatusIndexToDisk()
    syncing = false
    lastFullSyncAt = Date.now()
    publishSnapshot()
    return buildSnapshot()
  }

  function publishFleetSnapshot(): void {
    if (disposed) return
    try {
      orca.panels.post('fleet.updated', fleetSnapshot)
    } catch {
      // No open panel or worker shutting down.
    }
  }

  async function updateStatusBarFromFleet(): Promise<void> {
    if (disposed || !orca.host.has('statusBar.update')) return
    const formatted = formatFleetStatusBar(fleetSnapshot)
    try {
      await orca.host.call('statusBar.update', {
        id: 'fleet-status',
        text: formatted.text,
        icon: 'activity',
        tone: formatted.tone,
        tooltip: formatted.tooltip,
        visible: true
      })
    } catch {
      // Headless server or status bar unavailable.
    }
  }

  function refreshFleetSnapshot(): Promise<FleetSnapshot> {
    if (inFlightFleetRefresh) return inFlightFleetRefresh
    inFlightFleetRefresh = (async () => {
      await refreshWorkspaces(1200)
      let liveAgents: {
        terminalId: string | null
        title: string | null
        agent: string | null
        state: 'working' | 'blocked' | 'waiting' | 'done'
        stateStartedAt: number
        sessionId?: string | null
        task?: { title: string } | null
      }[] = []
      if (orca.host.has('agents.list')) {
        try {
          const res = await orca.host.call('agents.list')
          liveAgents = res.agents ?? []
        } catch {
          // Non-fatal.
        }
      }
      const snap = buildSnapshot()
      fleetSnapshot = await collectFleetSnapshot({
        packs: snap.packs,
        agents: snap.agents,
        packBots: snap.bots,
        installedBots: snap.installedBots,
        workspaces: [...fleetWorkspacesById.values()],
        liveAgents,
        summaryPopoverOpen: fleetSnapshot.summaryPopoverOpen
      })
      publishFleetSnapshot()
      await updateStatusBarFromFleet()
      return fleetSnapshot
    })().finally(() => {
      inFlightFleetRefresh = null
    })
    return inFlightFleetRefresh
  }

  function scheduleFleetRefresh(delayMs = FLEET_EVENT_DEBOUNCE_MS): void {
    if (disposed) return
    if (activeFleetDebounce) clearTimeout(activeFleetDebounce)
    activeFleetDebounce = setTimeout(() => {
      activeFleetDebounce = null
      void refreshFleetSnapshot()
    }, delayMs)
    activeFleetDebounce.unref?.()
  }

  async function refreshWorkspaces(timeoutMs = 1500): Promise<void> {
    if (!orca.host.has('workspace.list')) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await orca.host.call(
        'workspace.list',
        { includeStatus: true },
        { signal: controller.signal }
      )
      workspacesById.clear()
      fleetWorkspacesById.clear()
      for (const ws of res.workspaces) {
        workspacesById.set(ws.id, {
          id: ws.id,
          name: ws.name,
          branch: ws.branch ?? '',
          path: ws.path,
          hostId: ws.hostId
        })
        fleetWorkspacesById.set(ws.id, {
          id: ws.id,
          kind: ws.kind,
          name: ws.name,
          project: ws.project,
          path: ws.path,
          branch: ws.branch,
          hostId: ws.hostId,
          status: ws.status
        })
      }
      if (orca.host.has('project.list')) {
        const [projRes, envsList] = await Promise.all([
          orca.host.call('project.list', {}, { signal: controller.signal }),
          execFileAsync('orca', ['environment', 'list', '--json'], { timeout: 1200 })
            .then(({ stdout }) => {
              const parsed = JSON.parse(stdout) as {
                result?: { environments?: { id: string; name: string; runtimeId?: string }[] }
              }
              return parsed.result?.environments ?? []
            })
            .catch(() => [] as { id: string; name: string; runtimeId?: string }[])
        ])
        const envNames = new Map<string, string>()
        for (const env of envsList) {
          envNames.set(`runtime:${env.id}`, env.name)
          if (env.runtimeId) envNames.set(`runtime:${env.runtimeId}`, env.name)
        }
        projectNamesById.clear()
        projectsByKey.clear()
        const localName = hostname()
        for (const p of projRes.projects) {
          projectNamesById.set(p.id, p.name)
          if (p.hidden) continue
          const hostId = p.hostId ?? 'local'
          const hostLabel =
            hostId === 'local'
              ? localName
              : envNames.get(hostId) ??
                (hostId.startsWith('runtime:') ? 'paired host' : hostId.replace(/^ssh:/, ''))
          projectsByKey.set(`${hostId}:${p.id}`, {
            id: p.id,
            name: p.name,
            path: p.path,
            host: hostLabel,
            hostId,
            kind: p.kind
          })
        }
        // Also discover repos on optional paired environments so the project picker spans hosts.
        await Promise.all(
          envsList.map(async (env) => {
            try {
              const { stdout } = await execFileAsync(
                'orca',
                ['repo', 'list', '--environment', env.name, '--json'],
                { timeout: 2500 }
              )
              const parsed = JSON.parse(stdout) as {
                result?: { repos?: { id: string; displayName: string; path: string; kind?: string }[] }
              }
              for (const r of parsed.result?.repos ?? []) {
                const key = `runtime:${env.id}:${r.id}`
                if (!projectsByKey.has(key)) {
                  projectsByKey.set(key, {
                    id: r.id,
                    name: r.displayName,
                    path: r.path,
                    host: env.name,
                    hostId: `runtime:${env.id}`,
                    kind: r.kind === 'folder' ? 'folder' : 'git'
                  })
                }
              }
            } catch {
              // Paired host unreachable; skip silently.
            }
          })
        )
      }
    } catch {
      // Non-fatal; workspace events and create hooks also keep the cache fresh.
    } finally {
      clearTimeout(timer)
    }
  }

  function pruneStaleState(): void {
    const now = Date.now()
    while (pendingCreates.length > 0 && now - pendingCreates[0].ts > 30_000) {
      pendingCreates.shift()
    }
    for (let i = pendingLaunches.length - 1; i >= 0; i--) {
      if (pendingLaunches[i].expiresAt < now) pendingLaunches.splice(i, 1)
    }
    for (let i = pendingPromptAgents.length - 1; i >= 0; i--) {
      if (pendingPromptAgents[i].expiresAt < now) pendingPromptAgents.splice(i, 1)
    }
    // Keep terminal bindings bounded (24h).
    for (const [tid, binding] of terminalBindings) {
      if (now - binding.launchedAt > 24 * 60 * 60_000) {
        terminalBindings.delete(tid)
      }
    }
  }

  function consumePendingLaunch(workspaceId: string | null, harness: string): PackAgent | null {
    pruneStaleState()
    const idx = pendingLaunches.findIndex(
      (item) =>
        item.harness === harness &&
        (!workspaceId || item.workspaceId === workspaceId)
    )
    if (idx === -1) return null
    const [matched] = pendingLaunches.splice(idx, 1)
    return matched.agent
  }

  function provisionIfMatched(ws: {
    id: string
    name: string
    branch: string
    path: string
    hostId: string | null
  }): ProvisionResult | null {
    if (!ws.path || (ws.hostId && ws.hostId !== 'local')) return null
    const agents = listAgents()
    if (agents.length === 0) return null
    const matched = matchAgentForWorkspace(ws, agents)
    if (!matched) return null
    const packDir = resolvePackDir(matched.packSlug, matched.packUrl)
    if (!existsSync(packDir)) return null
    try {
      const res = provisionWorkspaceForAgent({
        workspacePath: ws.path,
        packDir,
        agent: matched
      })
      if (res.applied) {
        const entry = recordWorkspaceEntry({
          workspacePath: ws.path,
          workspaceName: ws.name || basename(ws.path),
          workspaceId: ws.id,
          mode: 'chat-provision',
          agentSlug: matched.slug,
          agentName: matched.name,
          packSlug: matched.packSlug,
          harness: matched.harness,
          ...(matched.model ? { requestedModel: matched.model } : {}),
          ...(matched.effort ? { requestedEffort: matched.effort } : {}),
          skillsDir: res.skillsDir,
          skills: res.skills,
          ...(res.instructionsFile ? { instructionsFile: res.instructionsFile } : {}),
          envVarsConfigured: res.envVarsConfigured,
          ...(res.envNote ? { envNote: res.envNote } : {})
        })
        orca.log(formatWorkspaceRecordLogLine(entry))
        publishSnapshot()
      }
      return res
    } catch (error) {
      orca.log(
        `Failed to provision workspace "${ws.path}" for "${matched.slug}": ${error instanceof Error ? error.message : String(error)}`
      )
      return null
    }
  }

  async function applyPackAgentToWorkspace(
    slug: string,
    explicitPath?: string
  ): Promise<ProvisionResult> {
    await Promise.race([
      syncIfStale(15_000).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 4000))
    ])
    const agent = agentsBySlug.get(slugify(slug))
    if (!agent) {
      throw new Error(`Unknown pack agent: ${slug}`)
    }
    let workspacePath = explicitPath?.trim() || ''
    if (!workspacePath) {
      const ctx = await orca.host.call('workspace.readContext')
      if (!ctx?.workspaceId) {
        throw new Error('No active workspace. Open or focus a workspace first.')
      }
      workspacePath =
        workspacesById.get(ctx.workspaceId)?.path ||
        extractWorkspacePathFromId(ctx.workspaceId) ||
        ''
      if (!workspacePath) {
        await refreshWorkspaces(1000)
        workspacePath =
          workspacesById.get(ctx.workspaceId)?.path ||
          extractWorkspacePathFromId(ctx.workspaceId) ||
          ''
      }
    }
    if (!workspacePath) {
      throw new Error('Could not resolve local filesystem path for the active workspace.')
    }
    const packDir = resolvePackDir(agent.packSlug, agent.packUrl)
    if (!existsSync(packDir)) {
      throw new Error(`Pack "${agent.packSlug}" is not cloned locally yet. Sync packs first.`)
    }
    const result = provisionWorkspaceForAgent({ workspacePath, packDir, agent })
    if (result.applied) {
      const entry = recordWorkspaceEntry({
        workspacePath,
        workspaceName: basename(workspacePath),
        mode: 'chat-provision',
        agentSlug: agent.slug,
        agentName: agent.name,
        packSlug: agent.packSlug,
        harness: agent.harness,
        ...(agent.model ? { requestedModel: agent.model } : {}),
        ...(agent.effort ? { requestedEffort: agent.effort } : {}),
        skillsDir: result.skillsDir,
        skills: result.skills,
        ...(result.instructionsFile ? { instructionsFile: result.instructionsFile } : {}),
        envVarsConfigured: result.envVarsConfigured,
        ...(result.envNote ? { envNote: result.envNote } : {})
      })
      orca.log(formatWorkspaceRecordLogLine(entry))
      publishSnapshot()
    }
    return result
  }

  async function launchPackAgentInWorkspace(
    slug: string,
    prompt?: string
  ): Promise<{ terminalId: string; workspaceId: string; agent: string }> {
    await Promise.race([
      syncIfStale(15_000).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 4000))
    ])
    const agent = agentsBySlug.get(slugify(slug))
    if (!agent) {
      throw new Error(`Unknown pack agent: ${slug}`)
    }
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx?.workspaceId) {
      throw new Error('No active workspace. Open or focus a workspace first.')
    }
    const wsPath =
      workspacesById.get(ctx.workspaceId)?.path || extractWorkspacePathFromId(ctx.workspaceId)
    if (wsPath && existsSync(wsPath)) {
      const packDir = resolvePackDir(agent.packSlug, agent.packUrl)
      if (existsSync(packDir)) {
        try {
          provisionWorkspaceForAgent({ workspacePath: wsPath, packDir, agent })
        } catch {
          // Non-fatal; Terminal launch hook also provisions on the execution host.
        }
      }
    }
    pendingLaunches.push({
      workspaceId: ctx.workspaceId,
      harness: agent.harness,
      agent,
      expiresAt: Date.now() + 30_000
    })
    const res = await orca.host.call('agent.launch', {
      workspaceId: ctx.workspaceId,
      agent: agent.harness,
      ...(prompt && prompt.trim() ? { prompt: prompt.trim() } : {})
    })
    return {
      terminalId: res.terminalId,
      workspaceId: ctx.workspaceId,
      agent: agent.slug
    }
  }

  // Restore saved panel selection and onboarding flags.
  try {
    const [saved, dismissedOnboarding, completedOnboarding, dismissedStarter] = await Promise.all([
      orca.storage.get('selectedAgentSlug').catch(() => null),
      orca.storage.get('packBotOnboardingDismissed').catch(() => false),
      orca.storage.get('packBotOnboardingCompleted').catch(() => false),
      orca.storage.get('starterPackDismissed').catch(() => false)
    ])
    if (typeof saved === 'string' && saved.trim()) {
      selectedAgentSlug = saved.trim()
    }
    packBotOnboardingDismissed = dismissedOnboarding === true
    packBotOnboardingCompleted = completedOnboarding === true
    starterPackDismissed = dismissedStarter === true
  } catch {
    // Ignore storage read failure.
  }

  // Load any already-cloned packs synchronously so hooks are immediately warm.
  const initialUrls = await readConfiguredPackUrls()
  loadCachedPacksFromDisk(initialUrls)

  // Hooks: must stay well under the 2s hook budget (no git/network I/O here).
  orca.hooks.on('workspace.create.before', (event, next) => {
    pruneStaleState()
    // Refresh packs asynchronously if stale (hooks must stay under the 2s budget).
    void syncIfStale(30_000)
    pendingCreates.push({
      name: event.name,
      branch: event.branch,
      projectId: event.projectId,
      ts: Date.now()
    })
    return next(event)
  })

  const pendingChatRenames = new Map<
    string,
    {
      worktreeId: string
      worktreePath: string
      worktreeName: string
      agentSlug: string
      agentName: string
      createdAt: number
    }
  >()
  const renamedChatSessions = new Set<string>()
  let chatRenameInFlight: Promise<void> | null = null

  async function reconcilePendingChatRenames(): Promise<void> {
    if (pendingChatRenames.size === 0 || chatRenameInFlight) return
    chatRenameInFlight = (async () => {
      try {
        const now = Date.now()
        for (const [key, item] of [...pendingChatRenames.entries()]) {
          if (now - item.createdAt > 60_000) {
            pendingChatRenames.delete(key)
            continue
          }
          const res = await renameWorktreeAgentChats({
            worktreeId: item.worktreeId,
            worktreePath: item.worktreePath,
            worktreeName: item.worktreeName,
            agentSlug: item.agentSlug,
            agentName: item.agentName,
            renamedSessions: renamedChatSessions,
            log: (line) => orca.log(line)
          }).catch(() => ({ renamed: [], foundAnySession: false }))
          if (res.foundAnySession) {
            pendingChatRenames.delete(key)
          }
        }
      } finally {
        chatRenameInFlight = null
      }
    })()
    await chatRenameInFlight
  }

  function enqueueWorkerChatRename(args: {
    worktreeId: string
    worktreePath: string
    worktreeName: string
    agentSlug: string
    agentName: string
  }): void {
    const key = args.worktreeId || args.worktreePath || args.worktreeName
    if (!key) return
    pendingChatRenames.set(key, { ...args, createdAt: Date.now() })
    for (const delayMs of [1500, 4500, 10000]) {
      const timer = setTimeout(() => {
        if (pendingChatRenames.has(key)) {
          void reconcilePendingChatRenames()
        }
      }, delayMs)
      if (typeof timer.unref === 'function') timer.unref()
    }
  }

  orca.hooks.on('workspace.create.after', (event) => {
    pruneStaleState()
    const pathBase = event.path ? basename(event.path) : ''
    const branchLeaf = event.branch ? event.branch.split('/').pop() || '' : ''
    let matchedName = pathBase || branchLeaf || event.branch
    const idx = pendingCreates.findIndex(
      (c) =>
        (c.branch && c.branch === event.branch) ||
        c.name === event.branch ||
        (pathBase && c.name === pathBase) ||
        (branchLeaf && c.name === branchLeaf)
    )
    if (idx !== -1) {
      matchedName = pendingCreates[idx].name
      pendingCreates.splice(idx, 1)
    } else if (!matchedName && pendingCreates.length === 1) {
      matchedName = pendingCreates.pop()!.name
    }
    const record: WorkspaceRecord = {
      id: event.workspaceId,
      name: matchedName,
      branch: event.branch,
      path: event.path,
      hostId: null
    }
    workspacesById.set(event.workspaceId, record)
    provisionIfMatched(record)
    const matchedAgent = matchAgentForWorkspace(record, listAgents())
    if (matchedAgent) {
      enqueueWorkerChatRename({
        worktreeId: event.workspaceId,
        worktreePath: event.path,
        worktreeName: matchedName || pathBase || event.workspaceId,
        agentSlug: matchedAgent.slug,
        agentName: matchedAgent.name
      })
    }
  })

  orca.hooks.on('agent.launch.before', async (event, next) => {
    pruneStaleState()
    // Keep pack clones warm without blocking launch beyond the 2s hook budget.
    void syncIfStale(30_000)
    const agents = listAgents()
    if (agents.length === 0) {
      orca.log(`agent.launch.before skipped (no agents loaded): agent=${event.agent} workspace=${event.workspaceId ?? 'none'}`)
      return next(event)
    }

    let matched: PackAgent | null = consumePendingLaunch(event.workspaceId, event.agent)

    if (!matched && event.workspaceId) {
      let ws = workspacesById.get(event.workspaceId)
      if (!ws && activeContext?.workspaceId === event.workspaceId) {
        ws = {
          id: event.workspaceId,
          name: activeContext.displayName,
          branch: activeContext.branch,
          path: extractWorkspacePathFromId(event.workspaceId) ?? '',
          hostId: null
        }
      }
      if (ws) {
        matched = matchAgentForWorkspace(ws, agents, event.agent)
      }
      // Fast synchronous fallback: Orca worktree IDs embed "<repoId>::<worktreePath>".
      if (!matched) {
        const idPath = extractWorkspacePathFromId(event.workspaceId)
        if (idPath) {
          matched = matchAgentByLabel(basename(idPath), agents, event.agent)
        }
      }
      if (!matched && !ws) {
        await refreshWorkspaces(450)
        ws = workspacesById.get(event.workspaceId)
        matched = matchAgentForWorkspace(ws, agents, event.agent)
      }
    }

    const shimPathEnv = (baseEnv: Record<string, string | undefined> | undefined): Record<string, string> => {
      const out: Record<string, string> = {}
      if (baseEnv) {
        for (const [k, v] of Object.entries(baseEnv)) {
          if (typeof v === 'string') out[k] = v
        }
      }
      if (event.agent === 'antigravity' && hasAgyShimInstalled()) {
        const binDir = agyShimDir()
        const pathKey = Object.keys(out).find((k) => k.toLowerCase() === 'path') ?? (process.platform === 'win32' ? 'Path' : 'PATH')
        const existingPath = out[pathKey] ?? process.env[pathKey] ?? process.env.PATH ?? ''
        const parts = existingPath.split(delimiter).filter(Boolean)
        if (parts[0] !== binDir) {
          out[pathKey] = [binDir, ...parts.filter((p) => p !== binDir)].join(delimiter)
        }
      }
      return out
    }

    if (!matched) {
      orca.log(`agent.launch.before unmatched: agent=${event.agent} workspace=${event.workspaceId ?? 'none'}`)
      if (event.agent === 'antigravity' && hasAgyShimInstalled()) {
        return next({ ...event, env: shimPathEnv(event.env) })
      }
      return next(event)
    }

    const matchedWs = event.workspaceId ? workspacesById.get(event.workspaceId) : undefined
    const isRemoteOrWsl = Boolean(
      (matchedWs?.hostId && matchedWs.hostId !== 'local') ||
        (matchedWs?.path && /^(?:\\\\wsl(?:\.localhost|\$)\\|\/\/wsl\.localhost\/)/i.test(matchedWs.path))
    )
    const command = buildPackLaunchCommand({
      agent: matched,
      launchedHarness: event.agent,
      originalCommand: event.command,
      windowsPowerShell: process.platform === 'win32' && !isRemoteOrWsl,
      packDir: resolvePackDir(matched.packSlug, matched.packUrl)
    })

    if (event.terminalId) {
      terminalBindings.set(event.terminalId, {
        agent: matched,
        prompted: false,
        launchedAt: Date.now()
      })
    } else {
      pendingPromptAgents.push({
        harness: event.agent,
        agent: matched,
        expiresAt: Date.now() + 60_000
      })
    }

    const launchWsPath =
      matchedWs?.path || (event.workspaceId ? extractWorkspacePathFromId(event.workspaceId) : null) || ''
    const launchEntry = recordWorkspaceEntry({
      workspacePath: launchWsPath || event.workspaceId || 'unknown',
      workspaceName: matchedWs?.name || (launchWsPath ? basename(launchWsPath) : event.workspaceId || 'unknown'),
      ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
      mode: 'terminal-launch',
      agentSlug: matched.slug,
      agentName: matched.name,
      packSlug: matched.packSlug,
      harness: event.agent,
      ...(matched.model ? { requestedModel: matched.model, observedModel: matched.model } : {}),
      ...(matched.effort ? { requestedEffort: matched.effort, observedEffort: matched.effort } : {}),
      observedSource: 'launch-argv',
      skillsDir: '.agents/skills',
      skills: [...matched.skills].sort(),
      instructionsFile: 'agent.prompt.before',
      envVarsConfigured: ['AGENT_PACK_AGENT', 'AGENT_PACK_NAME', 'AGENT_PACK_REPO']
    })
    orca.log(formatWorkspaceRecordLogLine(launchEntry))
    if (event.workspaceId || launchWsPath) {
      enqueueWorkerChatRename({
        worktreeId: event.workspaceId ?? '',
        worktreePath: launchWsPath,
        worktreeName: matchedWs?.name || (launchWsPath ? basename(launchWsPath) : event.workspaceId || ''),
        agentSlug: matched.slug,
        agentName: matched.name
      })
    }
    publishSnapshot()

    return next({
      ...event,
      command,
      env: {
        ...shimPathEnv(event.env),
        AGENT_PACK_AGENT: matched.slug,
        AGENT_PACK_NAME: matched.name,
        AGENT_PACK_REPO: matched.packSlug
      }
    })
  })

  orca.hooks.on('agent.prompt.before', (event, next) => {
    pruneStaleState()
    let binding = terminalBindings.get(event.terminalId)
    if (!binding && pendingPromptAgents.length > 0) {
      const idx = pendingPromptAgents.findIndex(
        (item) => !event.agent || item.harness === event.agent
      )
      if (idx !== -1) {
        const [claimed] = pendingPromptAgents.splice(idx, 1)
        binding = { agent: claimed.agent, prompted: false, launchedAt: Date.now() }
        terminalBindings.set(event.terminalId, binding)
      }
    }

    if (!binding || binding.prompted) {
      return next(event)
    }
    binding.prompted = true
    if (!binding.agent.instructions.trim()) {
      return next(event)
    }

    orca.log(`Prepended instructions for "${binding.agent.slug}" on terminal ${event.terminalId}`)
    return next({
      ...event,
      prompt: formatPromptWithInstructions(binding.agent, event.prompt)
    })
  })

  // Events keep workspace cache and active context fresh without polling.
  orca.events.on('workspace.created', (event) => {
    const id = event.workspaceListId ?? event.workspaceId
    const existing = workspacesById.get(event.workspaceId) ?? workspacesById.get(id)
    const record: WorkspaceRecord = {
      id,
      name: existing?.name || event.branch || basename(event.path),
      branch: event.branch,
      path: event.path,
      hostId: existing?.hostId ?? null
    }
    workspacesById.set(event.workspaceId, record)
    workspacesById.set(id, record)
    provisionIfMatched(record)
    scheduleFleetRefresh()
  })

  orca.events.on('workspace.removed', (event) => {
    workspacesById.delete(event.workspaceId)
    fleetWorkspacesById.delete(event.workspaceId)
    if (event.workspaceListId) {
      workspacesById.delete(event.workspaceListId)
      fleetWorkspacesById.delete(event.workspaceListId)
    }
    scheduleFleetRefresh()
  })

  orca.events.on('agent.status.changed', (event) => {
    if (event.state === 'blocked' || event.state === 'waiting' || event.state === 'working') {
      void questionEscalator.scan()
    }
    if (pendingChatRenames.size > 0) {
      void reconcilePendingChatRenames()
    }
    scheduleFleetRefresh()
  })

  orca.events.on('workspace.changed', (event) => {
    activeContext = event.context
      ? {
          workspaceId: event.context.workspaceId,
          branch: event.context.branch,
          displayName: event.context.displayName
        }
      : null
    if (event.context?.workspaceId) {
      const prev = workspacesById.get(event.context.workspaceId)
      workspacesById.set(event.context.workspaceId, {
        id: event.context.workspaceId,
        name: event.context.displayName || prev?.name || event.context.branch,
        branch: event.context.branch || prev?.branch || '',
        path: prev?.path ?? '',
        hostId: prev?.hostId ?? null
      })
    }
    publishSnapshot()
  })

  // React to settings updates immediately.
  orca.settings.onDidChange(({ key }) => {
    if (key === 'packUrls') {
      void syncConfiguredPacks()
    }
  })

  // Panel RPC bridge.
  orca.panels.handle('packs.state', async () => {
    if (reachableBotsLoadedAt === 0) {
      await refreshReachableBots(2500)
    } else if (Date.now() - reachableBotsLoadedAt > 15_000) {
      void refreshReachableBots(2500).then(() => publishSnapshot())
    }
    return buildSnapshot()
  })
  orca.panels.handle('packs.panelOpened', async () => {
    if (reachableBotsLoadedAt === 0) {
      await refreshReachableBots(2500)
    } else {
      void refreshReachableBots(2500).then(() => publishSnapshot())
    }
    void syncIfStale(5_000)
    void refreshWorkspaces(1200).then(() => publishSnapshot())
    scheduleFleetRefresh(100)
    return buildSnapshot()
  })
  orca.panels.handle('packs.sync', () => syncConfiguredPacks())
  orca.panels.handle('packs.setPackUrls', async ({ packUrls }) => {
    const nextValue = typeof packUrls === 'string' ? packUrls : ''
    if (parsePackUrls(nextValue).length > 0 && starterPackDismissed) {
      starterPackDismissed = false
      await orca.storage.set('starterPackDismissed', false).catch(() => undefined)
    }
    await orca.settings.set('packUrls', nextValue)
    packUrlsText = nextValue
    return syncConfiguredPacks()
  })
  orca.panels.handle('packs.addPackUrl', async ({ url }) => {
    const cleaned = url.trim()
    if (!cleaned) {
      throw new Error('Pack Git URL or local folder path is required.')
    }
    const normalizedNew = normalizePackGitUrl(cleaned)
    const sourceKind = detectPackSourceKind(normalizedNew)
    const slug = packSlugFromUrl(normalizedNew)
    const existedBefore = sourceKind === 'git' ? existsSync(localPackDir(slug)) : true

    // Sync/locate first and validate pack structure before saving to settings.
    const synced = await syncPackSource(normalizedNew)
    const validation = validatePackDir(synced.dir)
    if (!validation.valid) {
      if (sourceKind === 'git' && !existedBefore && existsSync(synced.dir)) {
        rmSync(synced.dir, { recursive: true, force: true })
      }
      throw new Error(`Invalid agent pack (${slug}): ${validation.errors.join(' ')}`)
    }

    const configured = await readConfiguredPackUrls()
    const baseList =
      configured.length === 0 && usingStarterFallback && sourceKind !== 'starter'
        ? [STARTER_PACK_URL]
        : configured
    const already = baseList.some((u) => normalizePackGitUrl(u) === normalizedNew)
    const entryToSave = sourceKind === 'local' ? synced.dir : sourceKind === 'starter' ? STARTER_PACK_URL : cleaned
    const nextList = already ? baseList : [...baseList, entryToSave]
    if (sourceKind === 'starter' && starterPackDismissed) {
      starterPackDismissed = false
      await orca.storage.set('starterPackDismissed', false).catch(() => undefined)
    }
    const nextValue = nextList.join('\n')
    await orca.settings.set('packUrls', nextValue)
    packUrlsText = nextValue
    return syncConfiguredPacks()
  })
  orca.panels.handle('packs.removePackUrl', async ({ url }) => {
    const targetNorm = normalizePackGitUrl(url)
    const existing = await readConfiguredPackUrls()
    if (existing.length === 0 && isStarterPackUrl(targetNorm)) {
      starterPackDismissed = true
      await orca.storage.set('starterPackDismissed', true).catch(() => undefined)
      return syncConfiguredPacks()
    }
    const nextList = existing.filter(
      (u) => u.trim() !== url.trim() && normalizePackGitUrl(u) !== targetNorm
    )
    if (nextList.length === 0) {
      starterPackDismissed = true
      await orca.storage.set('starterPackDismissed', true).catch(() => undefined)
    }
    const nextValue = nextList.join('\n')
    await orca.settings.set('packUrls', nextValue)
    packUrlsText = nextValue
    return syncConfiguredPacks()
  })
  orca.panels.handle('packs.setPrimaryPack', async ({ url }) => {
    const targetNorm = normalizePackGitUrl(url)
    const configured = await readConfiguredPackUrls()
    const currentList = configured.length === 0 && usingStarterFallback ? [STARTER_PACK_URL] : configured
    const matched = currentList.find((u) => u.trim() === url.trim() || normalizePackGitUrl(u) === targetNorm)
    if (!matched) {
      throw new Error(`Pack not found in configured list: ${url}`)
    }
    const rest = currentList.filter((u) => u !== matched)
    const nextList = [matched, ...rest]
    const nextValue = nextList.join('\n')
    await orca.settings.set('packUrls', nextValue)
    packUrlsText = nextValue
    loadCachedPacksFromDisk(nextList)
    publishSnapshot()
    return buildSnapshot()
  })
  orca.panels.handle('packs.createPack', async (req) => {
    const res = await scaffoldNewPack({
      name: req.name,
      targetDir: req.targetDir,
      initGit: req.initGit !== false
    })
    const configured = await readConfiguredPackUrls()
    const baseList = configured.length === 0 && usingStarterFallback ? [STARTER_PACK_URL] : configured
    const filtered = baseList.filter((u) => normalizePackGitUrl(u) !== res.dir)
    const setPrimary = req.setPrimary !== false
    const nextList = setPrimary ? [res.dir, ...filtered] : [...filtered, res.dir]
    const nextValue = nextList.join('\n')
    await orca.settings.set('packUrls', nextValue)
    packUrlsText = nextValue
    const snap = await syncConfiguredPacks()
    const message =
      `Created pack "${res.name}" at ${res.dir}` +
      (res.gitInitialized ? ` (git initialized${res.commitSha ? ` @ ${res.commitSha}` : ''})` : '') +
      (setPrimary ? ' and set as primary.' : '.')
    orca.log(message)
    return {
      snapshot: snap,
      dir: res.dir,
      slug: res.slug,
      gitInitialized: res.gitInitialized,
      message
    }
  })
  orca.panels.handle('packs.restoreStarterPack', async () => {
    starterPackDismissed = false
    await orca.storage.set('starterPackDismissed', false).catch(() => undefined)
    const configured = await readConfiguredPackUrls()
    if (configured.length > 0 && !configured.some((u) => isStarterPackUrl(u))) {
      const nextValue = [...configured, STARTER_PACK_URL].join('\n')
      await orca.settings.set('packUrls', nextValue)
      packUrlsText = nextValue
    }
    return syncConfiguredPacks()
  })
  orca.panels.handle('packs.startPackBotSetup', async (req) => {
    const installed = listInstalledOrcaBots()
    const existingPackBot = findInstalledPackBot(installed)
    let template = botsBySlug.get(PACK_BOT_SLUG) ?? botsBySlug.get('shipwright')
    let templatePackDir = template ? resolvePackDir(template.packSlug, template.packUrl) : ''
    if (!template) {
      const starterDir = resolveStarterPackDir()
      if (existsSync(starterDir)) {
        const starterLoaded = loadPackWithOverrides(starterDir, STARTER_PACK_SLUG, STARTER_PACK_URL)
        template = starterLoaded.bots.find((b) => b.slug === PACK_BOT_SLUG)
        templatePackDir = starterDir
      }
    }
    if (!template) {
      throw new Error('No Pack Bot template found in your configured packs or bundled starter pack.')
    }

    packBotOnboardingDismissed = false
    await orca.storage.set('packBotOnboardingDismissed', false).catch(() => undefined)

    if (existingPackBot) {
      markPackBotOnboardingCompleted()
      const syncRes = syncPackBotToHome({
        bot: botForAgent(template, existingPackBot.agent),
        botHomeDir: existingPackBot.folderPath,
        botName: existingPackBot.name,
        packDir: templatePackDir,
        agents: listAgents()
      })
      publishSnapshot()
      return {
        snapshot: buildSnapshot(),
        alreadyInstalled: true,
        message: `Pack Bot ("${existingPackBot.name}") is already installed and synced: ${syncRes.message}`
      }
    }

    await refreshReachableBots(2500)
    const remotePackBot = findReachablePackBot([], reachableBots)
    if (remotePackBot) {
      markPackBotOnboardingCompleted()
      publishSnapshot()
      return {
        snapshot: buildSnapshot(),
        alreadyInstalled: true,
        message: `Pack Bot ("${remotePackBot.name}") is already running on ${remotePackBot.linkedHost ?? 'a paired environment'}.`
      }
    }

    const harness = req?.harness?.trim() || template.harness || 'claude'
    registerPendingBotIntent({
      botName: 'Pack Bot',
      templateSlug: PACK_BOT_SLUG,
      host: hostname(),
      harness,
      ...(template.model ? { model: template.model } : {}),
      ...(template.effort ? { effort: template.effort } : {}),
      ...(template.maxParallelWorkers ? { maxParallelWorkers: template.maxParallelWorkers } : {}),
      skills: template.skills,
      automations: template.automations,
      soul: template.soul,
      acceptAnyNewBot: true,
      greetOnSync: true
    })
    startBotsIntentWatcher()
    refreshPendingCaptainFromDisk()
    publishSnapshot()
    return {
      snapshot: buildSnapshot(),
      alreadyInstalled: false,
      message:
        'Ready! Open Bots → New bot in Orca\'s left sidebar, enter Name "Pack Bot" and press Create. Agent Packs will automatically apply Pack Bot\'s template and wake it to greet you.'
    }
  })
  orca.panels.handle('packs.dismissPackBotOnboarding', async ({ dismissed }) => {
    packBotOnboardingDismissed = Boolean(dismissed)
    await orca.storage.set('packBotOnboardingDismissed', packBotOnboardingDismissed).catch(() => undefined)
    if (packBotOnboardingDismissed && pendingCaptain?.templateSlug === PACK_BOT_SLUG) {
      cancelDisplayedIntent()
    }
    publishSnapshot()
    return buildSnapshot()
  })
  orca.panels.handle('packs.select', async ({ slug }) => {
    selectedAgentSlug = slug ? slugify(slug) : null
    await orca.storage.set('selectedAgentSlug', selectedAgentSlug)
    publishSnapshot()
    return { selectedAgentSlug }
  })
  orca.panels.handle('packs.launch', async ({ slug, prompt }) => {
    return launchPackAgentInWorkspace(slug, prompt)
  })
  orca.panels.handle('packs.apply', async ({ slug, workspacePath }) => {
    return applyPackAgentToWorkspace(slug, workspacePath)
  })
  orca.panels.handle('packs.saveAgent', async (req) => {
    const pack = packsBySlug.get(req.packSlug)
    const status = packStatus.get(req.packSlug)
    if (!pack && !status) {
      throw new Error(`Unknown pack: ${req.packSlug}`)
    }
    const packDir = resolvePackDir(req.packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    const existingAgent = req.originalSlug ? agentsBySlug.get(slugify(req.originalSlug)) : undefined
    const saved = await saveAgentToPack({
      packDir,
      packSlug: req.packSlug,
      packUrl,
      originalSlug: req.originalSlug,
      input: {
        slug: req.slug,
        name: req.name,
        description: req.description,
        harness: req.harness,
        model: req.model,
        effort: req.effort,
        fallbacks: existingAgent?.fallbacks ?? [],
        skills: req.skills,
        mcp: req.mcp,
        args: existingAgent?.args ?? [],
        instructions: req.instructions
      }
    })
    const reloaded = loadPackWithOverrides(packDir, req.packSlug, packUrl)
    packsBySlug.set(req.packSlug, reloaded)
    const prev = packStatus.get(req.packSlug)
    const head = await readPackHeadInfo(packDir)
    packStatus.set(
      req.packSlug,
      buildPackSummaryEntry({
        slug: req.packSlug,
        url: packUrl,
        dir: packDir,
        loaded: reloaded,
        status: prev?.status === 'error' ? 'error' : 'ready',
        existing: prev,
        commitSha: head.commitSha,
        commitSubject: head.commitSubject,
        lastSyncedAt: Date.now(),
        ...(prev?.error ? { error: prev.error } : {})
      })
    )
    rebuildAgentIndex()
    publishSnapshot()
    orca.log(saved.message)
    return {
      snapshot: buildSnapshot(),
      ...saved
    }
  })
  orca.panels.handle('packs.saveSkill', async (req) => {
    const pack = packsBySlug.get(req.packSlug)
    const status = packStatus.get(req.packSlug)
    if (!pack && !status) {
      throw new Error(`Unknown pack: ${req.packSlug}`)
    }
    const packDir = resolvePackDir(req.packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    const saved = await saveSkillToPack({
      packDir,
      packSlug: req.packSlug,
      packUrl,
      input: {
        slug: req.slug,
        name: req.name,
        description: req.description,
        content: req.content
      }
    })
    const reloaded = loadPackWithOverrides(packDir, req.packSlug, packUrl)
    packsBySlug.set(req.packSlug, reloaded)
    const prev = packStatus.get(req.packSlug)
    const head = await readPackHeadInfo(packDir)
    packStatus.set(
      req.packSlug,
      buildPackSummaryEntry({
        slug: req.packSlug,
        url: packUrl,
        dir: packDir,
        loaded: reloaded,
        status: prev?.status === 'error' ? 'error' : 'ready',
        existing: prev,
        commitSha: head.commitSha,
        commitSubject: head.commitSubject,
        lastSyncedAt: Date.now(),
        ...(prev?.error ? { error: prev.error } : {})
      })
    )
    rebuildAgentIndex()
    publishSnapshot()
    orca.log(saved.message)
    return {
      snapshot: buildSnapshot(),
      ...saved
    }
  })
  orca.panels.handle('packs.resetAgentOverride', async ({ packSlug, slug }) => {
    removeLocalAgentOverride(packSlug, slugify(slug))
    const urls = await readConfiguredPackUrls()
    loadCachedPacksFromDisk(urls)
    publishSnapshot()
    return buildSnapshot()
  })
  orca.panels.handle('packs.saveBot', async (req) => {
    const pack = packsBySlug.get(req.packSlug)
    const status = packStatus.get(req.packSlug)
    if (!pack && !status) {
      throw new Error(`Unknown pack: ${req.packSlug}`)
    }
    const packDir = resolvePackDir(req.packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    const existingBot = req.originalSlug ? botsBySlug.get(slugify(req.originalSlug)) : undefined
    const saved = await saveBotToPack({
      packDir,
      packSlug: req.packSlug,
      packUrl,
      originalSlug: req.originalSlug,
      input: {
        slug: req.slug,
        name: req.name,
        description: req.description,
        harness: req.harness,
        model: req.model,
        effort: req.effort,
        maxParallelWorkers: req.maxParallelWorkers ?? existingBot?.maxParallelWorkers,
        skills: req.skills,
        automations: req.automations,
        soul: req.soul
      }
    })
    const reloaded = loadPackWithOverrides(packDir, req.packSlug, packUrl)
    packsBySlug.set(req.packSlug, reloaded)
    const prev = packStatus.get(req.packSlug)
    const head = await readPackHeadInfo(packDir)
    packStatus.set(
      req.packSlug,
      buildPackSummaryEntry({
        slug: req.packSlug,
        url: packUrl,
        dir: packDir,
        loaded: reloaded,
        status: prev?.status === 'error' ? 'error' : 'ready',
        existing: prev,
        commitSha: head.commitSha,
        commitSubject: head.commitSubject,
        lastSyncedAt: Date.now(),
        ...(prev?.error ? { error: prev.error } : {})
      })
    )
    rebuildAgentIndex()
    publishSnapshot()
    orca.log(saved.message)
    return {
      snapshot: buildSnapshot(),
      ...saved
    }
  })
  orca.panels.handle('packs.resetBotOverride', async ({ packSlug, slug }) => {
    removeLocalBotOverride(packSlug, slugify(slug))
    const urls = await readConfiguredPackUrls()
    loadCachedPacksFromDisk(urls)
    publishSnapshot()
    return buildSnapshot()
  })
  orca.panels.handle('packs.retryPendingSync', async ({ packSlug }) => {
    const pack = packsBySlug.get(packSlug)
    const status = packStatus.get(packSlug)
    if (!pack && !status) throw new Error(`Unknown pack: ${packSlug}`)
    const packDir = resolvePackDir(packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    const res = await retryPendingOverrides({ packDir, packSlug, packUrl })
    const reloaded = loadPackWithOverrides(packDir, packSlug, packUrl)
    packsBySlug.set(packSlug, reloaded)
    const head = await readPackHeadInfo(packDir)
    packStatus.set(
      packSlug,
      buildPackSummaryEntry({
        slug: packSlug,
        url: packUrl,
        dir: packDir,
        loaded: reloaded,
        status: 'ready',
        existing: packStatus.get(packSlug),
        commitSha: head.commitSha,
        commitSubject: head.commitSubject,
        lastSyncedAt: Date.now()
      })
    )
    rebuildAgentIndex()
    publishSnapshot()
    orca.log(res.message)
    return { snapshot: buildSnapshot(), pushed: res.pushed, message: res.message }
  })
  orca.panels.handle('packs.makeItMine', async ({ packSlug, repoName, targetUrl }) => {
    const pack = packsBySlug.get(packSlug)
    const status = packStatus.get(packSlug)
    if (!pack && !status) throw new Error(`Unknown pack: ${packSlug}`)
    const packDir = resolvePackDir(packSlug)
    const upstreamUrl = pack?.url ?? status?.url ?? ''
    const made = await makePackMine({ packDir, packSlug, upstreamUrl, repoName, targetUrl })
    // Switch configured packUrls from the upstream template URL to the user's new private pack URL.
    const existingUrls = await readConfiguredPackUrls()
    const targetNorm = normalizePackGitUrl(upstreamUrl)
    const replaced = existingUrls.map((u) =>
      normalizePackGitUrl(u) === targetNorm ? made.newUrl : u
    )
    if (!replaced.some((u) => normalizePackGitUrl(u) === normalizePackGitUrl(made.newUrl))) {
      replaced.push(made.newUrl)
    }
    const nextValue = replaced.join('\n')
    await orca.settings.set('packUrls', nextValue)
    packUrlsText = nextValue
    writeAccessCache.set(normalizePackGitUrl(made.newUrl), { canPush: true, checkedAt: Date.now() })
    const snap = await syncConfiguredPacks()
    orca.log(made.message)
    return {
      snapshot: snap,
      newUrl: made.newUrl,
      newPackSlug: made.newPackSlug,
      upstreamUrl: made.upstreamUrl,
      message: made.message
    }
  })
  orca.panels.handle('packs.setUpdatePolicy', async ({ packSlug, updatePolicy }) => {
    const pack = packsBySlug.get(packSlug)
    const status = packStatus.get(packSlug)
    if (!pack && !status) throw new Error(`Unknown pack: ${packSlug}`)
    const packDir = resolvePackDir(packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    await savePackMeta({
      packDir,
      packSlug,
      packUrl,
      patch: { updatePolicy },
      commitMsg: `Set upstream update policy to ${updatePolicy}`
    })
    return syncConfiguredPacks()
  })
  orca.panels.handle('packs.togglePin', async ({ packSlug, kind, slug, pinned }) => {
    const pack = packsBySlug.get(packSlug)
    const status = packStatus.get(packSlug)
    if (!pack && !status) throw new Error(`Unknown pack: ${packSlug}`)
    const packDir = resolvePackDir(packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    const cleanSlug = slugify(slug)
    const current = readPackMeta(packDir, packSlug)
    const list = kind === 'agent' ? [...current.pinnedAgents] : [...current.pinnedBots]
    const nextList = pinned
      ? Array.from(new Set([...list, cleanSlug])).sort()
      : list.filter((s) => s !== cleanSlug)
    await savePackMeta({
      packDir,
      packSlug,
      packUrl,
      patch: kind === 'agent' ? { pinnedAgents: nextList } : { pinnedBots: nextList },
      commitMsg: `${pinned ? 'Pin' : 'Unpin'} ${kind} ${cleanSlug}`
    })
    const upstream = await checkUpstreamUpdates({ packDir, packSlug, packUrl })
    const reloaded = loadPackWithOverrides(packDir, packSlug, packUrl)
    packsBySlug.set(packSlug, reloaded)
    const head = await readPackHeadInfo(packDir)
    packStatus.set(
      packSlug,
      buildPackSummaryEntry({
        slug: packSlug,
        url: packUrl,
        dir: packDir,
        loaded: reloaded,
        status: 'ready',
        existing: packStatus.get(packSlug),
        commitSha: head.commitSha,
        commitSubject: head.commitSubject,
        upstreamHeadSha: upstream.upstreamHeadSha,
        upstreamUpdates: upstream.updates,
        upstreamSkipped: upstream.skipped,
        upstreamError: upstream.error
      })
    )
    rebuildAgentIndex()
    publishSnapshot()
    return buildSnapshot()
  })
  orca.panels.handle('packs.acceptUpstreamUpdates', async ({ packSlug, paths, conflictResolution }) => {
    const pack = packsBySlug.get(packSlug)
    const status = packStatus.get(packSlug)
    if (!pack && !status) throw new Error(`Unknown pack: ${packSlug}`)
    const packDir = resolvePackDir(packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    const applied = await applyUpstreamUpdates({
      packDir,
      packSlug,
      packUrl,
      paths,
      conflictResolution
    })
    const upstream = await checkUpstreamUpdates({ packDir, packSlug, packUrl })
    const reloaded = loadPackWithOverrides(packDir, packSlug, packUrl)
    packsBySlug.set(packSlug, reloaded)
    const head = await readPackHeadInfo(packDir)
    packStatus.set(
      packSlug,
      buildPackSummaryEntry({
        slug: packSlug,
        url: packUrl,
        dir: packDir,
        loaded: reloaded,
        status: 'ready',
        existing: packStatus.get(packSlug),
        commitSha: head.commitSha,
        commitSubject: head.commitSubject,
        lastSyncedAt: Date.now(),
        upstreamHeadSha: upstream.upstreamHeadSha,
        upstreamUpdates: upstream.updates,
        upstreamSkipped: upstream.skipped,
        upstreamError: upstream.error
      })
    )
    rebuildAgentIndex()
    publishSnapshot()
    orca.log(applied.message)
    return {
      snapshot: buildSnapshot(),
      appliedPaths: applied.appliedPaths,
      skippedPinned: applied.skippedPinned,
      conflictsRemaining: applied.conflictsRemaining,
      pushed: applied.pushed,
      message: applied.message
    }
  })
  orca.panels.handle('packs.skipUpstreamUpdates', async ({ packSlug }) => {
    const pack = packsBySlug.get(packSlug)
    const status = packStatus.get(packSlug)
    if (!pack && !status) throw new Error(`Unknown pack: ${packSlug}`)
    const packDir = resolvePackDir(packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    await skipUpstreamUpdates({ packDir, packSlug, packUrl })
    const upstream = await checkUpstreamUpdates({ packDir, packSlug, packUrl })
    const reloaded = loadPackWithOverrides(packDir, packSlug, packUrl)
    packsBySlug.set(packSlug, reloaded)
    const head = await readPackHeadInfo(packDir)
    packStatus.set(
      packSlug,
      buildPackSummaryEntry({
        slug: packSlug,
        url: packUrl,
        dir: packDir,
        loaded: reloaded,
        status: 'ready',
        existing: packStatus.get(packSlug),
        commitSha: head.commitSha,
        commitSubject: head.commitSubject,
        upstreamHeadSha: upstream.upstreamHeadSha,
        upstreamUpdates: upstream.updates,
        upstreamSkipped: upstream.skipped,
        upstreamError: upstream.error
      })
    )
    rebuildAgentIndex()
    publishSnapshot()
    return buildSnapshot()
  })

  async function resolveProjectContext(explicitProjectName?: string): Promise<{
    projectName?: string
    repoPath?: string
  }> {
    if (explicitProjectName?.trim()) {
      const wanted = explicitProjectName.trim()
      const matchedWs = [...workspacesById.values()].find(
        (ws) =>
          basename(ws.path).toLowerCase() === wanted.toLowerCase() ||
          ws.name.toLowerCase() === wanted.toLowerCase()
      )
      return {
        projectName: wanted,
        ...(matchedWs?.path ? { repoPath: matchedWs.path } : {})
      }
    }
    const ctx = await orca.host.call('workspace.readContext').catch(() => null)
    const wsId = ctx?.workspaceId ?? activeContext?.workspaceId
    const rawWsPath =
      (wsId ? workspacesById.get(wsId)?.path : undefined) ??
      extractWorkspacePathFromId(wsId) ??
      undefined
    if (isBotFolderWorkspace(wsId, rawWsPath)) {
      return {}
    }
    const projName = resolveActiveProjectName(wsId) ?? ctx?.displayName ?? activeContext?.displayName
    return {
      ...(projName ? { projectName: projName } : {}),
      ...(rawWsPath ? { repoPath: rawWsPath } : {})
    }
  }

  async function handleSyncOrCreateBot(args: {
    slug: string
    botFolder?: string
    projectName?: string
  }) {
    const bot = botsBySlug.get(slugify(args.slug))
    if (!bot) {
      throw new Error(`Unknown pack bot: ${args.slug}`)
    }
    const packDir = resolvePackDir(bot.packSlug, bot.packUrl)
    if (!existsSync(packDir)) {
      throw new Error(`Pack "${bot.packSlug}" is not available locally yet. Sync packs first.`)
    }
    const proj = await resolveProjectContext(args.projectName)
    const installed = listInstalledOrcaBots()
    const target =
      (args.botFolder ? installed.find((b) => b.folder === args.botFolder || b.folderPath === args.botFolder) : null) ??
      findMatchingInstalledBot(installed, bot, proj.projectName)

    const suggestedName = suggestedProjectBotName(bot, proj.projectName)
    if (!target) {
      return {
        snapshot: buildSnapshot(),
        synced: false,
        needsUiCreation: true,
        suggestedName,
        harness: bot.harness,
        message:
          `Orca requires creating new bots from the Bots sidebar ("New bot") because bots.create is owner-only. ` +
          `Create a bot named "${suggestedName}" using "${bot.harness}", then click "Sync bot from pack" to apply its SOUL.md, skills, and settings.`
      }
    }

    // Preserve an existing bot's synced project unless the caller explicitly specifies a new projectName.
    const preferredProjectName = args.projectName?.trim() || target.syncedProject || proj.projectName
    let effectiveProject: { name: string; path?: string } | undefined
    if (preferredProjectName) {
      const resolvedPref =
        preferredProjectName === proj.projectName
          ? proj
          : await resolveProjectContext(preferredProjectName)
      effectiveProject = {
        name: preferredProjectName,
        ...(resolvedPref.repoPath ? { path: resolvedPref.repoPath } : {})
      }
    }

    const fitted = botForAgent(bot, target.agent)
    const res = syncPackBotToHome({
      bot: fitted,
      botHomeDir: target.folderPath,
      botName: target.name,
      packDir,
      project: effectiveProject,
      agents: listAgents()
    })
    const autoRes = await syncBotAutomations({
      bot: fitted,
      botName: target.name,
      botId: target.id,
      botAgent: target.agent,
      project: effectiveProject
    })
    const extraParts: string[] = []
    if (autoRes.created.length > 0) {
      extraParts.push(`Registered automation(s): ${autoRes.created.join(', ')}`)
    }
    if (autoRes.updated.length > 0) {
      extraParts.push(`Updated automation(s): ${autoRes.updated.join(', ')}`)
    }
    if (autoRes.existing.length > 0 && autoRes.created.length === 0 && autoRes.updated.length === 0) {
      extraParts.push(`${autoRes.existing.length} automation(s) up to date`)
    }
    if (autoRes.warnings.length > 0) {
      extraParts.push(`Automation warning: ${autoRes.warnings[0]}`)
    }
    const message = extraParts.length > 0 ? `${res.message} ${extraParts.join('. ')}.` : res.message

    orca.log(message)
    publishSnapshot()
    return {
      snapshot: buildSnapshot(),
      synced: true,
      suggestedName: target.name,
      harness: bot.harness,
      botFolder: target.folderPath,
      automationsCreated: autoRes.created.length,
      automationsUpdated: autoRes.updated.length,
      message
    }
  }

  async function recordBotProjectLinkInPack(args: {
    packSlug: string
    botFolder: string
    botName: string
    projectName: string
    repoPath?: string
    host?: string
    templateSlug?: string
  }): Promise<{ recorded: boolean; commitSha?: string }> {
    const pack = packsBySlug.get(args.packSlug)
    const status = packStatus.get(args.packSlug)
    if (!pack && !status) return { recorded: false }
    const packDir = resolvePackDir(args.packSlug)
    const packUrl = pack?.url ?? status?.url ?? ''
    const current = readPackMeta(packDir, args.packSlug)
    const linkEntry = {
      projectName: args.projectName,
      ...(args.repoPath ? { repoPath: args.repoPath } : {}),
      ...(args.host ? { host: args.host } : {}),
      botName: args.botName,
      ...(args.templateSlug ? { templateSlug: args.templateSlug } : {})
    }
    const nextLinks = {
      ...(current.botProjectLinks ?? {}),
      [args.botFolder]: linkEntry
    }
    try {
      const saved = await savePackMeta({
        packDir,
        packSlug: args.packSlug,
        packUrl,
        patch: { botProjectLinks: nextLinks },
        commitMsg: `Link bot ${args.botName} to project ${args.projectName}`
      })
      const head = await readPackHeadInfo(packDir)
      if (isStarterPackUrl(packUrl) || saved.pushed) {
        clearPendingBotProjectLinks(args.packSlug, [args.botFolder])
        return { recorded: true, ...(head.commitSha ? { commitSha: head.commitSha } : {}) }
      }
      queuePendingBotProjectLink(args.packSlug, args.botFolder, linkEntry)
      orca.log(
        `Bot project link for ${args.botFolder} queued locally (pack push failed: ${saved.error ?? 'unknown error'}). Will retry on next sync.`
      )
      return { recorded: false, ...(head.commitSha ? { commitSha: head.commitSha } : {}) }
    } catch (err) {
      queuePendingBotProjectLink(args.packSlug, args.botFolder, linkEntry)
      orca.log(
        `Bot project link for ${args.botFolder} queued locally (${err instanceof Error ? err.message : String(err)}).`
      )
      return { recorded: false }
    }
  }

  let inFlightIntentSync: Promise<boolean> | null = null

  function refreshPendingCaptainFromDisk(): PendingBotIntent[] {
    const now = Date.now()
    const raw = readPendingBotIntents()
    const fresh = raw.filter((item) => now - (item.createdAt || 0) <= 15 * 60_000)
    if (fresh.length !== raw.length) {
      for (const expired of raw) {
        if (!fresh.some((f) => f.id === expired.id)) {
          removePendingBotIntent(expired.id)
        }
      }
    }
    const current = fresh[0]
    const nextPending = toPendingCaptainSetup(current ? {
      ...current, harness: botsBySlug.get(current.templateSlug)?.harness ?? current.harness
    } : null)
    const changed = JSON.stringify(pendingCaptain) !== JSON.stringify(nextPending)
    pendingCaptain = nextPending
    if (changed) publishSnapshot()
    return fresh
  }

  function cancelDisplayedIntent(): void {
    const current = readPendingBotIntents().find((item) =>
      item.createdAt === pendingCaptain?.createdAt && item.botName === pendingCaptain.botName
    )
    if (current) removePendingBotIntent(current.id)
    refreshPendingCaptainFromDisk()
  }

  async function applySingleBotIntent(
    wanted: PendingBotIntent,
    matched: ReturnType<typeof listInstalledOrcaBots>[number]
  ): Promise<boolean> {
    const wantedSlug = slugify(wanted.templateSlug)
    let template =
      botsBySlug.get(wantedSlug) ??
      (wantedSlug === PACK_BOT_SLUG ? botsBySlug.get('shipwright') : undefined) ??
      (wantedSlug === 'shipwright' ? botsBySlug.get(PACK_BOT_SLUG) : undefined)
    let packDir = template ? resolvePackDir(template.packSlug, template.packUrl) : ''
    if (!template) {
      const starterDir = resolveStarterPackDir()
      if (existsSync(starterDir)) {
        const starterLoaded = loadPackWithOverrides(starterDir, STARTER_PACK_SLUG, STARTER_PACK_URL)
        template = starterLoaded.bots.find((b) => b.slug === wantedSlug)
        packDir = starterDir
      }
    }
    if (!template || !packDir || !existsSync(packDir) || hasStandbyBanner(matched.folderPath)) return false

    const botOverride: PackBot = {
      ...botForAgent(template, matched.agent || wanted.harness, {
        ...(wanted.model ? { model: wanted.model } : {}),
        ...(wanted.effort ? { effort: wanted.effort } : {})
      }),
      name: wanted.botName,
      ...(wanted.maxParallelWorkers ?? template.maxParallelWorkers
        ? { maxParallelWorkers: wanted.maxParallelWorkers ?? template.maxParallelWorkers }
        : {}),
      skills: wanted.skills ?? template.skills,
      automations: wanted.automations ? wanted.automations : template.automations,
      soul: wanted.soul && wanted.soul.trim() ? wanted.soul : template.soul
    }
    const projectScope = wanted.projectName
      ? { name: wanted.projectName, ...(wanted.repoPath ? { path: wanted.repoPath } : {}) }
      : undefined

    const res = syncPackBotToHome({
      bot: botOverride,
      botHomeDir: matched.folderPath,
      botName: matched.name,
      packDir,
      project: projectScope,
      agents: listAgents()
    })
    const autoRes = await syncBotAutomations({
      bot: botOverride,
      botName: matched.name,
      botId: matched.id,
      botAgent: matched.agent,
      project: projectScope
    }).catch(() => ({ created: [] as string[], updated: [] as string[], existing: [] as string[], warnings: [] as string[] }))

    let linkResult: { recorded: boolean; commitSha?: string } = { recorded: false }
    if (wanted.projectName) {
      linkResult = await recordBotProjectLinkInPack({
        packSlug: template.packSlug,
        botFolder: matched.folder,
        botName: matched.name,
        projectName: wanted.projectName,
        repoPath: wanted.repoPath,
        host: wanted.host,
        templateSlug: template.slug
      })
    }

    removePendingBotIntent(wanted.id)
    appendBotIntentResult({
      intentId: wanted.id,
      botName: matched.name,
      botFolder: matched.folder,
      botFolderPath: matched.folderPath,
      botId: matched.id,
      templateSlug: template.slug,
      ...(wanted.projectName ? { projectName: wanted.projectName } : {}),
      ...(wanted.repoPath ? { repoPath: wanted.repoPath } : {}),
      ...(wanted.host ? { host: wanted.host } : {}),
      writtenPaths: res.writtenPaths,
      automationsCreated: autoRes.created,
      automationsUpdated: autoRes.updated,
      linkRecorded: linkResult.recorded,
      packSlug: template.packSlug,
      ...(linkResult.commitSha ? { packCommitSha: linkResult.commitSha } : {}),
      syncedAt: Date.now()
    })

    if (template.slug === PACK_BOT_SLUG || template.slug === 'shipwright') {
      markPackBotOnboardingCompleted()
    }
    refreshPendingCaptainFromDisk()
    const scopeLabel = wanted.projectName ? ` for project ${wanted.projectName}` : ''
    orca.log(`Auto-synced bot "${matched.name}" (${template.slug})${scopeLabel}: ${res.message}`)
    publishSnapshot()
    scheduleFleetRefresh(100)
    await orca.host
      .call('notifications.show', {
        title: `Bot synced: ${matched.name}`,
        body: `Applied ${template.slug} SOUL.md, skills, settings, and automations${scopeLabel}.`
      })
      .catch(() => undefined)
    if (wanted.greetOnSync) {
      const greetBody =
        `Your Pack Bot template (SOUL.md, skills, and settings) has been applied by Agent Packs. ` +
        `Greet the user in one brief friendly message introducing yourself as Pack Bot and let them know ` +
        `they can ask you to set up any bot template for a project (for example: "Set up Captain for <repo>").`
      void runOrcaCli([
        'orchestration',
        'send',
        '--from',
        'plugin:local.agent-packs',
        '--to',
        `bot:${matched.id}`,
        '--type',
        'handoff',
        '--subject',
        'Pack Bot ready',
        '--body',
        greetBody,
        '--json'
      ])
        .then(() => {
          orca.log(`Woke "${matched.name}" (${matched.id}) to greet the user after applying Pack Bot template.`)
        })
        .catch((error) => {
          orca.log(
            `Failed to wake "${matched.name}" for initial greeting: ${error instanceof Error ? error.message : String(error)}`
          )
        })
    }
    if (wanted.notifyBot?.trim()) {
      const targetBot = wanted.notifyBot.trim()
      const commitInfo = linkResult.commitSha ? ` (pack commit ${linkResult.commitSha})` : ''
      const body =
        `Bot "${matched.name}" (folder=${matched.folder}, id=${matched.id}) has been created and synced from template "${template.slug}"` +
        `${scopeLabel}${commitInfo}. Proceed with post-create verification now.`
      void runOrcaCli([
        'orchestration',
        'send',
        '--from',
        'plugin:local.agent-packs',
        '--to',
        `bot:${targetBot}`,
        '--type',
        'handoff',
        '--subject',
        `Bot synced: ${matched.name}`,
        '--body',
        body,
        '--json'
      ])
        .then(() => {
          orca.log(`Notified bot "${targetBot}" that "${matched.name}" finished syncing.`)
        })
        .catch((error) => {
          orca.log(
            `Failed to notify bot "${targetBot}" after syncing "${matched.name}": ${error instanceof Error ? error.message : String(error)}`
          )
        })
    }
    return true
  }

  function tryAutoSyncPendingIntents(): Promise<boolean> {
    if (inFlightIntentSync) return inFlightIntentSync
    inFlightIntentSync = (async () => {
      const intents = refreshPendingCaptainFromDisk()
      if (intents.length === 0) return false
      const installed = listInstalledOrcaBots()
      if (installed.length === 0) return false
      const existingLinkedFolders = new Set<string>()
      for (const pack of packsBySlug.values()) {
        const meta = readPackMeta(pack.dir, pack.slug)
        for (const folder of Object.keys(meta.botProjectLinks ?? {})) {
          existingLinkedFolders.add(folder.toLowerCase())
        }
      }
      let anySynced = false
      for (const wanted of intents) {
        const matched = matchInstalledBotForIntent(wanted, installed, existingLinkedFolders)
        if (!matched) continue
        if (wanted.restoreBackupKey) {
          removePendingBotIntent(wanted.id)
          const restored = await backupService.applyRestoreIntent(wanted, matched).catch((error) => {
            orca.log(`Backup restore into "${matched.name}" failed: ${error instanceof Error ? error.message : String(error)}`)
            return false
          })
          refreshPendingCaptainFromDisk()
          publishSnapshot()
          if (restored) anySynced = true
          continue
        }
        const ok = await applySingleBotIntent(wanted, matched)
        if (ok) anySynced = true
      }
      return anySynced
    })().finally(() => {
      inFlightIntentSync = null
    })
    return inFlightIntentSync
  }

  const watchedBotsRoots = new Set<string>()
  function attachBotsRootWatchers(): void {
    for (const botsDir of orcaBotsRoots()) {
      if (watchedBotsRoots.has(botsDir) || !existsSync(botsDir)) continue
      try {
        const watcher = watch(botsDir, () => {
          if (!disposed) void tryAutoSyncPendingIntents()
        })
        watcher.on('error', () => {
          // Keep polling fallback active.
        })
        activeBotsFsWatchers.push(watcher)
        watchedBotsRoots.add(botsDir)
      } catch {
        // Polling fallback remains active.
      }
    }
  }

  function startBotsIntentWatcher(): void {
    if (!activeCaptainWatchTimer) {
      activeCaptainWatchTimer = setInterval(() => {
        if (disposed) return
        attachBotsRootWatchers()
        backupService.processTakeoverRequests()
        void tryAutoSyncPendingIntents()
      }, 750)
      activeCaptainWatchTimer.unref?.()
    }
    attachBotsRootWatchers()
  }

  orca.panels.handle('packs.createProjectBot', async (req) => handleSyncOrCreateBot(req))
  orca.panels.handle('packs.syncBot', async (req) => {
    const res = await handleSyncOrCreateBot(req)
    if (res.synced && res.botFolder) {
      const bot = botsBySlug.get(slugify(req.slug))
      const folderName = basename(res.botFolder)
      const installedAfter = listInstalledOrcaBots().find((b) => b.folder === folderName)
      const linkedProjName = req.projectName?.trim() || installedAfter?.syncedProject
      const proj = await resolveProjectContext(linkedProjName)
      if (bot && (linkedProjName || proj.projectName)) {
        await recordBotProjectLinkInPack({
          packSlug: bot.packSlug,
          botFolder: folderName,
          botName: res.suggestedName,
          projectName: linkedProjName || proj.projectName || '',
          repoPath: proj.repoPath,
          host: hostname(),
          templateSlug: bot.slug
        })
      }
    }
    return res
  })
  orca.panels.handle('packs.prepareProjectCaptain', async (req) => {
    const cleanProject = req.projectName.trim()
    if (!cleanProject) throw new Error('Select a project first.')
    const template = botsBySlug.get(slugify(req.templateSlug))
    if (!template) throw new Error(`Unknown pack bot: ${req.templateSlug}`)
    const botName = req.botName.trim() || suggestedProjectBotName(template, cleanProject)
    if (listInstalledOrcaBots().some((bot) => bot.name.toLowerCase() === botName.toLowerCase())) {
      throw new Error(`A bot named "${botName}" already exists. Choose another name or sync the existing bot.`)
    }
    const intent = registerPendingBotIntent({
      botName,
      templateSlug: template.slug,
      projectName: cleanProject,
      ...(req.repoPath ? { repoPath: req.repoPath } : {}),
      host: req.host || hostname(),
      harness: template.harness,
      ...(req.model ? { model: req.model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      ...(req.maxParallelWorkers ? { maxParallelWorkers: req.maxParallelWorkers } : {}),
      skills: req.skills,
      automations: req.automations,
      soul: req.soul
    })
    startBotsIntentWatcher()
    await tryAutoSyncPendingIntents()
    if (readBotIntentResults().some((result) => result.intentId === intent.id && !result.error)) {
      return {
        snapshot: buildSnapshot(),
        syncedImmediately: true,
        existingBotName: botName,
        message: `Synced bot "${botName}" for ${cleanProject}.`
      }
    }
    publishSnapshot()
    return {
      snapshot: buildSnapshot(),
      syncedImmediately: false,
      message:
        `Watching ~/.orca/bots for "${botName}". Click New bot in Orca's Bots sidebar, enter Name: "${botName}" and Agent: "${template.harness}", and press Create — SOUL.md, skills, settings, and automations will sync automatically.`
    }
  })
  orca.panels.handle('packs.cancelPendingCaptain', () => {
    cancelDisplayedIntent()
    publishSnapshot()
    return buildSnapshot()
  })
  orca.panels.handle('packs.applyPendingBotIntents', async () => {
    const synced = await tryAutoSyncPendingIntents()
    return { synced, snapshot: buildSnapshot() }
  })
  orca.panels.handle('packs.workspaceRecords', (req) => ({
    host: hostname(),
    records: listWorkspaceRecords({
      workspacePath: req?.workspacePath,
      limit: req?.limit
    })
  }))

  // Fleet RPC bridge.
  orca.hooks.on('terminal.send', (event, next) => {
    const handled = backupService.handleTerminalSend(event.text)
    return handled ?? next(event)
  })

  orca.panels.handle('backups.syncNow', async () => {
    await backupService.runBackupCycle()
    return buildSnapshot()
  })

  orca.panels.handle('backups.takeover', async ({ botKey, machine }) => {
    const res = machine ? await backupService.takeoverOn(botKey, machine) : await backupService.takeover(botKey)
    return { snapshot: buildSnapshot(), ...res }
  })

  orca.panels.handle('fleet.state', () => {
    if (fleetSnapshot.updatedAt === 0) {
      scheduleFleetRefresh(50)
    }
    return fleetSnapshot
  })
  orca.panels.handle('fleet.refresh', () => refreshFleetSnapshot())
  orca.panels.handle('fleet.setSummaryOpen', ({ open }) => {
    fleetSnapshot = { ...fleetSnapshot, summaryPopoverOpen: Boolean(open) }
    publishFleetSnapshot()
    return fleetSnapshot
  })
  orca.panels.handle('fleet.openThread', async (req) => {
    if (fleetWorkspacesById.size === 0) {
      await refreshWorkspaces(1200)
    }
    return openFleetWorkerThread({
      req,
      workspaces: [...fleetWorkspacesById.values()],
      focusTerminal: orca.host.has('terminal.focus')
        ? (terminalId) => orca.host.call('terminal.focus', { terminalId })
        : undefined,
      openWorkspace: orca.host.has('workspace.open')
        ? (workspaceId) => orca.host.call('workspace.open', { workspaceId })
        : undefined
    })
  })
  orca.panels.handle('fleet.answerGate', async (req) => {
    const res = await resolveFleetGate({ req })
    const updated = await refreshFleetSnapshot()
    orca.log(res.message)
    return {
      resolved: res.resolved,
      snapshot: updated,
      message: res.message
    }
  })

  // Command palette entries.
  async function openPacksPanelWindow(): Promise<boolean> {
    const candidates = [
      'orca',
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      `${process.env.HOME ?? ''}/.local/bin/orca`
    ]
    for (const bin of candidates) {
      if (!bin) continue
      try {
        await execFileAsync(bin, ['plugin', 'open', 'local.agent-packs', '--panel', 'packs'], {
          timeout: 5000
        })
        return true
      } catch {
        // Try next candidate.
      }
    }
    return false
  }

  orca.commands.register('open-panel', async () => {
    const opened = await openPacksPanelWindow()
    if (!opened) {
      await orca.host.call('notifications.show', {
        title: 'Agent Packs',
        body: 'Open the Agent Packs tab in the right sidebar activity bar.'
      })
    }
    return { opened }
  })
  orca.commands.register('open-fleet-summary', async () => {
    const nextOpen = !fleetSnapshot.summaryPopoverOpen
    fleetSnapshot = { ...fleetSnapshot, summaryPopoverOpen: nextOpen }
    publishFleetSnapshot()
    if (nextOpen) {
      await openPacksPanelWindow()
      void refreshFleetSnapshot()
    }
    return { summaryPopoverOpen: nextOpen }
  })
  orca.commands.register('sync-packs', async () => {
    const snap = await syncConfiguredPacks()
    await orca.host.call('notifications.show', {
      title: 'Agent Packs synced',
      body: `${snap.packs.length} pack(s), ${snap.agents.length} agent(s) ready.`
    })
    return { packs: snap.packs.length, agents: snap.agents.length }
  })

  orca.commands.register('apply-to-workspace', async () => {
    const agents = listAgents()
    if (agents.length === 0) {
      await orca.host.call('notifications.show', {
        title: 'Agent Packs',
        body: 'No agents loaded yet. Add a pack Git URL in the Agent Packs panel.'
      })
      return { applied: false, reason: 'no_agents' }
    }
    const defaultSetting = await orca.settings.get('defaultAgent').catch(() => '')
    const defaultSlug =
      typeof defaultSetting === 'string' && defaultSetting.trim() ? slugify(defaultSetting) : null
    const ctx = await orca.host.call('workspace.readContext').catch(() => null)
    const wsMatch = ctx
      ? matchAgentForWorkspace(
          {
            name: ctx.displayName,
            branch: ctx.branch,
            path: extractWorkspacePathFromId(ctx.workspaceId)
          },
          agents
        )
      : null
    const chosenSlug =
      (selectedAgentSlug && agentsBySlug.has(selectedAgentSlug) ? selectedAgentSlug : null) ??
      wsMatch?.slug ??
      (defaultSlug && agentsBySlug.has(defaultSlug) ? defaultSlug : null) ??
      agents[0].slug
    const result = await applyPackAgentToWorkspace(chosenSlug)
    await orca.host.call('notifications.show', {
      title: `Applied ${agentsBySlug.get(chosenSlug)?.name ?? chosenSlug} to workspace`,
      body: `Provisioned ${result.writtenPaths.join(', ')}`
    })
    return result
  })

  orca.commands.register('launch-from-pack', async () => {
    const agents = listAgents()
    if (agents.length === 0) {
      await orca.host.call('notifications.show', {
        title: 'Agent Packs',
        body: 'No agents loaded yet. Add a pack Git URL in Settings → Plugins → Agent Packs.'
      })
      return { launched: false, reason: 'no_agents' }
    }

    const defaultSetting = await orca.settings.get('defaultAgent').catch(() => '')
    const defaultSlug = typeof defaultSetting === 'string' && defaultSetting.trim()
      ? slugify(defaultSetting)
      : null

    // Pick selected agent in panel -> workspace prefix match -> defaultAgent setting -> first agent.
    const ctx = await orca.host.call('workspace.readContext').catch(() => null)
    const wsMatch = ctx
      ? matchAgentForWorkspace({ name: ctx.displayName, branch: ctx.branch }, agents)
      : null
    const chosenSlug =
      (selectedAgentSlug && agentsBySlug.has(selectedAgentSlug) ? selectedAgentSlug : null) ??
      wsMatch?.slug ??
      (defaultSlug && agentsBySlug.has(defaultSlug) ? defaultSlug : null) ??
      agents[0].slug

    const launched = await launchPackAgentInWorkspace(chosenSlug)
    await orca.host.call('notifications.show', {
      title: `Launched ${agentsBySlug.get(chosenSlug)?.name ?? chosenSlug}`,
      body: `Started in active workspace (${agentsBySlug.get(chosenSlug)?.harness}).`
    })
    return { launched: true, ...launched }
  })

  // Install optional agy CLI-Proxy shim (only when Agent Storage is present) + orca-pack-bot helper CLI.
  try {
    const shimRes = ensureAgyShim()
    const cliRes = ensureBotCli()
    if (shimRes.writtenFiles.length > 0 || shimRes.updatedProfiles.length > 0 || cliRes.writtenFiles.length > 0) {
      orca.log(
        `Provisioned ~/.orca-packs/bin helpers (${[...shimRes.writtenFiles, ...cliRes.writtenFiles].map((f) => basename(f)).join(', ') || 'up to date'})` +
          (shimRes.updatedProfiles.length > 0 ? `, updated PATH in ${shimRes.updatedProfiles.join(', ')}` : '')
      )
    }
  } catch (error) {
    orca.log(`Failed to provision helper shims: ${error instanceof Error ? error.message : String(error)}`)
  }

  // Background warmup (never blocks activate) + periodic multi-device sync + slow Fleet safety refresh.
  startBotsIntentWatcher()
  void refreshWorkspaces()
  void refreshReachableBots(2500).then(() => publishSnapshot())
  void syncConfiguredPacks().then(() => {
    if (!disposed) {
      void tryAutoSyncPendingIntents()
      void refreshFleetSnapshot()
    }
  })
  activePeriodicTimer = setInterval(() => {
    if (disposed) return
    void syncConfiguredPacks()
  }, PERIODIC_SYNC_INTERVAL_MS)
  activePeriodicTimer.unref?.()
  activeFleetTimer = setInterval(() => {
    if (disposed) return
    void refreshFleetSnapshot()
  }, FLEET_SAFETY_REFRESH_MS)
  activeFleetTimer.unref?.()
  void backupService.resolveIdentity()
  const backupStartup = setTimeout(() => {
    if (!disposed) void backupService.runBackupCycle()
  }, BOT_BACKUP_STARTUP_DELAY_MS)
  backupStartup.unref?.()
  activeBackupTimer = setInterval(() => {
    if (disposed) return
    void backupService.runBackupCycle()
  }, BOT_BACKUP_INTERVAL_MS)
  activeBackupTimer.unref?.()
  activeQuestionTimer = setInterval(() => {
    if (!disposed) void questionEscalator.scan()
  }, QUESTION_SCAN_INTERVAL_MS)
  activeQuestionTimer.unref?.()
}

export function deactivate(): void {
  activeDisposer?.()
  activeDisposer = null
}
