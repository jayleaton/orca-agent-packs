import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type IconName,
  type OrcaNode,
  type PanelContext
} from 'orca'
import type {
  BotAutomationSpec,
  BotBackupEntry,
  BotBackupsState,
  BotTakeoverTarget,
  FleetBotCounts,
  FleetBotGroup,
  FleetGateQuestion,
  FleetSnapshot,
  FleetWorkerRow,
  McpServerSpec,
  OrcaProjectSummary,
  PackAgentSummary,
  PackBotSummary,
  PacksSnapshot,
  PackSummary,
  UpstreamUpdatePolicy
} from './protocol'

const EMPTY_SNAPSHOT: PacksSnapshot = {
  packUrlsText: '',
  packs: [],
  usingStarterFallback: false,
  agentCollisions: [],
  agents: [],
  bots: [],
  installedBots: [],
  packBotOnboarding: {
    installed: false,
    dismissed: false,
    pending: false,
    templateAvailable: true,
    hasOtherBots: false
  },
  projects: [],
  pendingCaptain: null,
  backups: {
    enabled: false,
    hostName: '',
    peers: [],
    entries: [],
    lastCycleAt: 0,
    running: false,
    pendingTakeover: null
  },
  workspaceRecords: [],
  syncing: false,
  selectedAgentSlug: null,
  activeWorkspace: null
}

const EMPTY_FLEET: FleetSnapshot = {
  updatedAt: 0,
  counts: { running: 0, needsYou: 0, waiting: 0, failed: 0, doneToday: 0 },
  bots: [],
  hosts: [],
  quotaWarnings: [],
  packDrifts: [],
  summaryPopoverOpen: false
}

const UPDATE_POLICY_OPTIONS: { value: UpstreamUpdatePolicy; label: string }[] = [
  { value: 'notify', label: 'Ask me' },
  { value: 'auto', label: 'Merge automatically' },
  { value: 'off', label: 'Ignore' }
]

const HARNESS_OPTIONS = [
  { value: 'antigravity', label: 'Antigravity (agy)' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'opencode2', label: 'OpenCode 2' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'pi', label: 'Pi' },
  { value: 'omp', label: 'OMP' },
  { value: 'grok', label: 'Grok' }
]

const EFFORT_OPTIONS = [
  { value: '__default__', label: 'Harness default' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' }
]

interface AgentEditorDraft {
  mode: 'create' | 'edit' | 'duplicate'
  packSlug: string
  originalSlug?: string
  name: string
  slug: string
  description: string
  harness: string
  model: string
  effort: string
  skills: string[]
  mcpJson: string
  instructions: string
  hasLocalChanges: boolean
}

interface BotEditorDraft {
  mode: 'create' | 'edit' | 'duplicate'
  packSlug: string
  originalSlug?: string
  name: string
  slug: string
  description: string
  harness: string
  model: string
  effort: string
  skills: string[]
  automationsJson: string
  soul: string
  hasLocalChanges: boolean
}

interface SkillEditorDraft {
  packSlug: string
  slug: string
  description: string
  content: string
}

interface ProjectBotDraft {
  projectKey: string
  projectName: string
  repoPath: string
  host: string
  templateSlug: string
  botName: string
  harness: string
  model: string
  effort: string
  maxParallelWorkers: number
  skills: string[]
  automations: BotAutomationSpec[]
  soul: string
}

interface NewPackDraft {
  name: string
  targetDir: string
  initGit: boolean
  setPrimary: boolean
}

const snapshot = atom<PacksSnapshot>('packs-snapshot', EMPTY_SNAPSHOT)
const fleetState = atom<FleetSnapshot>('fleet-snapshot', EMPTY_FLEET)
const loading = atom(true)
const activeTab = atom<'fleet' | 'agents' | 'bots' | 'packs'>('active-tab', 'fleet')
const filterText = atom('filter', '')
const launchPrompt = atom('launch-prompt', '')
const newPackUrl = atom('new-pack-url', '')
const newPackDraft = atom<NewPackDraft | null>(null)
const busyAction = atom<string | null>(null)
const editorDraft = atom<AgentEditorDraft | null>(null)
const botEditorDraft = atom<BotEditorDraft | null>(null)
const skillEditorDraft = atom<SkillEditorDraft | null>(null)
const projectBotDraft = atom<ProjectBotDraft | null>(null)
const savingEditor = atom(false)
const notice = atom<{
  tone: 'success' | 'warning' | 'danger' | 'neutral'
  title?: string
  text: string
} | null>(null)

function formatElapsed(startedAt?: number, settledAt?: number): string {
  if (!startedAt) return '—'
  const end = settledAt ?? Date.now()
  const sec = Math.max(0, Math.floor((end - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return rem > 0 ? `${min}m ${rem}s` : `${min}m`
  const hr = Math.floor(min / 60)
  return `${hr}h ${min % 60}m`
}

function buildClientAgentRoster(agents: readonly PackAgentSummary[]): string {
  if (agents.length === 0) return '- (No agents loaded in pack)'
  return agents
    .map((a) => {
      const parts = [`harness \`${a.harness}\``]
      if (a.model) parts.push(`model \`${a.model}\``)
      if (a.effort) parts.push(`effort \`${a.effort}\``)
      const desc = a.description ? ` — ${a.description}` : ''
      return `- \`${a.slug}\` (**${a.name}**): ${parts.join(', ')}${desc}`
    })
    .join('\n')
}

function interpolateBotSoul(
  template: PackBotSummary,
  projectName: string,
  repoPath: string,
  agents: readonly PackAgentSummary[]
): string {
  const maxWorkers = template.maxParallelWorkers ?? 15
  return template.soul
    .replace(/\{\{project\}\}/g, projectName || 'this project')
    .replace(/\{\{repoPath\}\}/g, repoPath || '')
    .replace(/\{\{maxParallelWorkers\}\}/g, String(maxWorkers))
    .replace(/\{\{agentRoster\}\}/g, buildClientAgentRoster(agents))
}

function formatSyncTime(ts?: number): string {
  if (!ts) return 'never'
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return new Date(ts).toISOString()
  }
}

function slugifyClient(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

async function loadState(): Promise<void> {
  try {
    const [next, fleet] = await Promise.all([
      plugin.request('packs.panelOpened').catch(() => plugin.request('packs.state')),
      plugin.request('fleet.state').catch(() => EMPTY_FLEET)
    ])
    set(snapshot, next)
    set(fleetState, fleet)
    if (next.defaultTab) {
      set(activeTab, next.defaultTab)
    }
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Load failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(loading, false)
  }
}

async function refreshFleet(): Promise<void> {
  set(busyAction, 'fleet-refresh')
  try {
    const next = await plugin.request('fleet.refresh')
    set(fleetState, next)
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Fleet refresh failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function setFleetSummaryOpen(open: boolean): Promise<void> {
  try {
    const next = await plugin.request('fleet.setSummaryOpen', { open })
    set(fleetState, next)
  } catch {
    set(fleetState, { ...read(fleetState), summaryPopoverOpen: open })
  }
}

async function openWorkerThreadAction(req: {
  workspaceId?: string
  terminalId?: string
  worktreeName?: string
  environment?: string
  botName?: string
}): Promise<void> {
  set(busyAction, `open:${req.worktreeName ?? req.workspaceId ?? 'thread'}`)
  set(notice, null)
  try {
    const res = await plugin.request('fleet.openThread', req)
    if (!res.opened) {
      set(notice, {
        tone: 'warning',
        title: 'Thread not open',
        text: res.message
      })
    }
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Could not open thread',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function answerGateAction(gate: FleetGateQuestion, answer: string): Promise<void> {
  set(busyAction, `gate:${gate.itemNumber ?? gate.gateId ?? 'ask'}`)
  set(notice, null)
  try {
    const res = await plugin.request('fleet.answerGate', {
      source: gate.source,
      ...(gate.gateId ? { gateId: gate.gateId } : {}),
      ...(typeof gate.itemNumber === 'number' ? { itemNumber: gate.itemNumber } : {}),
      ...(gate.botName ? { botName: gate.botName } : {}),
      ...(gate.environment ? { environment: gate.environment } : {}),
      answer
    })
    set(fleetState, res.snapshot)
    set(notice, {
      tone: 'success',
      title: 'Answer sent',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Gate answer failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

function resolveBotTemplate(data: PacksSnapshot, templateSlug?: string): PackBotSummary | undefined {
  if (templateSlug) return data.bots.find((b) => b.slug === templateSlug)
  return data.bots.find((b) => b.slug === 'captain') ?? data.bots[0]
}

function defaultProjectFor(data: PacksSnapshot): OrcaProjectSummary | undefined {
  const projects = data.projects ?? []
  const gitProjects = projects.filter((p) => p.kind === 'git')
  return (
    gitProjects.find((p) => p.name === data.activeWorkspace?.projectName) ??
    gitProjects[0] ??
    projects[0]
  )
}

function buildBotDraftForTemplate(
  data: PacksSnapshot,
  template: PackBotSummary,
  project?: OrcaProjectSummary,
  overrides?: { projectKey?: string; projectName?: string; repoPath?: string; host?: string }
): ProjectBotDraft {
  const projectName =
    overrides?.projectName ?? project?.name ?? (data.activeWorkspace?.projectName || '')
  const cleanProjectName = projectName.trim()
  const repoPath = overrides?.repoPath ?? project?.path ?? ''
  const host = overrides?.host ?? project?.host ?? 'local'
  const key = overrides?.projectKey ?? (project ? `${project.hostId}:${project.id}` : '__custom__')
  return {
    projectKey: key,
    projectName,
    repoPath,
    host,
    templateSlug: template.slug,
    botName: cleanProjectName ? `${template.name} (${cleanProjectName})` : template.name,
    harness: template.harness,
    model: template.model ?? '',
    effort: template.effort ?? '__default__',
    maxParallelWorkers: template.maxParallelWorkers ?? 15,
    skills: [...template.skills],
    automations: template.automations.map((a) => ({
      ...a,
      prompt: a.prompt.replace(/\{\{project\}\}/g, cleanProjectName || 'this project')
    })),
    soul: interpolateBotSoul(template, cleanProjectName, repoPath, data.agents)
  }
}

function openNewProjectBot(templateSlug?: string): void {
  const data = read(snapshot)
  if (data.bots.length === 0) {
    openCreateBot()
    return
  }
  const template = resolveBotTemplate(data, templateSlug)
  if (!template) {
    openCreateBot()
    return
  }
  set(activeTab, 'bots')
  set(botEditorDraft, null)
  set(projectBotDraft, buildBotDraftForTemplate(data, template, defaultProjectFor(data)))
}

function selectBotTemplate(templateSlug: string): void {
  const data = read(snapshot)
  const current = read(projectBotDraft)
  const template = data.bots.find((b) => b.slug === templateSlug)
  if (!current || !template) return
  const proj =
    current.projectKey === '__custom__'
      ? undefined
      : (data.projects ?? []).find((p) => `${p.hostId}:${p.id}` === current.projectKey)
  set(
    projectBotDraft,
    buildBotDraftForTemplate(data, template, proj, {
      projectKey: current.projectKey,
      projectName: current.projectName,
      repoPath: proj?.path ?? current.repoPath,
      host: proj?.host ?? current.host
    })
  )
}

function selectBotProject(projectKey: string): void {
  const data = read(snapshot)
  const current = read(projectBotDraft)
  if (!current) return
  const template = resolveBotTemplate(data, current.templateSlug)
  if (!template) return
  if (projectKey === '__custom__') {
    set(
      projectBotDraft,
      buildBotDraftForTemplate(data, template, undefined, {
        projectKey: '__custom__',
        projectName: '',
        repoPath: '',
        host: 'local'
      })
    )
    return
  }
  const proj = (data.projects ?? []).find((p) => `${p.hostId}:${p.id}` === projectKey)
  if (!proj) return
  set(projectBotDraft, buildBotDraftForTemplate(data, template, proj))
}

function updateCustomProjectName(value: string): void {
  const data = read(snapshot)
  const current = read(projectBotDraft)
  if (!current) return
  const template = resolveBotTemplate(data, current.templateSlug)
  const cleanProjectName = value.trim()
  set(projectBotDraft, {
    ...current,
    projectName: value,
    botName: cleanProjectName && template ? `${template.name} (${cleanProjectName})` : (template?.name ?? current.botName),
    ...(template
      ? {
          automations: template.automations.map((a) => ({
            ...a,
            prompt: a.prompt.replace(/\{\{project\}\}/g, cleanProjectName || 'this project')
          })),
          soul: interpolateBotSoul(template, cleanProjectName, current.repoPath, data.agents)
        }
      : {})
  })
}

function installedBotMatchesTemplateProject(
  ib: PacksSnapshot['installedBots'][number],
  template: PackBotSummary,
  projectName: string
): boolean {
  const cleanProject = projectName.trim()
  if (!cleanProject) return false
  const projectLower = cleanProject.toLowerCase()
  const projectSlug = slugifyClient(cleanProject)
  const expectedName = `${template.name} (${cleanProject})`
  const expectedNameSlug = slugifyClient(expectedName)
  const expectedFolder = `${template.slug}-${projectSlug}`
  const folder = ib.folder.toLowerCase()
  const templateMatches = ib.syncedBotSlug
    ? ib.syncedBotSlug === template.slug
    : slugifyClient(ib.name) === expectedNameSlug ||
      folder === expectedFolder ||
      (folder.startsWith(`${template.slug}-`) && folder.endsWith(`-${projectSlug}`))
  if (!templateMatches) return false
  const linkedProject = (ib.linkedProject ?? ib.syncedProject)?.trim().toLowerCase()
  if (linkedProject) return linkedProject === projectLower
  return (
    ib.name.trim().toLowerCase() === expectedName.toLowerCase() ||
    slugifyClient(ib.name) === expectedNameSlug ||
    folder === expectedFolder
  )
}

function findExistingTemplateProjectBot(
  data: PacksSnapshot,
  template: PackBotSummary,
  projectName: string
): PacksSnapshot['installedBots'][number] | undefined {
  return data.installedBots.find((ib) =>
    installedBotMatchesTemplateProject(ib, template, projectName)
  )
}

async function prepareProjectBotAction(): Promise<void> {
  const draft = read(projectBotDraft)
  if (!draft) return
  const data = read(snapshot)
  const template = resolveBotTemplate(data, draft.templateSlug)
  if (!template) {
    set(notice, { tone: 'danger', title: 'Template not found', text: `Pack bot template "${draft.templateSlug}" is no longer loaded.` })
    return
  }
  if (!draft.projectName.trim()) {
    set(notice, { tone: 'danger', title: 'Select a project', text: 'Choose a project for this bot.' })
    return
  }
  const existing = findExistingTemplateProjectBot(data, template, draft.projectName)
  if (existing) {
    set(notice, {
      tone: 'warning',
      title: 'Bot already exists',
      text: `${existing.name} already covers ${template.name} for ${draft.projectName.trim()}.`
    })
    return
  }
  set(savingEditor, true)
  set(notice, null)
  try {
    const res = await plugin.request('packs.prepareProjectCaptain', {
      templateSlug: template.slug,
      botName: draft.botName.trim() || `${template.name} (${draft.projectName.trim()})`,
      projectName: draft.projectName.trim(),
      ...(draft.repoPath.trim() ? { repoPath: draft.repoPath.trim() } : {}),
      host: draft.host,
      harness: template.harness,
      ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
      ...(draft.effort && draft.effort !== '__default__' ? { effort: draft.effort } : {}),
      maxParallelWorkers: draft.maxParallelWorkers,
      skills: draft.skills,
      automations: draft.automations,
      soul: draft.soul
    })
    set(snapshot, res.snapshot)
    set(projectBotDraft, null)
    set(notice, {
      tone: res.syncedImmediately ? 'success' : 'warning',
      title: res.syncedImmediately ? `${template.name} synced` : 'Watching for new bot',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Bot setup failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

async function cancelPendingCaptainAction(): Promise<void> {
  set(busyAction, 'cancel-pending')
  try {
    const next = await plugin.request('packs.cancelPendingCaptain')
    set(snapshot, next)
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Cancel failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function makePackMineAction(pack: PackSummary): Promise<void> {
  set(busyAction, `mine:${pack.slug}`)
  set(notice, null)
  try {
    const res = await plugin.request('packs.makeItMine', { packSlug: pack.slug })
    set(snapshot, res.snapshot)
    set(notice, {
      tone: 'success',
      title: 'Created your private pack',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Make it mine failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function setPackUpdatePolicy(packSlug: string, updatePolicy: UpstreamUpdatePolicy): Promise<void> {
  set(busyAction, `policy:${packSlug}`)
  set(notice, null)
  try {
    const next = await plugin.request('packs.setUpdatePolicy', { packSlug, updatePolicy })
    set(snapshot, next)
    set(notice, {
      tone: 'success',
      title: 'Update policy saved',
      text: `Upstream updates for ${packSlug} set to "${updatePolicy}".`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Policy update failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function toggleItemPin(
  packSlug: string,
  kind: 'agent' | 'bot',
  slug: string,
  pinned: boolean
): Promise<void> {
  set(busyAction, `pin:${kind}:${slug}`)
  set(notice, null)
  try {
    const next = await plugin.request('packs.togglePin', { packSlug, kind, slug, pinned })
    set(snapshot, next)
    set(notice, {
      tone: 'neutral',
      title: pinned ? 'Pinned (Keep mine)' : 'Unpinned',
      text: pinned
        ? `"${slug}" will be skipped during upstream merges.`
        : `"${slug}" can now receive upstream updates.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Pin failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function acceptUpstreamAction(
  packSlug: string,
  opts?: { paths?: string[]; conflictResolution?: 'keep-mine' | 'use-upstream' }
): Promise<void> {
  set(busyAction, `accept:${packSlug}`)
  set(notice, null)
  try {
    const res = await plugin.request('packs.acceptUpstreamUpdates', {
      packSlug,
      ...(opts?.paths ? { paths: opts.paths } : {}),
      ...(opts?.conflictResolution ? { conflictResolution: opts.conflictResolution } : {})
    })
    set(snapshot, res.snapshot)
    set(notice, {
      tone: res.conflictsRemaining.length > 0 ? 'warning' : res.pushed ? 'success' : 'warning',
      title: res.conflictsRemaining.length > 0 ? 'Conflicts need resolution' : 'Upstream updates applied',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Accept failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function skipUpstreamAction(packSlug: string): Promise<void> {
  set(busyAction, `skip:${packSlug}`)
  set(notice, null)
  try {
    const next = await plugin.request('packs.skipUpstreamUpdates', { packSlug })
    set(snapshot, next)
    set(notice, {
      tone: 'neutral',
      title: 'Upstream update skipped',
      text: `Skipped current upstream changes for ${packSlug}.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Skip failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function retryPendingSyncAction(packSlug: string): Promise<void> {
  set(busyAction, `retry:${packSlug}`)
  set(notice, null)
  try {
    const res = await plugin.request('packs.retryPendingSync', { packSlug })
    set(snapshot, res.snapshot)
    set(notice, {
      tone: res.pushed ? 'success' : 'warning',
      title: res.pushed ? 'Pending edits synced' : 'Still pending sync',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Retry failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

function openCreateSkill(packSlug: string): void {
  set(activeTab, 'packs')
  set(skillEditorDraft, {
    packSlug,
    slug: '',
    description: '',
    content: ''
  })
}

async function saveSkillDraft(): Promise<void> {
  const draft = read(skillEditorDraft)
  if (!draft) return
  const slug = slugifyClient(draft.slug)
  if (!slug) {
    set(notice, { tone: 'danger', title: 'Missing skill name', text: 'Enter a skill slug (e.g. github-git).' })
    return
  }
  set(savingEditor, true)
  set(notice, null)
  try {
    const res = await plugin.request('packs.saveSkill', {
      packSlug: draft.packSlug,
      slug,
      description: draft.description.trim(),
      content: draft.content
    })
    set(snapshot, res.snapshot)
    set(skillEditorDraft, null)
    set(notice, {
      tone: res.pushed ? 'success' : 'warning',
      title: res.pushed ? 'Skill saved & pushed' : 'Skill saved pending sync',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Save skill failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

async function syncPacks(): Promise<void> {
  set(busyAction, 'sync')
  set(notice, null)
  try {
    const next = await plugin.request('packs.sync')
    set(snapshot, next)
    const failed = next.packs.filter((p) => p.status === 'error')
    if (failed.length > 0) {
      set(notice, {
        tone: 'danger',
        title: 'Sync completed with errors',
        text: `${failed.length} pack(s) failed to sync. See the Packs tab.`
      })
    } else {
      set(notice, {
        tone: 'success',
        title: 'Synced',
        text: `Synced ${next.packs.length} pack(s), ${next.agents.length} agent(s), ${next.bots.length} bot(s).`
      })
    }
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Sync error',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function addPackSource(): Promise<void> {
  const url = read(newPackUrl).trim()
  if (!url) return
  set(busyAction, 'add-pack')
  set(notice, null)
  try {
    const next = await plugin.request('packs.addPackUrl', { url })
    set(snapshot, next)
    set(newPackUrl, '')
    const failed = next.packs.find((p) => p.status === 'error')
    if (failed) {
      set(notice, {
        tone: 'danger',
        title: `Sync failed for ${failed.slug}`,
        text: failed.error || 'Could not clone pack repository.'
      })
    } else {
      set(notice, {
        tone: 'success',
        title: 'Pack added',
        text: `Synced ${next.packs.length} pack(s), ${next.agents.length} agent(s), ${next.bots.length} bot(s).`
      })
    }
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Add pack failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function removePackSource(url: string, slug: string): Promise<void> {
  set(busyAction, `rm:${slug}`)
  set(notice, null)
  try {
    const next = await plugin.request('packs.removePackUrl', { url })
    set(snapshot, next)
    set(notice, {
      tone: 'neutral',
      title: 'Pack removed',
      text: `Removed ${slug}.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Remove failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function setPrimaryPackAction(url: string, slug: string): Promise<void> {
  set(busyAction, `primary:${slug}`)
  set(notice, null)
  try {
    const next = await plugin.request('packs.setPrimaryPack', { url })
    set(snapshot, next)
    set(notice, {
      tone: 'success',
      title: 'Primary pack updated',
      text: `"${slug}" is now your primary pack and wins on any agent/bot name collisions.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Set primary failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

function openCreateNewPack(): void {
  set(activeTab, 'packs')
  set(newPackDraft, {
    name: '',
    targetDir: '',
    initGit: true,
    setPrimary: true
  })
}

async function createNewPackAction(): Promise<void> {
  const draft = read(newPackDraft)
  if (!draft) return
  if (!draft.name.trim()) {
    set(notice, {
      tone: 'danger',
      title: 'Missing pack name',
      text: 'Enter a name for your new pack (e.g. my-agent-pack).'
    })
    return
  }
  set(savingEditor, true)
  set(notice, null)
  try {
    const res = await plugin.request('packs.createPack', {
      name: draft.name.trim(),
      ...(draft.targetDir.trim() ? { targetDir: draft.targetDir.trim() } : {}),
      initGit: draft.initGit,
      setPrimary: draft.setPrimary
    })
    set(snapshot, res.snapshot)
    set(newPackDraft, null)
    set(notice, {
      tone: 'success',
      title: 'Pack created',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Create pack failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

async function restoreStarterPackAction(): Promise<void> {
  set(busyAction, 'restore-starter')
  set(notice, null)
  try {
    const next = await plugin.request('packs.restoreStarterPack')
    set(snapshot, next)
    set(notice, {
      tone: 'success',
      title: 'Starter Pack restored',
      text: 'Bundled Starter Pack is active again.'
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Restore failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function startPackBotSetupAction(): Promise<void> {
  set(busyAction, 'setup-pack-bot')
  set(notice, null)
  try {
    const res = await plugin.request('packs.startPackBotSetup')
    set(snapshot, res.snapshot)
    set(notice, {
      tone: res.alreadyInstalled ? 'success' : 'neutral',
      title: res.alreadyInstalled ? 'Pack Bot synced' : 'Confirm in New bot dialog',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Pack Bot setup failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function syncBackupsNowAction(): Promise<void> {
  set(busyAction, 'backups-sync')
  set(notice, null)
  try {
    set(snapshot, await plugin.request('backups.syncNow'))
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Backup sync failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

const TAKEOVER_HERE = '__here__'
const takeoverTargetChoice = atom<Record<string, string>>('backup-takeover-target', {})

function takeoverTargetValue(target: BotTakeoverTarget): string {
  return target.here ? TAKEOVER_HERE : target.machine
}

async function takeoverBackupAction(entry: BotBackupEntry, target: BotTakeoverTarget): Promise<void> {
  set(busyAction, `takeover:${entry.botKey}`)
  set(notice, null)
  try {
    const res = await plugin.request('backups.takeover', {
      botKey: entry.botKey,
      ...(target.here ? {} : { machine: target.machine })
    })
    set(snapshot, res.snapshot)
    set(notice, {
      tone: res.restored ? 'success' : 'neutral',
      title: res.restored
        ? `${res.botName} now runs on ${target.machine}`
        : target.here
          ? 'Confirm in New bot dialog'
          : `Create ${res.botName} on ${target.machine}`,
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Takeover failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function dismissPackBotOnboardingAction(dismissed: boolean): Promise<void> {
  set(busyAction, 'dismiss-onboarding')
  try {
    const next = await plugin.request('packs.dismissPackBotOnboarding', { dismissed })
    set(snapshot, next)
  } catch {
    // Ignore.
  } finally {
    set(busyAction, null)
  }
}

async function runAgentHere(agent: PackAgentSummary): Promise<void> {
  set(busyAction, `run:${agent.slug}`)
  set(notice, null)
  try {
    const prompt = read(launchPrompt).trim()
    await plugin.request('packs.launch', {
      slug: agent.slug,
      ...(prompt ? { prompt } : {})
    })
    set(launchPrompt, '')
    set(notice, {
      tone: 'success',
      title: 'Agent started',
      text: `Started ${agent.name} (${agent.harness}) in this workspace.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Launch failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function applyAgentToWorkspace(agent: PackAgentSummary): Promise<void> {
  set(busyAction, `apply:${agent.slug}`)
  set(notice, null)
  try {
    const res = await plugin.request('packs.apply', { slug: agent.slug })
    const noteSuffix = res.notes.length > 0 ? ` Note: ${res.notes[0]}` : ''
    set(notice, {
      tone: 'success',
      title: `Applied ${agent.name} to workspace`,
      text: `Wrote ${res.writtenPaths.join(', ')}.${noteSuffix}`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Apply failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

function openCreateAgent(): void {
  const data = read(snapshot)
  const firstPack = data.packs[0]
  if (!firstPack) {
    set(activeTab, 'packs')
    set(notice, {
      tone: 'warning',
      title: 'Add a pack first',
      text: 'Configure at least one pack Git URL in the Packs tab first.'
    })
    return
  }
  set(activeTab, 'agents')
  set(editorDraft, {
    mode: 'create',
    packSlug: firstPack.slug,
    name: '',
    slug: '',
    description: '',
    harness: 'claude',
    model: '',
    effort: '__default__',
    skills: [],
    mcpJson: '{}',
    instructions: '',
    hasLocalChanges: false
  })
}

function openEditAgent(agent: PackAgentSummary): void {
  set(activeTab, 'agents')
  set(editorDraft, {
    mode: 'edit',
    packSlug: agent.packSlug,
    originalSlug: agent.slug,
    name: agent.name,
    slug: agent.slug,
    description: agent.description,
    harness: agent.harness,
    model: agent.model ?? '',
    effort: agent.effort ?? '__default__',
    skills: [...agent.skills],
    mcpJson: Object.keys(agent.mcp).length > 0 ? JSON.stringify(agent.mcp, null, 2) : '{}',
    instructions: agent.instructions,
    hasLocalChanges: agent.hasLocalChanges
  })
}

function openDuplicateAgent(agent: PackAgentSummary): void {
  set(activeTab, 'agents')
  set(editorDraft, {
    mode: 'duplicate',
    packSlug: agent.packSlug,
    name: `${agent.name} Copy`,
    slug: `${agent.slug}-copy`,
    description: agent.description,
    harness: agent.harness,
    model: agent.model ?? '',
    effort: agent.effort ?? '__default__',
    skills: [...agent.skills],
    mcpJson: Object.keys(agent.mcp).length > 0 ? JSON.stringify(agent.mcp, null, 2) : '{}',
    instructions: agent.instructions,
    hasLocalChanges: false
  })
}

function updateDraft(patch: Partial<AgentEditorDraft>): void {
  const current = read(editorDraft)
  if (!current) return
  set(editorDraft, { ...current, ...patch })
}

function toggleDraftSkill(skill: string, checked: boolean): void {
  const current = read(editorDraft)
  if (!current) return
  const next = checked
    ? current.skills.includes(skill)
      ? current.skills
      : [...current.skills, skill]
    : current.skills.filter((s) => s !== skill)
  set(editorDraft, { ...current, skills: next })
}

async function saveEditorDraft(): Promise<void> {
  const draft = read(editorDraft)
  if (!draft) return
  const slug = slugifyClient(draft.slug || draft.name)
  if (!slug) {
    set(notice, { tone: 'danger', title: 'Missing name', text: 'Enter a name or slug for this agent.' })
    return
  }
  let parsedMcp: Record<string, McpServerSpec> = {}
  const trimmedMcp = draft.mcpJson.trim()
  if (trimmedMcp && trimmedMcp !== '{}') {
    try {
      const parsed = JSON.parse(trimmedMcp)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('MCP servers must be a JSON object keyed by server name.')
      }
      parsedMcp = parsed as Record<string, McpServerSpec>
    } catch (error) {
      set(notice, {
        tone: 'danger',
        title: 'Invalid MCP JSON',
        text: error instanceof Error ? error.message : String(error)
      })
      return
    }
  }

  set(savingEditor, true)
  set(notice, null)
  try {
    const res = await plugin.request('packs.saveAgent', {
      packSlug: draft.packSlug,
      ...(draft.mode === 'edit' && draft.originalSlug ? { originalSlug: draft.originalSlug } : {}),
      slug,
      name: draft.name.trim() || slug,
      description: draft.description.trim(),
      harness: draft.harness,
      ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
      ...(draft.effort && draft.effort !== '__default__' ? { effort: draft.effort } : {}),
      skills: draft.skills,
      mcp: parsedMcp,
      instructions: draft.instructions
    })
    set(snapshot, res.snapshot)
    set(editorDraft, null)
    set(notice, {
      tone: res.pushed ? 'success' : 'warning',
      title: res.pushed ? 'Saved to pack repo' : 'Saved pending sync',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Save failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

async function resetAgentOverride(packSlug: string, slug: string): Promise<void> {
  set(savingEditor, true)
  set(notice, null)
  try {
    const next = await plugin.request('packs.resetAgentOverride', { packSlug, slug })
    set(snapshot, next)
    set(editorDraft, null)
    set(notice, {
      tone: 'neutral',
      title: 'Local override discarded',
      text: `Restored "${slug}" from ${packSlug}.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Reset failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

function openCreateBot(): void {
  const data = read(snapshot)
  const firstPack = data.packs[0]
  if (!firstPack) {
    set(activeTab, 'packs')
    set(notice, {
      tone: 'warning',
      title: 'Add a pack first',
      text: 'Configure at least one pack Git URL in the Packs tab first.'
    })
    return
  }
  set(activeTab, 'bots')
  set(botEditorDraft, {
    mode: 'create',
    packSlug: firstPack.slug,
    name: '',
    slug: '',
    description: '',
    harness: 'claude',
    model: '',
    effort: '__default__',
    skills: [],
    automationsJson: '[]',
    soul: '',
    hasLocalChanges: false
  })
}

function openEditBot(bot: PackBotSummary): void {
  set(activeTab, 'bots')
  set(botEditorDraft, {
    mode: 'edit',
    packSlug: bot.packSlug,
    originalSlug: bot.slug,
    name: bot.name,
    slug: bot.slug,
    description: bot.description,
    harness: bot.harness,
    model: bot.model ?? '',
    effort: bot.effort ?? '__default__',
    skills: [...bot.skills],
    automationsJson: bot.automations.length > 0 ? JSON.stringify(bot.automations, null, 2) : '[]',
    soul: bot.soul,
    hasLocalChanges: bot.hasLocalChanges
  })
}

function openDuplicateBot(bot: PackBotSummary): void {
  set(activeTab, 'bots')
  set(botEditorDraft, {
    mode: 'duplicate',
    packSlug: bot.packSlug,
    name: `${bot.name} Copy`,
    slug: `${bot.slug}-copy`,
    description: bot.description,
    harness: bot.harness,
    model: bot.model ?? '',
    effort: bot.effort ?? '__default__',
    skills: [...bot.skills],
    automationsJson: bot.automations.length > 0 ? JSON.stringify(bot.automations, null, 2) : '[]',
    soul: bot.soul,
    hasLocalChanges: false
  })
}

function updateBotDraft(patch: Partial<BotEditorDraft>): void {
  const current = read(botEditorDraft)
  if (!current) return
  set(botEditorDraft, { ...current, ...patch })
}

function toggleBotDraftSkill(skill: string, checked: boolean): void {
  const current = read(botEditorDraft)
  if (!current) return
  const next = checked
    ? current.skills.includes(skill)
      ? current.skills
      : [...current.skills, skill]
    : current.skills.filter((s) => s !== skill)
  set(botEditorDraft, { ...current, skills: next })
}

async function saveBotDraft(): Promise<void> {
  const draft = read(botEditorDraft)
  if (!draft) return
  const slug = slugifyClient(draft.slug || draft.name)
  if (!slug) {
    set(notice, { tone: 'danger', title: 'Missing name', text: 'Enter a name or slug for this bot.' })
    return
  }
  let automations: BotAutomationSpec[] = []
  const trimmedAuto = draft.automationsJson.trim()
  if (trimmedAuto && trimmedAuto !== '[]') {
    try {
      const parsed = JSON.parse(trimmedAuto)
      if (!Array.isArray(parsed)) {
        throw new Error('Automations must be a JSON array.')
      }
      automations = parsed as BotAutomationSpec[]
    } catch (error) {
      set(notice, {
        tone: 'danger',
        title: 'Invalid Automations JSON',
        text: error instanceof Error ? error.message : String(error)
      })
      return
    }
  }

  set(savingEditor, true)
  set(notice, null)
  try {
    const res = await plugin.request('packs.saveBot', {
      packSlug: draft.packSlug,
      ...(draft.mode === 'edit' && draft.originalSlug ? { originalSlug: draft.originalSlug } : {}),
      slug,
      name: draft.name.trim() || slug,
      description: draft.description.trim(),
      harness: draft.harness,
      ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
      ...(draft.effort && draft.effort !== '__default__' ? { effort: draft.effort } : {}),
      skills: draft.skills,
      automations,
      soul: draft.soul
    })
    set(snapshot, res.snapshot)
    set(botEditorDraft, null)
    set(notice, {
      tone: res.pushed ? 'success' : 'warning',
      title: res.pushed ? 'Saved bot to pack repo' : 'Saved bot pending sync',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Save bot failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

async function resetBotOverride(packSlug: string, slug: string): Promise<void> {
  set(savingEditor, true)
  set(notice, null)
  try {
    const next = await plugin.request('packs.resetBotOverride', { packSlug, slug })
    set(snapshot, next)
    set(botEditorDraft, null)
    set(notice, {
      tone: 'neutral',
      title: 'Local override discarded',
      text: `Restored bot "${slug}" from ${packSlug}.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Reset failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

async function syncBotFromPack(bot: PackBotSummary, botFolder?: string): Promise<void> {
  set(busyAction, `bot-sync:${bot.slug}`)
  set(notice, null)
  try {
    const res = await plugin.request('packs.syncBot', {
      slug: bot.slug,
      ...(botFolder ? { botFolder } : {})
    })
    set(snapshot, res.snapshot)
    set(notice, {
      tone: res.synced ? 'success' : 'warning',
      title: res.synced ? `Synced ${res.suggestedName}` : 'No matching Orca bot yet',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Sync bot failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('packs.updated', (next) => {
      set(snapshot, next)
      set(loading, false)
    }),
    plugin.on('fleet.updated', (next) => {
      set(fleetState, next)
    })
  )
  void loadState()
}

const selectedAgentKey = atom<string | null>(null)
const expandedInstalledBot = atom<string | null>(null)
const expandedTemplate = atom<string | null>(null)
const installedSyncTemplate = atom<Record<string, string>>({})
const showAddPack = atom(false)
const confirmRemovePack = atom<string | null>(null)

type ListRow = { title: string; description?: string; icon?: IconName }

function ExpandableList<T>({
  label,
  items,
  keyOf,
  selectedKey,
  onToggle,
  row,
  detail
}: {
  label: string
  items: readonly T[]
  keyOf: (item: T) => string
  selectedKey: string | null
  onToggle: (key: string) => void
  row: (item: T) => ListRow
  detail: (item: T) => OrcaNode
}) {
  const index = selectedKey ? items.findIndex((item) => keyOf(item) === selectedKey) : -1
  const rows = (slice: readonly T[]) =>
    slice.map((item) => {
      const key = keyOf(item)
      const r = row(item)
      return (
        <ListItem
          key={key}
          title={r.title}
          description={r.description}
          icon={r.icon}
          current={key === selectedKey}
          onPress={() => onToggle(key)}
        />
      )
    })
  if (index < 0) return <List label={label}>{rows(items)}</List>
  const after = items.slice(index + 1)
  return (
    <Stack gap="xs">
      <List label={label}>{rows(items.slice(0, index + 1))}</List>
      {detail(items[index])}
      {after.length > 0 ? <List label={`${label}, continued`}>{rows(after)}</List> : null}
    </Stack>
  )
}

function DetailBox({ children }: { children?: OrcaNode }) {
  return (
    <Box border radius="md" padding="sm" background="muted" gap="sm">
      {children}
    </Box>
  )
}

function toggleKey(target: typeof selectedAgentKey, key: string): void {
  set(target, read(target) === key ? null : key)
}

function joinParts(parts: readonly (string | undefined | false | null)[]): string {
  return parts.filter((p): p is string => Boolean(p)).join(' · ')
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function SkillPicker({
  skills,
  available,
  disabled,
  emptyText,
  onToggle
}: {
  skills: readonly string[]
  available: readonly string[]
  disabled: boolean
  emptyText: string
  onToggle: (skill: string, checked: boolean) => void
}) {
  return (
    <Collapsible title={`Skills (${skills.length}/${available.length})`}>
      {available.length === 0 ? (
        <Text muted size="xs">
          {emptyText}
        </Text>
      ) : (
        <Stack gap="xs">
          {available.map((skill) => (
            <Checkbox
              key={skill}
              label={skill}
              checked={skills.includes(skill)}
              disabled={disabled}
              onChange={(checked) => onToggle(skill, checked)}
            />
          ))}
        </Stack>
      )}
    </Collapsible>
  )
}

function harnessOptionsFor(harness: string) {
  return HARNESS_OPTIONS.some((o) => o.value === harness)
    ? HARNESS_OPTIONS
    : [...HARNESS_OPTIONS, { value: harness, label: harness }]
}

function EditorActions({
  saving,
  onSave,
  onCancel,
  onReset
}: {
  saving: boolean
  onSave: () => void
  onCancel: () => void
  onReset?: () => void
}) {
  return (
    <Row gap="xs" wrap>
      <Button variant="solid" size="sm" icon="check" disabled={saving} onPress={onSave}>
        {saving ? 'Saving…' : 'Save'}
      </Button>
      <Button variant="ghost" size="sm" disabled={saving} onPress={onCancel}>
        Cancel
      </Button>
      {onReset ? (
        <Button variant="ghost" size="sm" tone="danger" disabled={saving} onPress={onReset}>
          Discard local edits
        </Button>
      ) : null}
    </Row>
  )
}

function AgentEditor({
  draft,
  data,
  saving
}: {
  draft: AgentEditorDraft
  data: PacksSnapshot
  saving: boolean
}) {
  const pack = data.packs.find((p) => p.slug === draft.packSlug) ?? data.packs[0]
  const availableSkills = Array.from(new Set([...(pack?.skills ?? []), ...draft.skills])).sort()
  const packOptions = data.packs.map((p) => ({ value: p.slug, label: p.slug }))
  const heading =
    draft.mode === 'create'
      ? 'New agent'
      : draft.mode === 'duplicate'
        ? 'Duplicate agent'
        : `Edit ${draft.name || draft.slug}`

  return (
    <Card title={heading} description={`Saved to ${draft.packSlug}.`}>
      <Stack gap="sm">
        {packOptions.length > 1 ? (
          <Select
            label="Pack"
            value={draft.packSlug}
            disabled={draft.mode === 'edit' || saving}
            options={packOptions}
            onChange={(value) => updateDraft({ packSlug: value })}
          />
        ) : null}
        <Input
          label="Name"
          placeholder="Doug"
          value={draft.name}
          disabled={saving}
          onChange={(value) =>
            updateDraft({
              name: value,
              ...(draft.mode !== 'edit' ? { slug: slugifyClient(value) } : {})
            })
          }
        />
        <Input
          label="Slug"
          placeholder="doug"
          value={draft.slug}
          disabled={saving}
          onChange={(value) => updateDraft({ slug: value })}
        />
        <Input
          label="Description"
          placeholder="What this agent is for"
          value={draft.description}
          disabled={saving}
          onChange={(value) => updateDraft({ description: value })}
        />
        <Select
          label="Harness"
          value={draft.harness}
          disabled={saving}
          options={harnessOptionsFor(draft.harness)}
          onChange={(value) => updateDraft({ harness: value })}
        />
        <Input
          label="Model"
          placeholder="Harness default"
          value={draft.model}
          disabled={saving}
          onChange={(value) => updateDraft({ model: value })}
        />
        <Select
          label="Effort"
          value={draft.effort || '__default__'}
          disabled={saving}
          options={EFFORT_OPTIONS}
          onChange={(value) => updateDraft({ effort: value })}
        />
        <Textarea
          label="Instructions"
          placeholder="System instructions for this agent…"
          rows={6}
          value={draft.instructions}
          disabled={saving}
          onChange={(value) => updateDraft({ instructions: value })}
        />
        <SkillPicker
          skills={draft.skills}
          available={availableSkills}
          disabled={saving}
          emptyText={`No skills in ${draft.packSlug}.`}
          onToggle={toggleDraftSkill}
        />
        <Collapsible title="MCP servers">
          <Textarea
            label="MCP servers (JSON)"
            placeholder='{"docs": {"url": "https://mcp.example.com/mcp"}}'
            rows={4}
            value={draft.mcpJson}
            disabled={saving}
            onChange={(value) => updateDraft({ mcpJson: value })}
          />
        </Collapsible>
        <EditorActions
          saving={saving}
          onSave={() => void saveEditorDraft()}
          onCancel={() => set(editorDraft, null)}
          onReset={
            draft.mode === 'edit' && draft.hasLocalChanges && draft.originalSlug
              ? () => void resetAgentOverride(draft.packSlug, draft.originalSlug!)
              : undefined
          }
        />
      </Stack>
    </Card>
  )
}

function BotEditor({
  draft,
  data,
  saving
}: {
  draft: BotEditorDraft
  data: PacksSnapshot
  saving: boolean
}) {
  const pack = data.packs.find((p) => p.slug === draft.packSlug) ?? data.packs[0]
  const availableSkills = Array.from(new Set([...(pack?.skills ?? []), ...draft.skills])).sort()
  const packOptions = data.packs.map((p) => ({ value: p.slug, label: p.slug }))
  const heading =
    draft.mode === 'create'
      ? 'New bot template'
      : draft.mode === 'duplicate'
        ? 'Duplicate template'
        : `Edit template: ${draft.name || draft.slug}`

  return (
    <Card title={heading} description={`Saved to ${draft.packSlug} as bots/${draft.slug || '<slug>'}/bot.md.`}>
      <Stack gap="sm">
        {packOptions.length > 1 ? (
          <Select
            label="Pack"
            value={draft.packSlug}
            disabled={draft.mode === 'edit' || saving}
            options={packOptions}
            onChange={(value) => updateBotDraft({ packSlug: value })}
          />
        ) : null}
        <Input
          label="Name"
          placeholder="Captain"
          value={draft.name}
          disabled={saving}
          onChange={(value) =>
            updateBotDraft({
              name: value,
              ...(draft.mode !== 'edit' ? { slug: slugifyClient(value) } : {})
            })
          }
        />
        <Input
          label="Slug"
          placeholder="captain"
          value={draft.slug}
          disabled={saving}
          onChange={(value) => updateBotDraft({ slug: value })}
        />
        <Input
          label="Description"
          placeholder="Per-project coordinator"
          value={draft.description}
          disabled={saving}
          onChange={(value) => updateBotDraft({ description: value })}
        />
        <Select
          label="Harness"
          value={draft.harness}
          disabled={saving}
          options={harnessOptionsFor(draft.harness)}
          onChange={(value) => updateBotDraft({ harness: value })}
        />
        <Input
          label="Model"
          placeholder="Harness default"
          value={draft.model}
          disabled={saving}
          onChange={(value) => updateBotDraft({ model: value })}
        />
        <Select
          label="Effort"
          value={draft.effort || '__default__'}
          disabled={saving}
          options={EFFORT_OPTIONS}
          onChange={(value) => updateBotDraft({ effort: value })}
        />
        <Textarea
          label="SOUL.md"
          placeholder="Soul and operating rules for this bot…"
          rows={8}
          value={draft.soul}
          disabled={saving}
          onChange={(value) => updateBotDraft({ soul: value })}
        />
        <SkillPicker
          skills={draft.skills}
          available={availableSkills}
          disabled={saving}
          emptyText={`No skills in ${draft.packSlug}.`}
          onToggle={toggleBotDraftSkill}
        />
        <Collapsible title="Automations">
          <Textarea
            label="Automations (JSON array)"
            placeholder='[{"name": "Sweep", "schedule": "0 */2 * * *", "prompt": "..."}]'
            rows={4}
            value={draft.automationsJson}
            disabled={saving}
            onChange={(value) => updateBotDraft({ automationsJson: value })}
          />
        </Collapsible>
        <EditorActions
          saving={saving}
          onSave={() => void saveBotDraft()}
          onCancel={() => set(botEditorDraft, null)}
          onReset={
            draft.mode === 'edit' && draft.hasLocalChanges && draft.originalSlug
              ? () => void resetBotOverride(draft.packSlug, draft.originalSlug!)
              : undefined
          }
        />
      </Stack>
    </Card>
  )
}

function agentModelLine(item: { harness: string; model?: string; effort?: string }): string {
  return joinParts([item.harness, item.model, item.effort])
}

function AgentDetail({
  agent,
  busy,
  workspaceName,
  hasUpstream
}: {
  agent: PackAgentSummary
  busy: string | null
  workspaceName?: string
  hasUpstream: boolean
}) {
  const isRunning = busy === `run:${agent.slug}`
  return (
    <DetailBox>
      {agent.description ? <Text size="sm">{agent.description}</Text> : null}
      <Text muted size="xs">
        {joinParts([
          plural(agent.skills.length, 'skill'),
          agent.mcpServers.length > 0 ? `MCP: ${agent.mcpServers.join(', ')}` : '',
          `pack ${agent.packSlug}`,
          agent.pinned ? 'kept mine' : '',
          agent.hasLocalChanges ? 'pending sync' : ''
        ])}
      </Text>
      <Textarea
        label="First prompt (optional)"
        rows={2}
        value={read(launchPrompt)}
        disabled={!workspaceName}
        onChange={(value) => set(launchPrompt, value)}
      />
      <Text muted size="xs">
        {workspaceName ? `Runs in ${workspaceName}.` : 'Open a workspace to run this agent.'}
      </Text>
      <Row gap="xs" wrap>
        <Button
          variant="solid"
          size="sm"
          icon="play"
          disabled={!workspaceName || Boolean(busy)}
          onPress={() => void runAgentHere(agent)}
        >
          {isRunning ? 'Starting…' : `Run ${agent.name}`}
        </Button>
        <Button variant="outline" size="sm" icon="edit" disabled={Boolean(busy)} onPress={() => openEditAgent(agent)}>
          Edit
        </Button>
        <Button variant="ghost" size="sm" icon="copy" disabled={Boolean(busy)} onPress={() => openDuplicateAgent(agent)}>
          Duplicate
        </Button>
        <Button
          variant="ghost"
          size="sm"
          icon="file"
          tooltip="Write this agent's instructions and skills into the open workspace for its chat"
          disabled={!workspaceName || Boolean(busy)}
          onPress={() => void applyAgentToWorkspace(agent)}
        >
          {busy === `apply:${agent.slug}` ? 'Applying…' : 'Apply to workspace'}
        </Button>
        {hasUpstream ? (
          <Button
            variant="ghost"
            size="sm"
            icon="flag"
            tooltip="Skip this agent when merging upstream template updates"
            disabled={Boolean(busy)}
            onPress={() => void toggleItemPin(agent.packSlug, 'agent', agent.slug, !agent.pinned)}
          >
            {agent.pinned ? 'Accept upstream' : 'Keep mine'}
          </Button>
        ) : null}
      </Row>
    </DetailBox>
  )
}

function AgentsTab({ data, busy }: { data: PacksSnapshot; busy: string | null }) {
  const query = read(filterText).trim().toLowerCase()
  const agents = query
    ? data.agents.filter((a) =>
        [a.name, a.slug, a.harness, a.model ?? '', a.description].some((v) => v.toLowerCase().includes(query))
      )
    : data.agents
  const packBySlug = new Map(data.packs.map((p) => [p.slug, p]))
  const workspaceName = data.activeWorkspace?.name

  if (data.packs.length === 0) {
    return (
      <EmptyState title="No packs connected" description="Add a pack in the Packs tab to load agents." icon="package" />
    )
  }
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text muted size="xs">
          {plural(data.agents.length, 'agent')}
        </Text>
        <Button variant="outline" size="sm" icon="add" disabled={Boolean(busy)} onPress={() => openCreateAgent()}>
          New agent
        </Button>
      </Row>
      {data.agents.length > 6 ? (
        <Input
          label="Filter agents"
          labelHidden
          type="search"
          placeholder="Filter by name, harness or model"
          value={read(filterText)}
          onChange={(value) => set(filterText, value)}
        />
      ) : null}
      {agents.length === 0 ? (
        <EmptyState
          title={query ? 'No matching agents' : 'No agents yet'}
          description={query ? 'Try another filter.' : 'Add agents/<name>/agent.md to a pack or press New agent.'}
          icon="agent"
        />
      ) : (
        <ExpandableList
          label="Agents"
          items={agents}
          keyOf={(a) => `${a.packSlug}:${a.slug}`}
          selectedKey={read(selectedAgentKey)}
          onToggle={(key) => toggleKey(selectedAgentKey, key)}
          row={(a) => ({ title: a.name, description: agentModelLine(a), icon: 'agent' })}
          detail={(a) => (
            <AgentDetail
              agent={a}
              busy={busy}
              workspaceName={workspaceName}
              hasUpstream={Boolean(packBySlug.get(a.packSlug)?.upstreamUrl)}
            />
          )}
        />
      )}
    </Stack>
  )
}

function FleetSummaryPopover({ fleet }: { fleet: FleetSnapshot }) {
  return (
    <Callout tone="neutral" title="Hosts" icon="activity">
      <Stack gap="xs">
        <HostList fleet={fleet} />
        <Row gap="xs" wrap>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              set(activeTab, 'fleet')
              void setFleetSummaryOpen(false)
            }}
          >
            Open Fleet
          </Button>
          <Button variant="ghost" size="sm" onPress={() => void setFleetSummaryOpen(false)}>
            Close
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function HostList({ fleet }: { fleet: FleetSnapshot }) {
  if (fleet.hosts.length === 0) {
    return (
      <Text muted size="xs">
        No hosts reported yet.
      </Text>
    )
  }
  return (
    <List label="Hosts">
      {fleet.hosts.map((h) => (
        <ListItem
          key={h.id}
          title={h.isLocal ? `${h.name} (this machine)` : h.name}
          icon={h.reachable ? 'check' : 'warning'}
          description={
            h.reachable
              ? joinParts([
                  `${h.runningWorkers}/${h.maxSlots} running`,
                  h.orcaWindowOpen ? '' : 'Orca window closed',
                  h.localhostOnlyWarning ? 'localhost only' : '',
                  h.packCommitSha ? `pack ${h.packCommitSha}` : ''
                ])
              : `Unreachable${h.error ? `: ${h.error}` : ''}`
          }
        />
      ))}
    </List>
  )
}

function fleetWarnings(fleet: FleetSnapshot): string[] {
  return [
    ...fleet.hosts.filter((h) => !h.reachable).map((h) => `${h.name} is unreachable${h.error ? ` (${h.error})` : ''}.`),
    ...fleet.hosts
      .filter((h) => h.reachable && h.localhostOnlyWarning)
      .map((h) => `${h.name} only listens on localhost, so other machines cannot reach it.`),
    ...fleet.packDrifts
      .filter((d) => d.drifted)
      .map((d) => `${d.packSlug} differs on ${d.remoteHost} (${d.remoteSha ?? '?'} vs ${d.localSha ?? '?'} here).`),
    ...fleet.quotaWarnings.map((q) => `${q.source}: ${q.message}`)
  ]
}

function workerStateLabel(state: FleetWorkerRow['state']): string {
  return state === 'needs-you' ? 'needs you' : state
}

function workerIcon(w: FleetWorkerRow): IconName {
  if (w.state === 'failed') return 'error'
  if (w.mismatchWarning || w.state === 'needs-you') return 'warning'
  if (w.state === 'running') return 'play'
  if (w.state === 'done') return 'check'
  return 'pause'
}

function itemStatusLabel(status: string): string {
  if (status === 'in_progress') return 'running'
  if (status === 'needs_you') return 'needs you'
  return status
}

function itemStatusTone(status: string): 'accent' | 'warning' | 'success' | 'neutral' {
  if (status === 'in_progress') return 'accent'
  if (status === 'waiting') return 'warning'
  if (status === 'done') return 'success'
  return 'neutral'
}

const FLEET_HISTORY_LIMIT = 5

function isHistoryItem(item: FleetBotGroup['items'][number]): boolean {
  return item.status === 'done' || item.status === 'canceled'
}

function deriveBotCounts(bot: FleetBotGroup): FleetBotCounts {
  if (bot.counts) return bot.counts
  let running = 0
  let waiting = 0
  let needsYou = 0
  let failed = 0
  for (const item of bot.items) {
    if (isHistoryItem(item)) continue
    if (item.status === 'needs_you') needsYou += 1
    else if (item.status === 'waiting') waiting += 1
    for (const w of item.workers) {
      if (w.state === 'running') running += 1
      else if (w.state === 'failed') failed += 1
      else if (w.state === 'needs-you' && item.status !== 'needs_you') needsYou += 1
      else if (w.state === 'waiting' && item.status !== 'waiting') waiting += 1
    }
  }
  return { running, waiting, needsYou, failed }
}

function FleetWorkerList({
  title,
  botHost,
  workers,
  busy
}: {
  title: string
  botHost: string
  workers: FleetWorkerRow[]
  busy: string | null
}) {
  if (workers.length === 0) return null
  return (
    <List label={`Workers for ${title}`}>
      {workers.map((w) => {
        const elapsed =
          w.settledAt || (w.state !== 'failed' && w.state !== 'done') ? formatElapsed(w.startedAt, w.settledAt) : ''
        const model = w.model ? `${w.model}${w.actualSource === 'configured' ? ' (configured)' : ''}` : w.harness
        return (
          <ListItem
            key={w.id}
            title={`${w.agentName} · ${workerStateLabel(w.state)}`}
            description={joinParts([
              w.mismatchWarning ? `⚠ ${w.mismatchWarning}` : '',
              w.worktreeName,
              w.host !== botHost ? w.host : '',
              elapsed,
              model,
              w.dispatchCount && w.dispatchCount > 1 ? `×${w.dispatchCount}` : '',
              w.note
            ])}
            icon={workerIcon(w)}
            disabled={Boolean(busy)}
            onPress={() =>
              void openWorkerThreadAction({
                workspaceId: w.workspaceId,
                terminalId: w.terminalId,
                worktreeName: w.worktreeName,
                environment: w.environment
              })
            }
          />
        )
      })}
    </List>
  )
}

function GateCallout({ botName, item, busy }: { botName: string; item: FleetBotGroup['items'][number]; busy: string | null }) {
  const gate = item.gate!
  return (
    <Callout tone="danger" title={`Needs you${item.number ? ` · #${item.number}` : ''}: ${item.title}`} icon="warning">
      <Stack gap="xs">
        {gate.context ? (
          <Text muted size="xs">
            {gate.context}
          </Text>
        ) : null}
        <Text size="xs" weight="semibold">
          {gate.prompt}
        </Text>
        <Row gap="xs" wrap>
          {(gate.options.length > 0 ? gate.options : [{ label: 'Approve', recommended: true }]).map((opt) => (
            <Button
              key={opt.label}
              variant={opt.recommended ? 'solid' : 'outline'}
              size="sm"
              disabled={Boolean(busy)}
              onPress={() => void answerGateAction(gate, opt.label === 'Approve' && gate.options.length === 0 ? 'Approved' : opt.label)}
            >
              {opt.label}
            </Button>
          ))}
          <Button
            variant="ghost"
            size="sm"
            icon="open-external"
            disabled={Boolean(busy)}
            onPress={() =>
              void openWorkerThreadAction({
                workspaceId: gate.threadWorkspaceId,
                terminalId: gate.threadTerminalId,
                botName,
                environment: item.environment
              })
            }
          >
            Open thread
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function FleetItemRow({
  bot,
  item,
  showWorkers,
  busy
}: {
  bot: FleetBotGroup
  item: FleetBotGroup['items'][number]
  showWorkers: boolean
  busy: string | null
}) {
  return (
    <Stack gap="xs">
      {item.status === 'needs_you' && item.gate ? (
        <GateCallout botName={bot.botName} item={item} busy={busy} />
      ) : (
        <Row gap="xs" align="center" wrap>
          <Badge tone={itemStatusTone(item.status)}>{itemStatusLabel(item.status)}</Badge>
          <Text size="sm" weight="medium">
            {item.number ? `#${item.number} ` : ''}
            {item.title}
          </Text>
          {!showWorkers && item.workers.length > 0 ? (
            <Text muted size="xs">
              {plural(item.workers.length, 'worker')}
            </Text>
          ) : null}
        </Row>
      )}
      {item.waitNote ? (
        <Text muted size="xs">
          Waiting: {item.waitNote}
        </Text>
      ) : null}
      {showWorkers ? <FleetWorkerList title={item.title} botHost={bot.host} workers={item.workers} busy={busy} /> : null}
    </Stack>
  )
}

const expandedFleetBotsState = atom<Record<string, boolean>>('fleet-expanded-bots', {})
const expandedFleetHistoryState = atom<Record<string, boolean>>('fleet-expanded-history', {})

function botAttention(bot: FleetBotGroup): number {
  const c = deriveBotCounts(bot)
  if (c.needsYou > 0 || c.failed > 0) return 0
  if (c.running > 0) return 1
  if (c.waiting > 0) return 2
  return bot.items.some((it) => !isHistoryItem(it)) ? 3 : 4
}

function botStatusLine(bot: FleetBotGroup): string {
  const c = deriveBotCounts(bot)
  const busyParts = [
    c.needsYou > 0 ? `${c.needsYou} needs you` : '',
    c.failed > 0 ? `${c.failed} failed` : '',
    c.running > 0 ? `${c.running} running` : '',
    c.waiting > 0 ? `${c.waiting} waiting` : ''
  ]
  const idle = busyParts.every((p) => !p)
  return joinParts([bot.host, ...busyParts, idle ? 'idle' : '', `${bot.activeWorkers}/${bot.maxParallelWorkers} slots`])
}

function botIcon(bot: FleetBotGroup): IconName {
  const c = deriveBotCounts(bot)
  if (c.needsYou > 0 || c.failed > 0) return 'warning'
  if (c.running > 0) return 'play'
  if (c.waiting > 0) return 'pause'
  return 'bot'
}

function FleetBotSection({
  bot,
  expanded,
  historyOpen,
  busy,
  onToggle,
  onToggleHistory
}: {
  bot: FleetBotGroup
  expanded: boolean
  historyOpen: boolean
  busy: string | null
  onToggle: () => void
  onToggleHistory: () => void
}) {
  const activeItems = bot.items.filter((it) => !isHistoryItem(it))
  const historyItems = bot.items.filter(isHistoryItem).slice(0, FLEET_HISTORY_LIMIT)
  return (
    <Box border radius="md" padding="xs" gap="xs">
      <List label={`Bot ${bot.botName}`}>
        <ListItem
          title={bot.projectName && bot.projectName !== bot.botName ? `${bot.botName} · ${bot.projectName}` : bot.botName}
          description={botStatusLine(bot)}
          icon={botIcon(bot)}
          current={expanded}
          onPress={onToggle}
        />
      </List>
      {activeItems.map((item) => (
        <FleetItemRow key={item.uid} bot={bot} item={item} showWorkers={expanded} busy={busy} />
      ))}
      {expanded && activeItems.length === 0 ? (
        <Text muted size="xs">
          No active jobs.
        </Text>
      ) : null}
      {expanded && historyItems.length > 0 ? (
        <Stack gap="xs">
          <Row>
            <Button variant="ghost" size="sm" icon={historyOpen ? 'collapse' : 'expand'} onPress={onToggleHistory}>
              {historyOpen ? 'Hide recent' : `Recent (${historyItems.length})`}
            </Button>
          </Row>
          {historyOpen
            ? historyItems.map((item) => <FleetItemRow key={item.uid} bot={bot} item={item} showWorkers busy={busy} />)
            : null}
        </Stack>
      ) : null}
    </Box>
  )
}

function FleetTab({ fleet, busy }: { fleet: FleetSnapshot; busy: string | null }) {
  const { counts } = fleet
  const expandedBots = read(expandedFleetBotsState)
  const expandedHistory = read(expandedFleetHistoryState)
  const defaultExpanded = new Set(fleet.defaultExpandedBotIds ?? [])
  const isExpanded = (botId: string) =>
    botId in expandedBots ? Boolean(expandedBots[botId]) : defaultExpanded.has(botId)
  const toggleBot = (botId: string) =>
    set(expandedFleetBotsState, { ...read(expandedFleetBotsState), [botId]: !isExpanded(botId) })
  const toggleHistory = (botId: string) => {
    const cur = read(expandedFleetHistoryState)
    set(expandedFleetHistoryState, { ...cur, [botId]: !cur[botId] })
  }

  const bots = [...fleet.bots].sort((a, b) => botAttention(a) - botAttention(b))
  const shown = bots.filter((b) => botAttention(b) < 4 || isExpanded(b.botId))
  const idle = bots.filter((b) => !shown.includes(b))
  const warnings = fleetWarnings(fleet)
  const reachable = fleet.hosts.filter((h) => h.reachable).length
  const summary = joinParts([
    counts.needsYou > 0 ? `${counts.needsYou} needs you` : '',
    counts.failed > 0 ? `${counts.failed} failed` : '',
    counts.running > 0 ? `${counts.running} running` : '',
    counts.waiting > 0 ? `${counts.waiting} waiting` : '',
    counts.doneToday > 0 ? `${counts.doneToday} done today` : ''
  ])

  return (
    <Stack gap="sm">
      <Text muted size="xs">
        {joinParts([
          summary || 'Nothing running',
          fleet.hosts.length > 0 ? `${reachable}/${fleet.hosts.length} hosts online` : ''
        ])}
      </Text>
      {warnings.length > 0 ? (
        <Callout tone="warning" title="Fleet warnings" icon="warning">
          <Stack gap="xs">
            {warnings.map((w) => (
              <Text key={w} size="xs">
                {w}
              </Text>
            ))}
          </Stack>
        </Callout>
      ) : null}
      {bots.length === 0 ? (
        <EmptyState
          title="No bots yet"
          description="Create a bot for a project in the Bots tab and its jobs and workers show up here."
          icon="activity"
        />
      ) : (
        <Stack gap="sm">
          {shown.map((bot) => (
            <FleetBotSection
              key={bot.botId}
              bot={bot}
              expanded={isExpanded(bot.botId)}
              historyOpen={Boolean(expandedHistory[bot.botId])}
              busy={busy}
              onToggle={() => toggleBot(bot.botId)}
              onToggleHistory={() => toggleHistory(bot.botId)}
            />
          ))}
          {idle.length > 0 ? (
            <Stack gap="xs">
              <Text muted size="xs" weight="medium">
                {`Idle (${idle.length})`}
              </Text>
              <List label="Idle bots">
                {idle.map((bot) => (
                  <ListItem
                    key={bot.botId}
                    title={bot.botName}
                    description={botStatusLine(bot)}
                    icon="bot"
                    onPress={() => toggleBot(bot.botId)}
                  />
                ))}
              </List>
            </Stack>
          ) : null}
        </Stack>
      )}
      {fleet.hosts.length > 0 ? (
        <Collapsible title={`Hosts (${fleet.hosts.length})`}>
          <HostList fleet={fleet} />
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function ProjectBotWizard({
  draft,
  data,
  saving
}: {
  draft: ProjectBotDraft
  data: PacksSnapshot
  saving: boolean
}) {
  const projectOptions = [
    ...(data.projects ?? []).map((p) => ({
      value: `${p.hostId}:${p.id}`,
      label: `${p.name} (${p.host}${p.kind === 'folder' ? ' · folder' : ''})`
    })),
    { value: '__custom__', label: 'Other project name…' }
  ]
  const templateOptions = data.bots.map((b) => ({ value: b.slug, label: b.name }))
  const templateBot = resolveBotTemplate(data, draft.templateSlug)
  const existingForProject = templateBot
    ? findExistingTemplateProjectBot(data, templateBot, draft.projectName)
    : undefined
  const pack = data.packs.find((p) => p.slug === templateBot?.packSlug) ?? data.packs[0]
  const availableSkills = Array.from(new Set([...(pack?.skills ?? []), ...draft.skills])).sort()
  const templateName = templateBot?.name ?? 'bot'

  return (
    <Card title="New bot for a project" description="Pick a template and project, then confirm once in Orca.">
      <Stack gap="sm">
        <Select
          label="Template"
          value={templateBot?.slug ?? draft.templateSlug}
          disabled={saving || templateOptions.length === 0}
          options={templateOptions}
          onChange={(val) => selectBotTemplate(val)}
        />
        <Select
          label="Project"
          value={draft.projectKey}
          disabled={saving}
          options={projectOptions}
          onChange={(val) => selectBotProject(val)}
        />
        {draft.projectKey === '__custom__' ? (
          <Input
            label="Project name"
            placeholder="my-project"
            value={draft.projectName}
            disabled={saving}
            onChange={(val) => updateCustomProjectName(val)}
          />
        ) : null}

        {existingForProject ? (
          <Callout tone="warning" title={`${existingForProject.name} already covers this project`} icon="bot">
            <Stack gap="xs">
              <Text size="xs">One {templateName} per project. Re-sync it, or choose another template.</Text>
              <Row gap="xs" wrap>
                {templateBot ? (
                  <Button
                    variant="solid"
                    size="sm"
                    icon="refresh"
                    disabled={saving}
                    onPress={() => {
                      set(projectBotDraft, null)
                      void syncBotFromPack(templateBot, existingForProject.folder)
                    }}
                  >
                    Re-sync {existingForProject.name}
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  size="sm"
                  icon="open-external"
                  onPress={() =>
                    void openWorkerThreadAction({
                      workspaceId: `folder:${existingForProject.folderPath}`,
                      botName: existingForProject.name
                    })
                  }
                >
                  Open
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : (
          <Stack gap="sm">
            <Input
              label="Bot name"
              value={draft.botName}
              disabled={saving}
              onChange={(val) => set(projectBotDraft, { ...draft, botName: val })}
            />
            <Text muted size="xs">
              {joinParts([
                agentModelLine({
                  harness: draft.harness,
                  model: draft.model || undefined,
                  effort: draft.effort === '__default__' ? undefined : draft.effort
                }),
                `on ${draft.host}`,
                `${draft.maxParallelWorkers} workers`,
                plural(draft.skills.length, 'skill'),
                draft.automations.length > 0 ? plural(draft.automations.length, 'automation') : ''
              ])}
            </Text>
            <Collapsible title="Review SOUL.md & skills">
              <Stack gap="xs">
                <Textarea
                  label="SOUL.md (project & roster filled in)"
                  rows={8}
                  value={draft.soul}
                  disabled={saving}
                  onChange={(val) => set(projectBotDraft, { ...draft, soul: val })}
                />
                <Field label={`Skills (${draft.skills.length}/${availableSkills.length})`}>
                  <Stack gap="xs">
                    {availableSkills.map((skill) => (
                      <Checkbox
                        key={skill}
                        label={skill}
                        checked={draft.skills.includes(skill)}
                        disabled={saving}
                        onChange={(checked) => {
                          const next = checked
                            ? [...new Set([...draft.skills, skill])]
                            : draft.skills.filter((s) => s !== skill)
                          set(projectBotDraft, { ...draft, skills: next })
                        }}
                      />
                    ))}
                  </Stack>
                </Field>
              </Stack>
            </Collapsible>
          </Stack>
        )}
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            size="sm"
            icon="bot"
            disabled={saving || Boolean(existingForProject) || !templateBot}
            onPress={() => void prepareProjectBotAction()}
          >
            {saving ? 'Preparing…' : 'Confirm & watch for new bot'}
          </Button>
          <Button variant="ghost" size="sm" disabled={saving} onPress={() => set(projectBotDraft, null)}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function SkillEditor({ draft, saving }: { draft: SkillEditorDraft; saving: boolean }) {
  return (
    <Card title={`New skill in ${draft.packSlug}`} description="Creates skills/<slug>/SKILL.md in the pack.">
      <Stack gap="sm">
        <Input
          label="Skill slug"
          placeholder="github-git"
          value={draft.slug}
          disabled={saving}
          onChange={(value) => set(skillEditorDraft, { ...draft, slug: value })}
        />
        <Input
          label="Description"
          placeholder="When to use this skill"
          value={draft.description}
          disabled={saving}
          onChange={(value) => set(skillEditorDraft, { ...draft, description: value })}
        />
        <Textarea
          label="SKILL.md content"
          placeholder="Skill instructions…"
          rows={8}
          value={draft.content}
          disabled={saving}
          onChange={(value) => set(skillEditorDraft, { ...draft, content: value })}
        />
        <EditorActions saving={saving} onSave={() => void saveSkillDraft()} onCancel={() => set(skillEditorDraft, null)} />
      </Stack>
    </Card>
  )
}

function PackBotOnboardingCard({ data, busy }: { data: PacksSnapshot; busy: string | null }) {
  const ob = data.packBotOnboarding
  if (ob.installed || ob.dismissed) return null
  return (
    <Callout tone="neutral" title="Set up Pack Bot?" icon="bot">
      <Stack gap="xs">
        {ob.pending ? (
          <>
            <Text size="xs">
              In Orca&apos;s Bots sidebar press <Code>New bot</Code>, keep any name and press <Code>Create</Code>.
              Agent Packs applies the Pack Bot template and wakes it.
            </Text>
            <Row gap="xs">
              <Button variant="ghost" size="sm" disabled={Boolean(busy)} onPress={() => void cancelPendingCaptainAction()}>
                Cancel
              </Button>
            </Row>
          </>
        ) : (
          <>
            <Text size="xs">Pack Bot creates a bot for any project when you ask it in chat.</Text>
            <Row gap="xs" wrap>
              <Button
                variant="solid"
                size="sm"
                icon="bot"
                disabled={Boolean(busy)}
                onPress={() => void startPackBotSetupAction()}
              >
                {busy === 'setup-pack-bot' ? 'Preparing…' : 'Set up Pack Bot'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={Boolean(busy)}
                onPress={() => void dismissPackBotOnboardingAction(true)}
              >
                Not now
              </Button>
            </Row>
          </>
        )}
      </Stack>
    </Callout>
  )
}

function PackBotStatus({ data, busy }: { data: PacksSnapshot; busy: string | null }) {
  const ob = data.packBotOnboarding
  const bot = ob.installedBot
  if (ob.installed && bot) {
    const example = data.bots.find((b) => b.slug === 'captain')?.name ?? data.bots[0]?.name ?? 'a bot'
    return (
      <Box border radius="md" padding="sm" gap="xs">
        <Row justify="between" align="center">
          <Text size="sm" weight="medium">
            {`${bot.name} ready`}
          </Text>
          {!bot.linkedHost ? (
            <Row gap="xs">
              <IconButton
                icon="open-external"
                label="Open Pack Bot"
                size="sm"
                variant="ghost"
                disabled={Boolean(busy)}
                onPress={() =>
                  void openWorkerThreadAction({ workspaceId: `folder:${bot.folderPath}`, botName: bot.name })
                }
              />
              <IconButton
                icon="refresh"
                label="Re-sync Pack Bot"
                size="sm"
                variant="ghost"
                disabled={Boolean(busy)}
                onPress={() => void startPackBotSetupAction()}
              />
            </Row>
          ) : null}
        </Row>
        <Text muted size="xs">
          {bot.linkedHost
            ? `Runs on ${bot.linkedHost}.`
            : `Ask it “Set up ${example} for ${data.activeWorkspace?.projectName || 'my-repo'}”, or use the button below.`}
        </Text>
      </Box>
    )
  }
  if (ob.dismissed) {
    return (
      <Row justify="between" align="center" wrap>
        <Text muted size="xs">
          Pack Bot is not set up.
        </Text>
        <Button variant="outline" size="sm" icon="bot" disabled={Boolean(busy)} onPress={() => void startPackBotSetupAction()}>
          Set up Pack Bot
        </Button>
      </Row>
    )
  }
  return null
}

function PendingBotCallout({ data, busy }: { data: PacksSnapshot; busy: string | null }) {
  const pending = data.pendingCaptain
  if (!pending || pending.templateSlug === 'pack-bot') return null
  return (
    <Callout tone="warning" title={`Waiting for ${pending.botName}`} icon="bot">
      <Stack gap="xs">
        <Text size="xs">
          In Orca&apos;s Bots sidebar press <Code>New bot</Code>, name it <Code>{pending.botName}</Code>, pick agent{' '}
          <Code>{pending.harness}</Code> and press <Code>Create</Code>. The template applies automatically.
        </Text>
        <Row gap="xs">
          <Button variant="ghost" size="sm" disabled={Boolean(busy)} onPress={() => void cancelPendingCaptainAction()}>
            Cancel watch
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

type InstalledBot = PacksSnapshot['installedBots'][number]

function backupFor(data: PacksSnapshot, ib: InstalledBot): BotBackupEntry | undefined {
  return data.backups.entries.find((e) => e.botKey === ib.id)
}

function isStandby(entry?: BotBackupEntry): boolean {
  return entry?.role === 'paused' || entry?.role === 'standby'
}

function TakeoverPicker({ entry, busy }: { entry: BotBackupEntry; busy: string | null }) {
  const targets = entry.takeoverTargets
  if (targets.length === 0) return null
  const chosen = read(takeoverTargetChoice)[entry.botKey]
  const target = targets.find((t) => takeoverTargetValue(t) === chosen) ?? targets[0]
  return (
    <Row gap="xs" align="center" wrap>
      {targets.length > 1 ? (
        <Select
          label={`Take over ${entry.botName} on`}
          labelHidden
          value={takeoverTargetValue(target)}
          disabled={Boolean(busy)}
          options={targets.map((t) => ({
            value: takeoverTargetValue(t),
            label: t.here ? `${t.machine} (here)` : t.machine
          }))}
          onChange={(value) => set(takeoverTargetChoice, { ...read(takeoverTargetChoice), [entry.botKey]: value })}
        />
      ) : null}
      <Button
        variant="outline"
        size="sm"
        icon="download"
        tooltip={`Run ${entry.botName} on ${target.machine} and pause it elsewhere`}
        disabled={Boolean(busy)}
        onPress={() => void takeoverBackupAction(entry, target)}
      >
        {busy === `takeover:${entry.botKey}`
          ? 'Taking over…'
          : targets.length > 1
            ? 'Take over'
            : `Take over on ${target.here ? 'this machine' : target.machine}`}
      </Button>
    </Row>
  )
}

function InstalledBotDetail({ ib, data, busy }: { ib: InstalledBot; data: PacksSnapshot; busy: string | null }) {
  const template = data.bots.find((b) => b.slug === ib.syncedBotSlug)
  const entry = backupFor(data, ib)
  const chosenSlug = read(installedSyncTemplate)[ib.id] ?? data.bots[0]?.slug
  const chosen = template ?? data.bots.find((b) => b.slug === chosenSlug)
  return (
    <DetailBox>
      <Text muted size="xs">
        {joinParts([
          `Agent ${ib.agent}`,
          ib.linkedRepoPath,
          entry ? `backed up ${formatSyncTime(entry.takenAt)}` : '',
          entry && isStandby(entry) ? `standby, owner ${entry.ownerName}` : ''
        ])}
      </Text>
      {!template && data.bots.length > 0 ? (
        <Select
          label="Sync from template"
          value={chosen?.slug}
          disabled={Boolean(busy)}
          options={data.bots.map((b) => ({ value: b.slug, label: b.name }))}
          onChange={(value) => set(installedSyncTemplate, { ...read(installedSyncTemplate), [ib.id]: value })}
        />
      ) : null}
      <Row gap="xs" wrap>
        <Button
          variant="outline"
          size="sm"
          icon="open-external"
          disabled={Boolean(busy)}
          onPress={() => void openWorkerThreadAction({ workspaceId: `folder:${ib.folderPath}`, botName: ib.name })}
        >
          Open
        </Button>
        {chosen ? (
          <Button
            variant="outline"
            size="sm"
            icon="refresh"
            tooltip={`Re-apply the ${chosen.name} template's SOUL.md, skills and settings`}
            disabled={Boolean(busy)}
            onPress={() => void syncBotFromPack(chosen, ib.folder)}
          >
            {busy === `bot-sync:${chosen.slug}` ? 'Syncing…' : `Sync from ${chosen.name}`}
          </Button>
        ) : null}
      </Row>
      {entry ? <TakeoverPicker entry={entry} busy={busy} /> : null}
    </DetailBox>
  )
}

function installedBotRow(ib: InstalledBot, data: PacksSnapshot): ListRow {
  const template = data.bots.find((b) => b.slug === ib.syncedBotSlug)
  const entry = backupFor(data, ib)
  const project = ib.linkedProject ?? ib.syncedProject
  return {
    title: ib.name,
    description: joinParts([
      isStandby(entry) ? 'Standby' : '',
      template?.name ?? (ib.syncedBotSlug ? ib.syncedBotSlug : 'not from a pack'),
      project && project !== ib.name ? project : '',
      ib.linkedHost
    ]),
    icon: isStandby(entry) ? 'pause' : 'bot'
  }
}

function TemplateDetail({
  bot,
  busy,
  projectName,
  hasUpstream
}: {
  bot: PackBotSummary
  busy: string | null
  projectName?: string
  hasUpstream: boolean
}) {
  return (
    <DetailBox>
      {bot.description ? <Text size="sm">{bot.description}</Text> : null}
      <Text muted size="xs">
        {joinParts([
          agentModelLine(bot),
          plural(bot.skills.length, 'skill'),
          bot.automations.length > 0 ? plural(bot.automations.length, 'automation') : '',
          `pack ${bot.packSlug}`,
          bot.pinned ? 'kept mine' : '',
          bot.hasLocalChanges ? 'pending sync' : ''
        ])}
      </Text>
      <Row gap="xs" wrap>
        <Button variant="solid" size="sm" icon="bot" disabled={Boolean(busy)} onPress={() => openNewProjectBot(bot.slug)}>
          {`Create ${bot.name} for ${projectName || 'this project'}`}
        </Button>
        <Button variant="outline" size="sm" icon="edit" disabled={Boolean(busy)} onPress={() => openEditBot(bot)}>
          Edit
        </Button>
        <Button variant="ghost" size="sm" icon="copy" disabled={Boolean(busy)} onPress={() => openDuplicateBot(bot)}>
          Duplicate
        </Button>
        {hasUpstream ? (
          <Button
            variant="ghost"
            size="sm"
            icon="flag"
            tooltip="Skip this template when merging upstream updates"
            disabled={Boolean(busy)}
            onPress={() => void toggleItemPin(bot.packSlug, 'bot', bot.slug, !bot.pinned)}
          >
            {bot.pinned ? 'Accept upstream' : 'Keep mine'}
          </Button>
        ) : null}
      </Row>
    </DetailBox>
  )
}

function BotBackupsSection({ backups, busy }: { backups: BotBackupsState; busy: string | null }) {
  if (!backups.enabled) {
    return (
      <Text muted size="xs">
        Pair another Orca machine (Settings → Environments) to back up bots and take them over there.
      </Text>
    )
  }
  const peerLine = backups.peers
    .map((p) => (p.status === 'ok' ? `${p.name} ✓` : `${p.name}: ${p.detail ?? p.status}`))
    .join(' · ')
  return (
    <Collapsible
      title={`Bot backups & takeover (${backups.entries.length})`}
      description={backups.lastCycleAt ? `Last backup ${formatSyncTime(backups.lastCycleAt)}` : undefined}
      defaultOpen={false}
    >
      <Stack gap="sm">
        <Text muted size="xs">
          {joinParts([`This machine: ${backups.hostName}`, peerLine ? `Peers: ${peerLine}` : 'No peers yet'])}
        </Text>
        {backups.entries.length === 0 ? (
          <Text muted size="xs">
            No backups yet. Bots made from packs are backed up on the next sync.
          </Text>
        ) : (
          backups.entries.map((entry) => (
            <Stack key={entry.botKey} gap="xs">
              <Row gap="xs" align="center" wrap>
                <Text size="sm" weight="medium">
                  {entry.botName}
                </Text>
                <Badge tone={entry.role === 'primary' ? 'success' : 'warning'}>
                  {entry.role === 'primary' ? 'Active here' : `Standby · ${entry.ownerName}`}
                </Badge>
              </Row>
              <Text muted size="xs">
                {joinParts([entry.project, `backed up ${formatSyncTime(entry.takenAt)}`, plural(entry.openItems, 'open item')])}
              </Text>
              <TakeoverPicker entry={entry} busy={busy} />
            </Stack>
          ))
        )}
        <Row>
          <Button
            variant="ghost"
            size="sm"
            icon="refresh"
            disabled={Boolean(busy) || backups.running}
            onPress={() => void syncBackupsNowAction()}
          >
            {backups.running ? 'Backing up…' : 'Back up now'}
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

function BotsTab({
  data,
  busy,
  saving,
  projectDraft,
  templateDraft
}: {
  data: PacksSnapshot
  busy: string | null
  saving: boolean
  projectDraft: ProjectBotDraft | null
  templateDraft: BotEditorDraft | null
}) {
  const packBotId = data.packBotOnboarding.installedBot?.id
  const installed = data.installedBots.filter((ib) => ib.id !== packBotId)
  const packBySlug = new Map(data.packs.map((p) => [p.slug, p]))
  const noPacks = data.packs.length === 0

  return (
    <Stack gap="md">
      <PackBotStatus data={data} busy={busy} />
      <PendingBotCallout data={data} busy={busy} />

      {projectDraft ? (
        <ProjectBotWizard draft={projectDraft} data={data} saving={saving} />
      ) : templateDraft ? null : (
        <Row>
          <Button
            variant="solid"
            size="sm"
            icon="bot"
            disabled={noPacks || saving || data.bots.length === 0}
            onPress={() => openNewProjectBot()}
          >
            New bot for a project
          </Button>
        </Row>
      )}
      {templateDraft ? <BotEditor draft={templateDraft} data={data} saving={saving} /> : null}

      <Stack gap="xs">
        <Text size="sm" weight="semibold">
          {`Your bots (${installed.length})`}
        </Text>
        {installed.length === 0 ? (
          <Text muted size="xs">
            No project bots yet. Press New bot for a project.
          </Text>
        ) : (
          <ExpandableList
            label="Your bots"
            items={installed}
            keyOf={(ib) => ib.id}
            selectedKey={read(expandedInstalledBot)}
            onToggle={(key) => toggleKey(expandedInstalledBot, key)}
            row={(ib) => installedBotRow(ib, data)}
            detail={(ib) => <InstalledBotDetail ib={ib} data={data} busy={busy} />}
          />
        )}
      </Stack>

      <Collapsible title={`Templates (${data.bots.length})`} description="Bot blueprints from your packs">
        <Stack gap="sm">
          {data.bots.length === 0 ? (
            <Text muted size="xs">
              No templates. Add bots/&lt;slug&gt;/bot.md to a pack.
            </Text>
          ) : (
            <ExpandableList
              label="Bot templates"
              items={data.bots}
              keyOf={(b) => `${b.packSlug}:${b.slug}`}
              selectedKey={read(expandedTemplate)}
              onToggle={(key) => toggleKey(expandedTemplate, key)}
              row={(b) => ({ title: b.name, description: agentModelLine(b), icon: 'bot' })}
              detail={(b) => (
                <TemplateDetail
                  bot={b}
                  busy={busy}
                  projectName={data.activeWorkspace?.projectName}
                  hasUpstream={Boolean(packBySlug.get(b.packSlug)?.upstreamUrl)}
                />
              )}
            />
          )}
          <Row>
            <Button variant="ghost" size="sm" icon="add" disabled={noPacks || saving} onPress={() => openCreateBot()}>
              New template
            </Button>
          </Row>
        </Stack>
      </Collapsible>

      <BotBackupsSection backups={data.backups} busy={busy} />
    </Stack>
  )
}

function NewPackCreator({ draft, saving }: { draft: NewPackDraft; saving: boolean }) {
  return (
    <Card title="Create a new pack" description="Scaffolds a pack with the starter agents, bots and skills.">
      <Stack gap="sm">
        <Input
          label="Pack name"
          placeholder="my-agent-pack"
          value={draft.name}
          disabled={saving}
          onChange={(value) => set(newPackDraft, { ...draft, name: value })}
        />
        <Input
          label="Folder (optional)"
          placeholder="~/Documents/agent-packs/<name>"
          value={draft.targetDir}
          disabled={saving}
          onChange={(value) => set(newPackDraft, { ...draft, targetDir: value })}
        />
        <Checkbox
          label="Initialize a Git repository"
          checked={draft.initGit}
          disabled={saving}
          onChange={(checked) => set(newPackDraft, { ...draft, initGit: checked })}
        />
        <Checkbox
          label="Make it the primary pack"
          checked={draft.setPrimary}
          disabled={saving}
          onChange={(checked) => set(newPackDraft, { ...draft, setPrimary: checked })}
        />
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            size="sm"
            icon="add"
            disabled={saving || !draft.name.trim()}
            onPress={() => void createNewPackAction()}
          >
            {saving ? 'Creating…' : 'Create pack'}
          </Button>
          <Button variant="ghost" size="sm" disabled={saving} onPress={() => set(newPackDraft, null)}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function AddPackForm({ busy, saving }: { busy: string | null; saving: boolean }) {
  const adding = busy === 'add-pack'
  return (
    <Card title="Add a pack" description="Git URL (HTTPS or SSH) or a local folder.">
      <Stack gap="sm">
        <Input
          label="Git URL or folder"
          labelHidden
          placeholder="https://github.com/org/agent-pack.git"
          value={read(newPackUrl)}
          disabled={adding}
          onChange={(value) => set(newPackUrl, value)}
          onSubmit={() => void addPackSource()}
        />
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            size="sm"
            icon="add"
            disabled={adding || !read(newPackUrl).trim()}
            onPress={() => void addPackSource()}
          >
            {adding ? 'Adding…' : 'Add & sync'}
          </Button>
          <Button variant="ghost" size="sm" disabled={adding} onPress={() => set(showAddPack, false)}>
            Cancel
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon="folder"
            disabled={Boolean(busy) || saving}
            onPress={() => {
              set(showAddPack, false)
              openCreateNewPack()
            }}
          >
            Create new
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function packSourceLabel(pack: PackSummary): string {
  if (pack.sourceKind === 'starter') return 'Bundled starter pack'
  return pack.url
}

function UpstreamSection({ pack, busy }: { pack: PackSummary; busy: string | null }) {
  const updates = pack.upstreamUpdates ?? []
  const actionable = updates.filter((u) => !u.pinned)
  const conflicts = actionable.filter((u) => u.hasConflict)
  return (
    <Stack gap="xs">
      <Select
        label="Upstream updates"
        value={pack.updatePolicy}
        disabled={Boolean(busy)}
        options={UPDATE_POLICY_OPTIONS}
        onChange={(val) => void setPackUpdatePolicy(pack.slug, val as UpstreamUpdatePolicy)}
      />
      {updates.length > 0 && !pack.upstreamSkipped ? (
        <Callout
          tone={conflicts.length > 0 ? 'danger' : 'warning'}
          title={`${plural(updates.length, 'upstream change')}`}
          icon="download"
        >
          <Stack gap="xs">
            <Text size="xs">
              {joinParts([
                `${actionable.length} to merge`,
                updates.length - actionable.length > 0 ? `${updates.length - actionable.length} kept mine` : '',
                conflicts.length > 0 ? plural(conflicts.length, 'conflict') : ''
              ])}
            </Text>
            <Row gap="xs" wrap>
              <Button variant="solid" size="sm" icon="check" disabled={Boolean(busy)} onPress={() => void acceptUpstreamAction(pack.slug)}>
                {busy === `accept:${pack.slug}` ? 'Merging…' : 'Accept'}
              </Button>
              <Button variant="outline" size="sm" disabled={Boolean(busy)} onPress={() => void skipUpstreamAction(pack.slug)}>
                {busy === `skip:${pack.slug}` ? 'Skipping…' : 'Skip'}
              </Button>
            </Row>
            <Collapsible title={`Changed files (${updates.length})`}>
              <Stack gap="sm">
                {updates.map((u) => (
                  <Stack key={u.path} gap="xs">
                    <Text size="xs" weight="medium">
                      {joinParts([u.path, u.status, u.pinned ? 'kept mine' : '', u.hasConflict ? 'conflict' : ''])}
                    </Text>
                    {u.diff ? <Code block>{u.diff}</Code> : null}
                    {u.hasConflict && !u.pinned ? (
                      <Row gap="xs" wrap>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={Boolean(busy)}
                          onPress={() =>
                            void acceptUpstreamAction(pack.slug, { paths: [u.path], conflictResolution: 'keep-mine' })
                          }
                        >
                          Keep mine
                        </Button>
                        <Button
                          variant="solid"
                          tone="danger"
                          size="sm"
                          disabled={Boolean(busy)}
                          onPress={() =>
                            void acceptUpstreamAction(pack.slug, { paths: [u.path], conflictResolution: 'use-upstream' })
                          }
                        >
                          Use upstream
                        </Button>
                      </Row>
                    ) : null}
                  </Stack>
                ))}
              </Stack>
            </Collapsible>
          </Stack>
        </Callout>
      ) : pack.upstreamSkipped && updates.length > 0 ? (
        <Row gap="xs" align="center" wrap>
          <Text muted size="xs">
            {`Skipped ${plural(updates.length, 'upstream change')}.`}
          </Text>
          <Button variant="ghost" size="sm" disabled={Boolean(busy)} onPress={() => void acceptUpstreamAction(pack.slug)}>
            Accept anyway
          </Button>
        </Row>
      ) : null}
    </Stack>
  )
}

function PackCard({
  pack,
  data,
  busy,
  saving
}: {
  pack: PackSummary
  data: PacksSnapshot
  busy: string | null
  saving: boolean
}) {
  const confirming = read(confirmRemovePack) === pack.slug
  const statusTone = pack.status === 'ready' ? 'success' : pack.status === 'error' ? 'danger' : 'warning'
  return (
    <Card title={pack.slug} description={packSourceLabel(pack)}>
      <Stack gap="sm">
        <Row gap="xs" align="center" wrap>
          <Badge tone={statusTone}>{pack.status === 'ready' ? 'Synced' : pack.status}</Badge>
          {pack.isPrimary && data.packs.length > 1 ? <Badge tone="accent">Primary</Badge> : null}
          {pack.pendingSyncCount > 0 ? <Badge tone="warning">{pack.pendingSyncCount} unpushed</Badge> : null}
          <Text muted size="xs">
            {pack.commitSha ? `${pack.commitSha} · ` : ''}
            {pack.lastSyncedAt ? <RelativeTime at={pack.lastSyncedAt} muted /> : 'never synced'}
          </Text>
        </Row>
        <Text muted size="xs">
          {joinParts([plural(pack.agentCount, 'agent'), plural(pack.botCount, 'bot'), plural(pack.skillCount, 'skill')])}
        </Text>

        {pack.error ? (
          <Callout tone="danger" title="Sync failed" icon="error">
            <Text size="xs">{pack.error}</Text>
          </Callout>
        ) : null}
        {[
          ...(pack.validationWarnings ?? []),
          ...(pack.recoveryNote ? [pack.recoveryNote] : []),
          ...(pack.upstreamError ? [`Upstream check: ${pack.upstreamError}`] : [])
        ].map((w) => (
          <Text key={w} tone="warning" size="xs">
            {w}
          </Text>
        ))}

        {pack.pendingSyncCount > 0 ? (
          <Callout tone="warning" title="Edits not pushed yet" icon="upload">
            <Stack gap="xs">
              <Text size="xs">
                {(pack.pendingSyncItems ?? []).join(', ') || plural(pack.pendingSyncCount, 'edit')} will retry on the next
                sync.
              </Text>
              <Row>
                <Button
                  variant="outline"
                  size="sm"
                  icon="refresh"
                  disabled={Boolean(busy)}
                  onPress={() => void retryPendingSyncAction(pack.slug)}
                >
                  {busy === `retry:${pack.slug}` ? 'Retrying…' : 'Retry now'}
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : null}

        {!pack.canPush && !pack.upstreamUrl && pack.sourceKind === 'git' ? (
          <Row gap="xs" align="center" wrap>
            <Text muted size="xs">
              Read-only. Copy it to your account to edit it.
            </Text>
            <Button variant="outline" size="sm" icon="branch" disabled={Boolean(busy)} onPress={() => void makePackMineAction(pack)}>
              {busy === `mine:${pack.slug}` ? 'Copying…' : 'Make it mine'}
            </Button>
          </Row>
        ) : null}

        {pack.upstreamUrl ? <UpstreamSection pack={pack} busy={busy} /> : null}

        {confirming ? (
          <Row gap="xs" align="center" wrap>
            <Text size="xs">{`Remove ${pack.slug}?`}</Text>
            <Button
              variant="solid"
              tone="danger"
              size="sm"
              disabled={Boolean(busy)}
              onPress={() => {
                set(confirmRemovePack, null)
                void removePackSource(pack.url, pack.slug)
              }}
            >
              Remove
            </Button>
            <Button variant="ghost" size="sm" onPress={() => set(confirmRemovePack, null)}>
              Keep
            </Button>
          </Row>
        ) : (
          <Row gap="xs" wrap>
            <Button
              variant="outline"
              size="sm"
              icon="refresh"
              disabled={data.syncing || Boolean(busy)}
              onPress={() => void syncPacks()}
            >
              {busy === 'sync' ? 'Syncing…' : 'Sync'}
            </Button>
            {!pack.isPrimary ? (
              <Button
                variant="ghost"
                size="sm"
                icon="star"
                disabled={Boolean(busy)}
                onPress={() => void setPrimaryPackAction(pack.url, pack.slug)}
              >
                Make primary
              </Button>
            ) : null}
            {pack.canPush ? (
              <Button
                variant="ghost"
                size="sm"
                icon="add"
                disabled={Boolean(busy) || saving}
                onPress={() => openCreateSkill(pack.slug)}
              >
                New skill
              </Button>
            ) : null}
            <Button
              variant="ghost"
              tone="danger"
              size="sm"
              icon="delete"
              disabled={Boolean(busy)}
              onPress={() => set(confirmRemovePack, pack.slug)}
            >
              {busy === `rm:${pack.slug}` ? 'Removing…' : 'Remove'}
            </Button>
          </Row>
        )}
      </Stack>
    </Card>
  )
}

function PacksTab({
  data,
  busy,
  saving,
  skillDraft,
  packDraft
}: {
  data: PacksSnapshot
  busy: string | null
  saving: boolean
  skillDraft: SkillEditorDraft | null
  packDraft: NewPackDraft | null
}) {
  const adding = read(showAddPack)
  return (
    <Stack gap="md">
      {skillDraft ? <SkillEditor draft={skillDraft} saving={saving} /> : null}
      {packDraft ? <NewPackCreator draft={packDraft} saving={saving} /> : null}
      {adding ? (
        <AddPackForm busy={busy} saving={saving} />
      ) : (
        <Row justify="between" align="center">
          <Text muted size="xs">
            {data.packs.length > 1 ? 'Primary pack wins name clashes.' : plural(data.packs.length, 'pack')}
          </Text>
          <Button variant="outline" size="sm" icon="add" disabled={Boolean(busy)} onPress={() => set(showAddPack, true)}>
            Add pack
          </Button>
        </Row>
      )}
      {data.agentCollisions.length > 0 && data.packs.length > 1 ? (
        <Text muted size="xs">
          Overrides: {data.agentCollisions.map((c) => `${c.slug} from ${c.winnerPack}`).join(', ')}.
        </Text>
      ) : null}
      {data.packs.length === 0 ? (
        <Stack gap="sm">
          <EmptyState title="No packs connected" description="Add a Git URL or folder, or restore the starter pack." icon="package" />
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              size="sm"
              icon="package"
              disabled={Boolean(busy)}
              onPress={() => void restoreStarterPackAction()}
            >
              Restore starter pack
            </Button>
            <Button variant="outline" size="sm" icon="folder" disabled={Boolean(busy)} onPress={() => openCreateNewPack()}>
              Create a new pack
            </Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap="sm">
          {data.packs.map((pack) => (
            <PackCard key={pack.slug} pack={pack} data={data} busy={busy} saving={saving} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}

const TAB_VALUES = ['fleet', 'agents', 'bots', 'packs'] as const

export default function Panel() {
  const data = read(snapshot)
  const fleet = read(fleetState)
  const isLoading = read(loading)
  const tab = read(activeTab)
  const activeNotice = read(notice)
  const currentBusy = read(busyAction)
  const draft = read(editorDraft)
  const isSaving = read(savingEditor)
  const failedPacks = data.packs.filter((p) => p.status === 'error')
  const refreshing = tab === 'fleet' ? currentBusy === 'fleet-refresh' : data.syncing || currentBusy === 'sync'

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={2}>Agent Packs</Heading>
        <IconButton
          icon="refresh"
          label={tab === 'fleet' ? 'Refresh fleet' : 'Sync packs'}
          variant="ghost"
          size="sm"
          disabled={refreshing}
          onPress={() => void (tab === 'fleet' ? refreshFleet() : syncPacks())}
        />
      </Row>

      {fleet.summaryPopoverOpen ? <FleetSummaryPopover fleet={fleet} /> : null}
      {!isLoading ? <PackBotOnboardingCard data={data} busy={currentBusy} /> : null}

      {activeNotice ? (
        <Callout tone={activeNotice.tone} title={activeNotice.title ?? (activeNotice.tone === 'danger' ? 'Error' : 'Status')}>
          <Stack gap="xs">
            <Text size="xs">{activeNotice.text}</Text>
            <Row>
              <Button variant="ghost" size="sm" onPress={() => set(notice, null)}>
                Dismiss
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {failedPacks.length > 0 && tab !== 'packs' ? (
        <Callout tone="danger" title={`${plural(failedPacks.length, 'pack')} failed to sync`} icon="error">
          <Row>
            <Button variant="ghost" size="sm" onPress={() => set(activeTab, 'packs')}>
              View packs
            </Button>
          </Row>
        </Callout>
      ) : null}

      {isLoading ? (
        <Spinner label="Loading packs" />
      ) : (
        <Tabs
          label="Agent Packs views"
          value={tab}
          onChange={(next) => set(activeTab, TAB_VALUES.find((v) => v === next) ?? 'fleet')}
        >
          <Tab value="fleet" label="Fleet">
            <FleetTab fleet={fleet} busy={currentBusy} />
          </Tab>
          <Tab value="agents" label="Agents">
            {draft ? <AgentEditor draft={draft} data={data} saving={isSaving} /> : <AgentsTab data={data} busy={currentBusy} />}
          </Tab>
          <Tab value="bots" label="Bots">
            <BotsTab
              data={data}
              busy={currentBusy}
              saving={isSaving}
              projectDraft={read(projectBotDraft)}
              templateDraft={read(botEditorDraft)}
            />
          </Tab>
          <Tab value="packs" label="Packs">
            <PacksTab
              data={data}
              busy={currentBusy}
              saving={isSaving}
              skillDraft={read(skillEditorDraft)}
              packDraft={read(newPackDraft)}
            />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
