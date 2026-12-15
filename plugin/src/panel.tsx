import {
  atom,
  Badge,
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
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type {
  BotAutomationSpec,
  BotBackupEntry,
  BotBackupsState,
  BotTakeoverTarget,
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
  { value: 'notify', label: 'Notify (review diff & Accept / Skip)' },
  { value: 'auto', label: 'Auto-merge unpinned updates' },
  { value: 'off', label: 'Off (ignore upstream updates)' }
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
  set(notice, null)
  try {
    const next = await plugin.request('packs.sync')
    set(snapshot, next)
    const failed = next.packs.filter((p) => p.status === 'error')
    if (failed.length > 0) {
      set(notice, {
        tone: 'danger',
        title: 'Sync completed with errors',
        text: `${failed.length} pack(s) failed to sync. See details below.`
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

function backupRoleBadge(entry: BotBackupEntry): { tone: 'success' | 'warning' | 'neutral'; label: string } {
  if (entry.role === 'primary') return { tone: 'success', label: 'Active here' }
  if (entry.role === 'paused') return { tone: 'warning', label: `Paused — runs on ${entry.ownerName}` }
  return { tone: 'neutral', label: `Backup — runs on ${entry.ownerName}` }
}

function BackupTakeoverPicker({ entry, busy }: { entry: BotBackupEntry; busy: string | null }) {
  const targets = entry.takeoverTargets
  if (targets.length === 0) return null
  const chosen = read(takeoverTargetChoice)[entry.botKey]
  const target = targets.find((t) => takeoverTargetValue(t) === chosen) ?? targets[0]
  return (
    <Row gap="xs" align="center" wrap>
      <Select
        label={`Take over ${entry.botName} on`}
        labelHidden
        value={takeoverTargetValue(target)}
        disabled={Boolean(busy)}
        options={targets.map((t) => ({
          value: takeoverTargetValue(t),
          label: t.here ? `${t.machine} (this machine)` : t.machine
        }))}
        onChange={(value) => set(takeoverTargetChoice, { ...read(takeoverTargetChoice), [entry.botKey]: value })}
      />
      <Button
        variant="outline"
        size="sm"
        icon="download"
        disabled={Boolean(busy)}
        onPress={() => void takeoverBackupAction(entry, target)}
      >
        {busy === `takeover:${entry.botKey}` ? 'Taking over…' : 'Take over'}
      </Button>
    </Row>
  )
}

function BotBackupsCard({ backups, busy }: { backups: BotBackupsState; busy: string | null }) {
  if (!backups.enabled) {
    return (
      <Callout tone="neutral" title="Bot backups" icon="cloud">
        <Text size="xs">
          Pair another Orca machine (Settings → Environments) and bots made from packs are copied to it
          automatically, so you can take them over there if this machine dies.
        </Text>
      </Callout>
    )
  }
  const backupCount = backups.entries.length
  return (
    <Collapsible
      title={`Bot backups & takeover (${backupCount})`}
      description={
        backups.lastCycleAt
          ? `This machine: ${backups.hostName} · last backup ${formatSyncTime(backups.lastCycleAt)}`
          : `This machine: ${backups.hostName}`
      }
      defaultOpen={false}
    >
      <Stack gap="sm">
        {backups.peers.length > 0 ? (
          <Row gap="xs" wrap>
            {backups.peers.map((peer) => (
              <Badge
                key={peer.name}
                tone={peer.status === 'ok' ? 'success' : peer.status === 'offline' ? 'neutral' : 'warning'}
              >
                {peer.status === 'ok'
                  ? `${peer.name}: ${peer.backups} backup${peer.backups === 1 ? '' : 's'}`
                  : `${peer.name}: ${peer.detail ?? peer.status}`}
              </Badge>
            ))}
          </Row>
        ) : null}
        {backupCount === 0 ? (
          <Text size="xs" muted>
            No backups yet. Bots made from packs are backed up on the next sync.
          </Text>
        ) : (
          <Stack gap="sm">
            {backups.entries.map((entry) => {
              const badge = backupRoleBadge(entry)
              return (
                <Stack key={entry.botKey} gap="xs">
                  <List>
                    <ListItem
                      title={entry.botName}
                      description={`${entry.project ? `${entry.project} · ` : ''}backed up ${formatSyncTime(entry.takenAt)} · ${entry.openItems} open item${entry.openItems === 1 ? '' : 's'}`}
                      icon={entry.role === 'primary' ? 'bot' : entry.role === 'paused' ? 'pause' : 'cloud'}
                    />
                  </List>
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={badge.tone}>{badge.label}</Badge>
                    <BackupTakeoverPicker entry={entry} busy={busy} />
                  </Row>
                </Stack>
              )
            })}
          </Stack>
        )}
        <Row gap="xs">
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
  const harnessOptions = HARNESS_OPTIONS.some((o) => o.value === draft.harness)
    ? HARNESS_OPTIONS
    : [...HARNESS_OPTIONS, { value: draft.harness, label: draft.harness }]

  const heading =
    draft.mode === 'create'
      ? 'New Agent'
      : draft.mode === 'duplicate'
        ? 'Duplicate Agent'
        : `Edit ${draft.name || draft.slug}`

  return (
    <Card
      title={heading}
      description="Saves to the pack repo (commits & pushes when writable, or saves a local override)."
    >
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
          label="Slug (worktree prefix, e.g. doug-*)"
          placeholder="doug"
          value={draft.slug}
          disabled={saving}
          onChange={(value) => updateDraft({ slug: value })}
        />

        <Input
          label="Description"
          placeholder="Short description of this agent"
          value={draft.description}
          disabled={saving}
          onChange={(value) => updateDraft({ description: value })}
        />

        <Select
          label="Harness"
          value={draft.harness}
          disabled={saving}
          options={harnessOptions}
          onChange={(value) => updateDraft({ harness: value })}
        />

        <Input
          label="Model (optional)"
          placeholder="Leave blank for harness default"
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

        <Field
          label={`Skills (${draft.skills.length}/${availableSkills.length})`}
          description="Only checked skills are provisioned into the workspace."
        >
          {availableSkills.length === 0 ? (
            <Text muted size="xs">
              No skills found in pack {draft.packSlug}.
            </Text>
          ) : (
            <Stack gap="xs">
              {availableSkills.map((skill) => (
                <Checkbox
                  key={skill}
                  label={skill}
                  checked={draft.skills.includes(skill)}
                  disabled={saving}
                  onChange={(checked) => toggleDraftSkill(skill, checked)}
                />
              ))}
            </Stack>
          )}
        </Field>

        <Textarea
          label="MCP Servers (JSON)"
          placeholder='{"docs": {"url": "https://mcp.example.com/mcp"}}'
          rows={4}
          value={draft.mcpJson}
          disabled={saving}
          onChange={(value) => updateDraft({ mcpJson: value })}
        />

        <Textarea
          label="Instructions"
          placeholder="System instructions for this agent..."
          rows={8}
          value={draft.instructions}
          disabled={saving}
          onChange={(value) => updateDraft({ instructions: value })}
        />

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="check"
            disabled={saving}
            onPress={() => void saveEditorDraft()}
          >
            {saving ? 'Saving…' : 'Save & push'}
          </Button>
          <Button
            variant="ghost"
            icon="close"
            disabled={saving}
            onPress={() => set(editorDraft, null)}
          >
            Cancel
          </Button>
          {draft.mode === 'edit' && draft.hasLocalChanges && draft.originalSlug ? (
            <Button
              variant="ghost"
              tone="danger"
              icon="refresh"
              disabled={saving}
              onPress={() => void resetAgentOverride(draft.packSlug, draft.originalSlug!)}
            >
              Reset local override
            </Button>
          ) : null}
        </Row>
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
  const harnessOptions = HARNESS_OPTIONS.some((o) => o.value === draft.harness)
    ? HARNESS_OPTIONS
    : [...HARNESS_OPTIONS, { value: draft.harness, label: draft.harness }]

  const heading =
    draft.mode === 'create'
      ? 'New Bot'
      : draft.mode === 'duplicate'
        ? 'Duplicate Bot'
        : `Edit Bot: ${draft.name || draft.slug}`

  return (
    <Card
      title={heading}
      description="Stored in bots/<slug>/bot.md. Commits & pushes when writable, or saves a local override."
    >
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
          label="Slug (bots/<slug>/bot.md)"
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
          options={harnessOptions}
          onChange={(value) => updateBotDraft({ harness: value })}
        />

        <Input
          label="Model (optional)"
          placeholder="Leave blank for harness default"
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

        <Field
          label={`Skills (${draft.skills.length}/${availableSkills.length})`}
          description="Provisioned into the bot's home folder when synced."
        >
          {availableSkills.length === 0 ? (
            <Text muted size="xs">
              No skills found in pack {draft.packSlug}.
            </Text>
          ) : (
            <Stack gap="xs">
              {availableSkills.map((skill) => (
                <Checkbox
                  key={skill}
                  label={skill}
                  checked={draft.skills.includes(skill)}
                  disabled={saving}
                  onChange={(checked) => toggleBotDraftSkill(skill, checked)}
                />
              ))}
            </Stack>
          )}
        </Field>

        <Textarea
          label="Automations (JSON array, optional)"
          placeholder='[{"name": "Sweep", "schedule": "0 */2 * * *", "prompt": "..."}]'
          rows={4}
          value={draft.automationsJson}
          disabled={saving}
          onChange={(value) => updateBotDraft({ automationsJson: value })}
        />

        <Textarea
          label="SOUL.md instructions"
          placeholder="Soul and operating rules for this bot..."
          rows={10}
          value={draft.soul}
          disabled={saving}
          onChange={(value) => updateBotDraft({ soul: value })}
        />

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="check"
            disabled={saving}
            onPress={() => void saveBotDraft()}
          >
            {saving ? 'Saving…' : 'Save & push'}
          </Button>
          <Button
            variant="ghost"
            icon="close"
            disabled={saving}
            onPress={() => set(botEditorDraft, null)}
          >
            Cancel
          </Button>
          {draft.mode === 'edit' && draft.hasLocalChanges && draft.originalSlug ? (
            <Button
              variant="ghost"
              tone="danger"
              icon="refresh"
              disabled={saving}
              onPress={() => void resetBotOverride(draft.packSlug, draft.originalSlug!)}
            >
              Reset local override
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Card>
  )
}

function AgentCard({
  agent,
  busy,
  hasWorkspace,
  hasUpstream
}: {
  agent: PackAgentSummary
  busy: string | null
  hasWorkspace: boolean
  hasUpstream: boolean
}) {
  const isRunning = busy === `run:${agent.slug}`
  const isApplying = busy === `apply:${agent.slug}`
  const isPinning = busy === `pin:agent:${agent.slug}`
  const metaItems = [
    { label: 'Harness', value: agent.harness, code: true },
    ...(agent.model ? [{ label: 'Model', value: agent.model, code: true }] : []),
    ...(agent.effort ? [{ label: 'Effort', value: agent.effort, code: true }] : []),
    { label: 'Pack', value: agent.packSlug, code: true },
    { label: 'Skills', value: agent.skills.length > 0 ? agent.skills.join(', ') : 'None' },
    ...(agent.mcpServers.length > 0
      ? [{ label: 'MCP servers', value: agent.mcpServers.join(', '), code: true }]
      : [])
  ]

  return (
    <Card
      title={agent.name}
      description={agent.description || `Prefix workspace with ${agent.slug}-* to auto-apply.`}
    >
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone="accent">{agent.harness}</Badge>
          {agent.model ? <Badge tone="neutral">{agent.model}</Badge> : null}
          {agent.effort ? <Badge tone="warning">{agent.effort}</Badge> : null}
          <Badge tone="neutral">{agent.skills.length} skills</Badge>
          {agent.mcpServers.length > 0 ? (
            <Badge tone="neutral">{agent.mcpServers.length} MCP</Badge>
          ) : null}
          {agent.pinned ? <Badge tone="accent">Keep mine</Badge> : null}
          {agent.hasLocalChanges ? <Badge tone="warning">pending sync</Badge> : null}
        </Row>

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="play"
            disabled={!hasWorkspace || Boolean(busy)}
            onPress={() => void runAgentHere(agent)}
          >
            {isRunning ? `Starting ${agent.name}…` : `Run ${agent.name} here`}
          </Button>
          <Button
            variant="outline"
            icon="check"
            disabled={!hasWorkspace || Boolean(busy)}
            onPress={() => void applyAgentToWorkspace(agent)}
          >
            {isApplying ? 'Applying…' : 'Apply (Chat)'}
          </Button>
          <Button
            variant="ghost"
            icon="edit"
            disabled={Boolean(busy)}
            onPress={() => openEditAgent(agent)}
          >
            Edit
          </Button>
          <Button
            variant="ghost"
            icon="copy"
            disabled={Boolean(busy)}
            onPress={() => openDuplicateAgent(agent)}
          >
            Duplicate
          </Button>
          {hasUpstream ? (
            <Button
              variant={agent.pinned ? 'outline' : 'ghost'}
              icon="flag"
              disabled={Boolean(busy)}
              onPress={() =>
                void toggleItemPin(agent.packSlug, 'agent', agent.slug, !agent.pinned)
              }
            >
              {isPinning ? 'Saving…' : agent.pinned ? 'Pinned (Keep mine)' : 'Keep mine'}
            </Button>
          ) : null}
        </Row>

        <Collapsible title="Details & instructions">
          <Stack gap="xs">
            <KeyValue label={`${agent.name} settings`} items={metaItems} />
            {agent.instructionsPreview ? (
              <Text muted size="xs">
                {agent.instructionsPreview}
              </Text>
            ) : (
              <Text muted size="xs">
                No instructions body defined in agent.md.
              </Text>
            )}
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

function BotCard({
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
  const isSyncing = busy === `bot-sync:${bot.slug}`
  const isPinning = busy === `pin:bot:${bot.slug}`
  const metaItems = [
    { label: 'Harness', value: bot.harness, code: true },
    ...(bot.model ? [{ label: 'Model', value: bot.model, code: true }] : []),
    ...(bot.effort ? [{ label: 'Effort', value: bot.effort, code: true }] : []),
    { label: 'Pack', value: bot.packSlug, code: true },
    { label: 'Skills', value: bot.skills.length > 0 ? bot.skills.join(', ') : 'None' },
    ...(bot.automations.length > 0
      ? [{ label: 'Automations', value: bot.automations.map((a) => a.name).join(', ') }]
      : [])
  ]

  return (
    <Card
      title={bot.name}
      description={bot.description || `Orca bot template from ${bot.packSlug}.`}
    >
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone="accent">{bot.harness}</Badge>
          {bot.model ? <Badge tone="neutral">{bot.model}</Badge> : null}
          {bot.effort ? <Badge tone="warning">{bot.effort}</Badge> : null}
          <Badge tone="neutral">{bot.skills.length} skills</Badge>
          {bot.automations.length > 0 ? (
            <Badge tone="neutral">{bot.automations.length} automations</Badge>
          ) : null}
          {bot.pinned ? <Badge tone="accent">Keep mine</Badge> : null}
          {bot.hasLocalChanges ? <Badge tone="warning">pending sync</Badge> : null}
        </Row>

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="bot"
            disabled={Boolean(busy)}
            onPress={() => openNewProjectBot(bot.slug)}
          >
            {projectName ? `Create ${bot.name} for ${projectName}` : `Create ${bot.name} for this project`}
          </Button>
          <Button
            variant="outline"
            icon="refresh"
            disabled={Boolean(busy)}
            onPress={() => void syncBotFromPack(bot)}
          >
            {isSyncing ? 'Syncing…' : 'Sync bot from pack'}
          </Button>
          <Button
            variant="ghost"
            icon="edit"
            disabled={Boolean(busy)}
            onPress={() => openEditBot(bot)}
          >
            Edit
          </Button>
          <Button
            variant="ghost"
            icon="copy"
            disabled={Boolean(busy)}
            onPress={() => openDuplicateBot(bot)}
          >
            Duplicate
          </Button>
          {hasUpstream ? (
            <Button
              variant={bot.pinned ? 'outline' : 'ghost'}
              icon="flag"
              disabled={Boolean(busy)}
              onPress={() => void toggleItemPin(bot.packSlug, 'bot', bot.slug, !bot.pinned)}
            >
              {isPinning ? 'Saving…' : bot.pinned ? 'Pinned (Keep mine)' : 'Keep mine'}
            </Button>
          ) : null}
        </Row>

        <Collapsible title="SOUL.md & settings">
          <Stack gap="xs">
            <KeyValue label={`${bot.name} settings`} items={metaItems} />
            {bot.soulPreview ? (
              <Text muted size="xs">
                {bot.soulPreview}
              </Text>
            ) : (
              <Text muted size="xs">
                No SOUL.md body defined in bot.md.
              </Text>
            )}
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

function FleetSummaryPopover({ fleet }: { fleet: FleetSnapshot }) {
  const { counts, hosts, quotaWarnings, packDrifts } = fleet
  return (
    <Card title="Fleet · all bots" description="Status bar summary">
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone="accent">{counts.running} running</Badge>
          <Badge tone={counts.needsYou > 0 ? 'danger' : 'neutral'}>{counts.needsYou} need you</Badge>
          <Badge tone={counts.waiting > 0 ? 'warning' : 'neutral'}>{counts.waiting} waiting</Badge>
          {counts.failed > 0 ? <Badge tone="danger">{counts.failed} failed</Badge> : null}
          <Badge tone="success">{counts.doneToday} done today</Badge>
        </Row>

        <KeyValue
          label="Hosts & pack health"
          items={[
            ...hosts.map((h) => ({
              label: h.name,
              value: !h.reachable
                ? `unreachable${h.error ? ` (${h.error})` : ''}`
                : h.localhostOnlyWarning
                  ? `${h.runningWorkers} running · ${h.runningWorkers}/${h.maxSlots} · ⚠ ${h.listenSummary ?? 'localhost only'}`
                  : `${h.runningWorkers} running · ${h.runningWorkers}/${h.maxSlots} slots · ${h.orcaWindowOpen ? 'Orca open ✓' : 'Orca window closed'}${h.listenSummary ? ` · ${h.listenSummary}` : ''}`
            })),
            ...(quotaWarnings.length > 0
              ? quotaWarnings.map((q) => ({
                  label: `Quota (${q.source})`,
                  value: q.message
                }))
              : []),
            ...(packDrifts.length > 0
              ? packDrifts.map((d) => ({
                  label: `Pack (${d.packSlug})`,
                  value: d.drifted
                    ? `⚠ drift: local @${d.localSha ?? '?'} vs ${d.remoteHost} @${d.remoteSha ?? '?'}`
                    : `@${d.localSha ?? d.remoteSha ?? '?'} · both hosts ✓`,
                  code: true
                }))
              : [])
          ]}
        />

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            size="sm"
            icon="activity"
            onPress={() => {
              set(activeTab, 'fleet')
              void setFleetSummaryOpen(false)
            }}
          >
            Open Fleet
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon="close"
            onPress={() => void setFleetSummaryOpen(false)}
          >
            Close
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function workerStateTone(state: FleetWorkerRow['state']): 'accent' | 'danger' | 'warning' | 'success' | 'neutral' {
  if (state === 'running') return 'accent'
  if (state === 'needs-you' || state === 'failed') return 'danger'
  if (state === 'waiting') return 'warning'
  if (state === 'done') return 'success'
  return 'neutral'
}

function itemStatusLabel(status: string): string {
  if (status === 'in_progress') return 'running'
  if (status === 'needs_you') return 'needs you'
  return status
}

const FLEET_HISTORY_LIMIT = 5

function isHistoryItem(item: FleetBotGroup['items'][number]): boolean {
  return item.status === 'done' || item.status === 'canceled'
}

function deriveBotCounts(bot: FleetBotGroup): {
  running: number
  waiting: number
  needsYou: number
  failed: number
} {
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
  workers,
  busy
}: {
  title: string
  workers: FleetWorkerRow[]
  busy: string | null
}) {
  if (workers.length === 0) return null
  return (
    <List label={`Workers for ${title}`}>
      {workers.map((w) => {
        const harnessPart = w.harness?.trim() || ''
        const modelBase = w.model
          ? `${harnessPart ? `${harnessPart}/` : ''}${w.model}${w.effort ? ` · ${w.effort}` : ''}`
          : harnessPart
        const modelPart = modelBase
          ? w.actualSource === 'configured'
            ? `${modelBase} (configured)`
            : modelBase
          : ''
        const elapsed =
          w.settledAt || (w.state !== 'failed' && w.state !== 'done')
            ? formatElapsed(w.startedAt, w.settledAt)
            : ''
        const runsTag = w.dispatchCount && w.dispatchCount > 1 ? `×${w.dispatchCount}` : ''
        const descParts = [
          ...(w.mismatchWarning ? [`⚠ ${w.mismatchWarning}`] : []),
          w.worktreeName,
          w.host,
          ...(elapsed ? [elapsed] : []),
          ...(modelPart ? [modelPart] : []),
          ...(runsTag ? [runsTag] : []),
          ...(w.note ? [w.note] : [])
        ]
        return (
          <ListItem
            key={w.id}
            title={`${w.agentName} (${w.state})${w.mismatchWarning ? ' · ⚠ mismatch' : ''}`}
            description={descParts.join(' · ')}
            icon={
              w.state === 'failed'
                ? 'error'
                : w.mismatchWarning || w.state === 'needs-you'
                  ? 'warning'
                  : w.state === 'running'
                    ? 'play'
                    : w.state === 'done'
                      ? 'check'
                      : 'pause'
            }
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

function FleetItemRow({
  botName,
  item,
  showWorkers,
  busy
}: {
  botName: string
  item: FleetBotGroup['items'][number]
  showWorkers: boolean
  busy: string | null
}) {
  return (
    <Stack gap="xs">
      {item.status === 'needs_you' && item.gate ? (
        <Callout
          tone="danger"
          title={`Needs you${item.number ? ` · #${item.number}` : ''}: ${item.title}`}
          icon="warning"
        >
          <Stack gap="xs">
            {item.gate.context ? (
              <Text muted size="xs">
                {item.gate.context}
              </Text>
            ) : null}
            <Text size="xs" weight="semibold">
              {item.gate.prompt}
            </Text>
            <Row gap="xs" wrap>
              {item.gate.options.map((opt) => (
                <Button
                  key={opt.label}
                  variant={opt.recommended ? 'solid' : 'outline'}
                  size="sm"
                  disabled={Boolean(busy)}
                  onPress={() => void answerGateAction(item.gate!, opt.label)}
                >
                  {opt.label}
                </Button>
              ))}
              {item.gate.options.length === 0 ? (
                <Button
                  variant="solid"
                  size="sm"
                  disabled={Boolean(busy)}
                  onPress={() => void answerGateAction(item.gate!, 'Approved')}
                >
                  Approve
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                icon="open-external"
                disabled={Boolean(busy)}
                onPress={() =>
                  void openWorkerThreadAction({
                    workspaceId: item.gate?.threadWorkspaceId,
                    terminalId: item.gate?.threadTerminalId,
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
      ) : (
        <Row gap="xs" align="center" wrap>
          <Badge
            tone={
              item.status === 'in_progress'
                ? 'accent'
                : item.status === 'waiting'
                  ? 'warning'
                  : item.status === 'done'
                    ? 'success'
                    : 'neutral'
            }
          >
            {itemStatusLabel(item.status)}
          </Badge>
          <Text size="sm" weight="medium">
            {item.number ? `#${item.number} ` : ''}
            {item.title}
          </Text>
          {!showWorkers && item.workers.length > 0 ? (
            <Text muted size="xs">
              · {item.workers.length} {item.workers.length === 1 ? 'worker' : 'workers'}
            </Text>
          ) : null}
        </Row>
      )}

      {item.waitNote ? (
        <Text muted size="xs">
          Waiting: {item.waitNote}
        </Text>
      ) : null}

      {showWorkers ? <FleetWorkerList title={item.title} workers={item.workers} busy={busy} /> : null}
    </Stack>
  )
}

const expandedFleetBotsState = atom<Record<string, boolean>>('fleet-expanded-bots', {})
const expandedFleetHistoryState = atom<Record<string, boolean>>('fleet-expanded-history', {})

function FleetTab({
  fleet,
  busy
}: {
  fleet: FleetSnapshot
  busy: string | null
}) {
  const { counts, bots } = fleet
  const expandedBots = read(expandedFleetBotsState)
  const expandedHistory = read(expandedFleetHistoryState)
  const defaultExpandedSet = new Set(fleet.defaultExpandedBotIds ?? [])

  const toggleBot = (botId: string) => {
    const cur = read(expandedFleetBotsState)
    const wasOpen = botId in cur ? Boolean(cur[botId]) : defaultExpandedSet.has(botId)
    set(expandedFleetBotsState, { ...cur, [botId]: !wasOpen })
  }
  const toggleHistory = (botId: string) => {
    const cur = read(expandedFleetHistoryState)
    set(expandedFleetHistoryState, { ...cur, [botId]: !cur[botId] })
  }

  return (
    <Stack gap="md">
      <Row gap="xs" wrap>
        <Badge tone={counts.running > 0 ? 'accent' : 'neutral'}>Running: {counts.running}</Badge>
        <Badge tone={counts.needsYou > 0 ? 'danger' : 'neutral'}>Needs you: {counts.needsYou}</Badge>
        <Badge tone={counts.waiting > 0 ? 'warning' : 'neutral'}>Waiting: {counts.waiting}</Badge>
        {counts.failed > 0 ? <Badge tone="danger">Failed: {counts.failed}</Badge> : null}
        <Badge tone={counts.doneToday > 0 ? 'success' : 'neutral'}>Done today: {counts.doneToday}</Badge>
      </Row>

      {bots.length === 0 ? (
        <EmptyState
          title="No bots active"
          description="Set up a bot in the Bots tab or start pack workers to see live fleet activity across hosts."
          icon="activity"
        />
      ) : (
        <Stack gap="sm">
          {bots.map((bot: FleetBotGroup) => {
            const botCounts = deriveBotCounts(bot)
            const activeItems = bot.items.filter((it) => !isHistoryItem(it))
            const historyItems = bot.items.filter((it) => isHistoryItem(it)).slice(0, FLEET_HISTORY_LIMIT)
            const isExpanded =
              bot.botId in expandedBots
                ? Boolean(expandedBots[bot.botId])
                : defaultExpandedSet.has(bot.botId)
            const isHistoryOpen = Boolean(expandedHistory[bot.botId])
            const title = bot.projectName ? `${bot.botName} · ${bot.projectName}` : bot.botName
            const statParts: string[] = [
              bot.host,
              `${bot.activeWorkers}/${bot.maxParallelWorkers} slots`
            ]
            if (botCounts.running > 0) statParts.push(`${botCounts.running} running`)
            if (botCounts.needsYou > 0) statParts.push(`${botCounts.needsYou} needs you`)
            if (botCounts.waiting > 0) statParts.push(`${botCounts.waiting} waiting`)
            if (botCounts.failed > 0) statParts.push(`${botCounts.failed} failed`)
            if (
              botCounts.running === 0 &&
              botCounts.needsYou === 0 &&
              botCounts.waiting === 0 &&
              botCounts.failed === 0
            ) {
              statParts.push(historyItems.length > 0 ? `Idle · ${historyItems.length} recent` : 'Idle')
            }

            return (
              <Card key={bot.botId}>
                <Stack gap="xs">
                  <List label={`Bot ${bot.botName}`}>
                    <ListItem
                      title={title}
                      description={statParts.join(' · ')}
                      icon={
                        botCounts.needsYou > 0 || botCounts.failed > 0
                          ? 'warning'
                          : botCounts.running > 0
                            ? 'play'
                            : botCounts.waiting > 0
                              ? 'pause'
                              : 'bot'
                      }
                      onPress={() => toggleBot(bot.botId)}
                    />
                  </List>

                  {activeItems.length > 0 ? (
                    <Stack gap="xs">
                      {activeItems.map((item) => (
                        <FleetItemRow
                          key={item.uid}
                          botName={bot.botName}
                          item={item}
                          showWorkers={isExpanded}
                          busy={busy}
                        />
                      ))}
                    </Stack>
                  ) : isExpanded ? (
                    <Text muted size="xs">
                      No active jobs for {bot.botName}.
                    </Text>
                  ) : null}

                  {isExpanded && historyItems.length > 0 ? (
                    <Stack gap="xs">
                      <Row gap="xs" align="center">
                        <Button
                          variant="ghost"
                          size="sm"
                          onPress={() => toggleHistory(bot.botId)}
                        >
                          {isHistoryOpen
                            ? `Hide history (${historyItems.length})`
                            : `History (${historyItems.length})`}
                        </Button>
                      </Row>
                      {isHistoryOpen ? (
                        <Stack gap="xs">
                          {historyItems.map((item) => (
                            <FleetItemRow
                              key={item.uid}
                              botName={bot.botName}
                              item={item}
                              showWorkers
                              busy={busy}
                            />
                          ))}
                        </Stack>
                      ) : null}
                    </Stack>
                  ) : null}
                </Stack>
              </Card>
            )
          })}
        </Stack>
      )}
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
    { value: '__custom__', label: 'Custom project name…' }
  ]
  const templateOptions = data.bots.map((b) => ({
    value: b.slug,
    label: `${b.name} (${b.harness}${b.model ? ` · ${b.model}` : ''})`
  }))
  const templateBot = resolveBotTemplate(data, draft.templateSlug)
  const existingForProject = templateBot
    ? findExistingTemplateProjectBot(data, templateBot, draft.projectName)
    : undefined
  const pack = data.packs.find((p) => p.slug === templateBot?.packSlug) ?? data.packs[0]
  const availableSkills = Array.from(new Set([...(pack?.skills ?? []), ...draft.skills])).sort()
  const templateName = templateBot?.name ?? 'bot'

  return (
    <Card
      title="New bot for a project"
      description="Choose a template and project to preview the bot’s settings."
    >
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
          <Callout
            tone="warning"
            title={`This project already has a ${templateName}: ${existingForProject.name}`}
            icon="bot"
          >
            <Stack gap="xs">
              <Text size="xs">
                One {templateName} per project. Open or re-sync {existingForProject.name}, or
                choose another template above.
              </Text>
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
                    Sync existing {templateName} ({existingForProject.name})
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
                  Open existing {templateName}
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
            <KeyValue
              label={`Prefilled from ${templateName} template`}
              items={[
                { label: 'Project / Host', value: `${draft.projectName.trim() || '—'} (${draft.host})`, code: true },
                ...(draft.repoPath ? [{ label: 'Repo path', value: draft.repoPath, code: true }] : []),
                {
                  label: 'Harness / Model / Effort',
                  value: `${draft.harness} · ${draft.model || 'default'} · ${draft.effort}`,
                  code: true
                },
                { label: 'Max parallel workers', value: String(draft.maxParallelWorkers), code: true },
                { label: 'Skills', value: `${draft.skills.length}: ${draft.skills.join(', ')}` },
                {
                  label: 'Automations',
                  value:
                    draft.automations.length > 0
                      ? draft.automations.map((a) => `${a.name} (${a.schedule})`).join(', ')
                      : 'None'
                }
              ]}
            />
            <Collapsible title="Review prefilled SOUL.md & skills">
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
            icon="bot"
            disabled={saving || Boolean(existingForProject) || !templateBot}
            onPress={() => void prepareProjectBotAction()}
          >
            {saving ? 'Preparing…' : 'Confirm & watch for new bot'}
          </Button>
          <Button
            variant="ghost"
            icon="close"
            disabled={saving}
            onPress={() => set(projectBotDraft, null)}
          >
            Cancel
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function SkillEditor({ draft, saving }: { draft: SkillEditorDraft; saving: boolean }) {
  return (
    <Card
      title={`New skill in ${draft.packSlug}`}
      description="Creates skills/<slug>/SKILL.md and pushes to your pack so all devices get it."
    >
      <Stack gap="sm">
        <Input
          label="Skill slug"
          placeholder="e.g. github-git"
          value={draft.slug}
          disabled={saving}
          onChange={(value) => set(skillEditorDraft, { ...draft, slug: value })}
        />
        <Input
          label="Description (optional)"
          placeholder="Short description for SKILL.md frontmatter"
          value={draft.description}
          disabled={saving}
          onChange={(value) => set(skillEditorDraft, { ...draft, description: value })}
        />
        <Textarea
          label="SKILL.md content"
          placeholder="Skill instructions..."
          rows={8}
          value={draft.content}
          disabled={saving}
          onChange={(value) => set(skillEditorDraft, { ...draft, content: value })}
        />
        <Row gap="xs">
          <Button
            variant="solid"
            icon="check"
            disabled={saving}
            onPress={() => void saveSkillDraft()}
          >
            {saving ? 'Saving…' : 'Save & push skill'}
          </Button>
          <Button
            variant="ghost"
            icon="close"
            disabled={saving}
            onPress={() => set(skillEditorDraft, null)}
          >
            Cancel
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function PackBotOnboardingCard({
  data,
  busy
}: {
  data: PacksSnapshot
  busy: string | null
}) {
  const ob = data.packBotOnboarding
  if (ob.installed || ob.dismissed) return null
  const isStarting = busy === 'setup-pack-bot'

  return (
    <Card
      title="Do you want to set up Pack Bot?"
      description='Pack Bot sets up and verifies per-project pack bot templates when you ask (e.g. "Captain for my-repo").'
    >
      <Stack gap="sm">
        {ob.pending ? (
          <Callout tone="warning" title="One confirmation in Orca left" icon="bot">
            <Stack gap="xs">
              <Text size="xs">
                Click <Code>New bot</Code> in Orca&apos;s left Bots sidebar, enter{' '}
                <Code>Pack Bot</Code> (or keep any name), and press <Code>Create</Code>. Agent
                Packs will apply the Pack Bot template automatically and wake it to greet you.
              </Text>
              <Row gap="xs" wrap>
                <Button
                  variant="ghost"
                  size="sm"
                  icon="close"
                  disabled={Boolean(busy)}
                  onPress={() => void cancelPendingCaptainAction()}
                >
                  Cancel
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : (
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              icon="bot"
              disabled={Boolean(busy)}
              onPress={() => void startPackBotSetupAction()}
            >
              {isStarting ? 'Preparing Pack Bot…' : 'Set up Pack Bot'}
            </Button>
            <Button
              variant="ghost"
              disabled={Boolean(busy)}
              onPress={() => void dismissPackBotOnboardingAction(true)}
            >
              Not now
            </Button>
          </Row>
        )}
      </Stack>
    </Card>
  )
}

function NewPackCreator({ draft, saving }: { draft: NewPackDraft; saving: boolean }) {
  return (
    <Card
      title="Create a new pack"
      description="Scaffolds a valid pack with Pack Bot, Captain, Cody, Doug, Danny, and their skills."
    >
      <Stack gap="sm">
        <Input
          label="Pack name"
          placeholder="my-agent-pack"
          value={draft.name}
          disabled={saving}
          onChange={(value) => set(newPackDraft, { ...draft, name: value })}
        />
        <Input
          label="Folder path (optional)"
          placeholder="Leave blank for ~/Documents/agent-packs/<name>"
          value={draft.targetDir}
          disabled={saving}
          onChange={(value) => set(newPackDraft, { ...draft, targetDir: value })}
        />
        <Checkbox
          label="Initialize Git repository with initial commit"
          checked={draft.initGit}
          disabled={saving}
          onChange={(checked) => set(newPackDraft, { ...draft, initGit: checked })}
        />
        <Checkbox
          label="Set as primary pack"
          checked={draft.setPrimary}
          disabled={saving}
          onChange={(checked) => set(newPackDraft, { ...draft, setPrimary: checked })}
        />
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="add"
            disabled={saving || !draft.name.trim()}
            onPress={() => void createNewPackAction()}
          >
            {saving ? 'Creating…' : 'Create pack'}
          </Button>
          <Button
            variant="ghost"
            icon="close"
            disabled={saving}
            onPress={() => set(newPackDraft, null)}
          >
            Cancel
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const data = read(snapshot)
  const fleet = read(fleetState)
  const isLoading = read(loading)
  const tab = read(activeTab)
  const query = read(filterText).trim().toLowerCase()
  const activeNotice = read(notice)
  const currentBusy = read(busyAction)
  const draft = read(editorDraft)
  const bDraft = read(botEditorDraft)
  const projectDraft = read(projectBotDraft)
  const sDraft = read(skillEditorDraft)
  const pDraft = read(newPackDraft)
  const isSaving = read(savingEditor)
  const packBySlug = new Map(data.packs.map((p) => [p.slug, p]))

  const syncErrors = data.packs.filter((p) => p.status === 'error' && p.error)
  const filteredAgents = query
    ? data.agents.filter(
        (a) =>
          a.name.toLowerCase().includes(query) ||
          a.slug.toLowerCase().includes(query) ||
          a.harness.toLowerCase().includes(query) ||
          (a.model ?? '').toLowerCase().includes(query) ||
          a.description.toLowerCase().includes(query)
      )
    : data.agents

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={1}>Agent Packs</Heading>
        <Row gap="xs" align="center">
          {tab !== 'fleet' ? (
            <Button
              variant="outline"
              size="sm"
              icon="add"
              disabled={data.packs.length === 0 || isSaving}
              onPress={() => (tab === 'bots' ? openNewProjectBot() : openCreateAgent())}
            >
              {tab === 'bots' ? 'New bot' : 'New'}
            </Button>
          ) : null}
          <IconButton
            icon="refresh"
            label={tab === 'fleet' ? 'Refresh fleet' : 'Sync packs'}
            disabled={tab === 'fleet' ? currentBusy === 'fleet-refresh' : data.syncing}
            onPress={() => void (tab === 'fleet' ? refreshFleet() : syncPacks())}
          />
        </Row>
      </Row>

      {fleet.summaryPopoverOpen ? <FleetSummaryPopover fleet={fleet} /> : null}

      {!isLoading ? <PackBotOnboardingCard data={data} busy={currentBusy} /> : null}

      {activeNotice ? (
        <Callout
          tone={activeNotice.tone}
          title={activeNotice.title ?? (activeNotice.tone === 'danger' ? 'Error' : 'Status')}
        >
          <Text size="sm">{activeNotice.text}</Text>
        </Callout>
      ) : null}

      {syncErrors.map((pack) => (
        <Callout key={pack.slug} tone="danger" title={`Sync error: ${pack.slug}`} icon="error">
          <Text size="xs">{pack.error}</Text>
        </Callout>
      ))}

      {isLoading ? (
        <Row gap="xs" align="center">
          <Spinner label="Loading packs" />
          <Text muted size="sm">
            Loading configured packs…
          </Text>
        </Row>
      ) : (
        <Tabs
          label="Agent Packs views"
          value={tab}
          onChange={(next) =>
            set(
              activeTab,
              next === 'agents'
                ? 'agents'
                : next === 'bots'
                  ? 'bots'
                  : next === 'packs'
                    ? 'packs'
                    : 'fleet'
            )
          }
        >
          <Tab value="fleet" label="Fleet" icon="activity">
            <FleetTab fleet={fleet} busy={currentBusy} />
          </Tab>

          <Tab value="agents" label={`Agents (${data.agents.length})`} icon="agent">
            <Stack gap="md">
              {draft ? (
                <AgentEditor draft={draft} data={data} saving={isSaving} />
              ) : data.packs.length === 0 ? (
                <EmptyState
                  title="No packs configured"
                  description="Switch to the Packs tab to add a Git URL, add a local folder, create a new pack, or restore the Starter Pack."
                  icon="package"
                />
              ) : (
                <Stack gap="sm">
                  <Input
                    label="Filter agents"
                    labelHidden
                    type="search"
                    placeholder="Filter agents by name, harness, or model…"
                    value={read(filterText)}
                    onChange={(value) => set(filterText, value)}
                  />

                  <Textarea
                    label="Optional first prompt"
                    placeholder="Optional initial prompt when clicking Run <agent> here…"
                    rows={2}
                    value={read(launchPrompt)}
                    onChange={(value) => set(launchPrompt, value)}
                  />

                  {filteredAgents.length === 0 ? (
                    <EmptyState
                      title="No matching agents"
                      description="Try another filter, sync your packs, or click New to create an agent."
                      icon="search"
                    />
                  ) : (
                    <Stack gap="sm">
                      {filteredAgents.map((agent) => (
                        <AgentCard
                          key={`${agent.packSlug}:${agent.slug}`}
                          agent={agent}
                          busy={currentBusy}
                          hasWorkspace={Boolean(data.activeWorkspace)}
                          hasUpstream={Boolean(packBySlug.get(agent.packSlug)?.upstreamUrl)}
                        />
                      ))}
                    </Stack>
                  )}

                  <Text muted size="xs">
                    Orchestration:{' '}
                    <Code>
                      orca orchestration worker-start --worktree new-child --keep-open --name doug-task --agent claude --spec "..."
                    </Code>
                  </Text>

                  {(data.workspaceRecords ?? []).length > 0 ? (
                    <Collapsible title={`Recent provisioned workspaces (${(data.workspaceRecords ?? []).length})`}>
                      <Stack gap="xs">
                        {(data.workspaceRecords ?? []).slice(0, 12).map((rec) => (
                          <Card
                            key={`${rec.workspacePath}:${rec.updatedAt}`}
                            title={`${rec.workspaceName} (${rec.agentName})`}
                            description={rec.workspacePath}
                          >
                            <Stack gap="xs">
                              <Row gap="xs" wrap>
                                <Badge tone="accent">{rec.harness}</Badge>
                                <Badge tone="neutral">{rec.mode}</Badge>
                                <Badge tone="neutral">{rec.host}</Badge>
                                {rec.observedModel || rec.requestedModel ? (
                                  <Badge tone="neutral">{rec.observedModel || rec.requestedModel}</Badge>
                                ) : null}
                                {rec.observedEffort || rec.requestedEffort ? (
                                  <Badge tone="warning">{rec.observedEffort || rec.requestedEffort}</Badge>
                                ) : null}
                                <Badge tone="neutral">{rec.skills.length} skills</Badge>
                              </Row>
                              <KeyValue
                                label="Applied pack record"
                                items={[
                                  {
                                    label: 'Model / Effort',
                                    value: `${rec.observedModel ?? rec.requestedModel ?? 'default'} / ${rec.observedEffort ?? rec.requestedEffort ?? 'default'}${rec.observedSource ? ` (${rec.observedSource})` : ''}`,
                                    code: true
                                  },
                                  {
                                    label: 'Instructions',
                                    value: rec.instructionsFile ?? 'none',
                                    code: true
                                  },
                                  {
                                    label: 'Skills',
                                    value: rec.skills.length > 0 ? rec.skills.join(', ') : 'none'
                                  },
                                  {
                                    label: 'Env vars',
                                    value:
                                      rec.envVarsConfigured.length > 0
                                        ? rec.envVarsConfigured.join(', ')
                                        : 'See .orca-pack-record.json'
                                  }
                                ]}
                              />
                            </Stack>
                          </Card>
                        ))}
                      </Stack>
                    </Collapsible>
                  ) : null}
                </Stack>
              )}
            </Stack>
          </Tab>

          <Tab value="bots" label={`Bots (${data.bots.length})`} icon="bot">
            <Stack gap="md">
              {data.packBotOnboarding.installed && data.packBotOnboarding.installedBot ? (
                <Card
                  title={`Pack Bot installed (${data.packBotOnboarding.installedBot.name})`}
                  description={
                    data.packBotOnboarding.installedBot.linkedHost
                      ? `Running on ${data.packBotOnboarding.installedBot.linkedHost} (paired)`
                      : `~/.orca/bots/${data.packBotOnboarding.installedBot.folder}`
                  }
                >
                  <Stack gap="xs">
                    <Row gap="xs" wrap>
                      <Badge tone="success">Pack Bot installed</Badge>
                      <Badge tone="accent">{data.packBotOnboarding.installedBot.agent}</Badge>
                    </Row>
                    <Text size="sm">
                      Ask {data.packBotOnboarding.installedBot.name} in Bots → Chat: “Set up{' '}
                      {data.bots.find((bot) => bot.slug === 'captain')?.name ?? data.bots[0]?.name ?? 'a bot'} for{' '}
                      {data.activeWorkspace?.projectName || 'my-repo'}”.
                    </Text>
                    {!data.packBotOnboarding.installedBot.linkedHost ? (
                      <Row gap="xs" wrap>
                        <Button
                          variant="outline"
                          size="sm"
                          icon="open-external"
                          disabled={Boolean(currentBusy)}
                          onPress={() =>
                            void openWorkerThreadAction({
                              workspaceId: `folder:${data.packBotOnboarding.installedBot!.folderPath}`,
                              botName: data.packBotOnboarding.installedBot!.name
                            })
                          }
                        >
                          Open Pack Bot
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          icon="refresh"
                          disabled={Boolean(currentBusy)}
                          onPress={() => void startPackBotSetupAction()}
                        >
                          Re-sync Pack Bot
                        </Button>
                      </Row>
                    ) : null}
                  </Stack>
                </Card>
              ) : data.packBotOnboarding.dismissed ? (
                <Callout tone="neutral" title="Pack Bot not set up yet" icon="bot">
                  <Stack gap="xs">
                    <Text size="xs">
                      Set up Pack Bot anytime to commission and verify per-project pack bot templates
                      from chat.
                    </Text>
                    <Row gap="xs">
                      <Button
                        variant="solid"
                        size="sm"
                        icon="bot"
                        disabled={Boolean(currentBusy)}
                        onPress={() => void startPackBotSetupAction()}
                      >
                        Set up Pack Bot
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}

              <BotBackupsCard backups={data.backups} busy={currentBusy} />

              {data.pendingCaptain && data.pendingCaptain.templateSlug !== 'pack-bot' ? (
                <Callout
                  tone="warning"
                  title={`Waiting for new bot: ${data.pendingCaptain.botName}`}
                  icon="bot"
                >
                  <Stack gap="xs">
                    <Text size="xs">
                      In Orca&apos;s left Bots sidebar, click New bot → Name:{' '}
                      <Code>{data.pendingCaptain.botName}</Code>, Agent:{' '}
                      <Code>{data.pendingCaptain.harness}</Code> → Create. Pick that exact Agent so
                      the{' '}
                      <Code>
                        {data.bots.find((b) => b.slug === data.pendingCaptain!.templateSlug)?.name ??
                          data.pendingCaptain.templateSlug}
                      </Code>{' '}
                      template&apos;s SOUL.md, skills, settings, and automations sync automatically
                      with no second click.
                    </Text>
                    <Row gap="xs">
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="close"
                        disabled={Boolean(currentBusy)}
                        onPress={() => void cancelPendingCaptainAction()}
                      >
                        Cancel watch
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}

              {projectDraft ? (
                <ProjectBotWizard draft={projectDraft} data={data} saving={isSaving} />
              ) : bDraft ? (
                <BotEditor draft={bDraft} data={data} saving={isSaving} />
              ) : (
                <Stack gap="md">
                  <Row gap="xs" wrap>
                    <Button
                      variant="solid"
                      size="sm"
                      icon="bot"
                      disabled={data.packs.length === 0 || isSaving}
                      onPress={() => openNewProjectBot()}
                    >
                      New bot for a project
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon="add"
                      disabled={data.packs.length === 0 || isSaving}
                      onPress={() => openCreateBot()}
                    >
                      New template
                    </Button>
                  </Row>

                  {data.bots.length === 0 ? (
                    <EmptyState
                      title="No pack bots yet"
                      description="Add bots/<slug>/bot.md to a pack or click New template above."
                      icon="bot"
                    />
                  ) : (
                    <Stack gap="sm">
                      {data.bots.map((bot) => (
                        <BotCard
                          key={`${bot.packSlug}:${bot.slug}`}
                          bot={bot}
                          busy={currentBusy}
                          projectName={data.activeWorkspace?.projectName}
                          hasUpstream={Boolean(packBySlug.get(bot.packSlug)?.upstreamUrl)}
                        />
                      ))}
                    </Stack>
                  )}

                  <Separator />

                  <Collapsible
                    title={`Installed Orca bots (${data.installedBots.length})`}
                    defaultOpen={data.installedBots.length > 0}
                  >
                    {data.installedBots.length === 0 ? (
                      <Text muted size="xs">
                        No bots created in Orca yet. Click New bot for a project above.
                      </Text>
                    ) : (
                      <Stack gap="xs">
                        {data.installedBots.map((ib) => (
                          <Card key={ib.id} title={ib.name} description={`~/.orca/bots/${ib.folder}`}>
                            <Stack gap="xs">
                              <Row gap="xs" wrap>
                                <Badge tone="accent">{ib.agent}</Badge>
                                {ib.linkedProject || ib.syncedProject ? (
                                  <Badge tone="success">
                                    project: {ib.linkedProject ?? ib.syncedProject}
                                    {ib.linkedHost ? ` (${ib.linkedHost})` : ''}
                                  </Badge>
                                ) : null}
                                {ib.syncedBotSlug ? (
                                  <Badge tone="neutral">pack: {ib.syncedBotSlug}</Badge>
                                ) : null}
                              </Row>
                              {ib.soulPreview ? (
                                <Text muted size="xs">
                                  {ib.soulPreview}
                                </Text>
                              ) : null}
                              {data.bots.length > 0 ? (
                                <Row gap="xs" wrap>
                                  {data.bots.map((packBot) => (
                                    <Button
                                      key={`${ib.id}:${packBot.slug}`}
                                      variant="outline"
                                      size="sm"
                                      icon="refresh"
                                      disabled={Boolean(currentBusy)}
                                      onPress={() => void syncBotFromPack(packBot, ib.folder)}
                                    >
                                      Sync {packBot.name} here
                                    </Button>
                                  ))}
                                </Row>
                              ) : null}
                            </Stack>
                          </Card>
                        ))}
                      </Stack>
                    )}
                  </Collapsible>
                </Stack>
              )}
            </Stack>
          </Tab>

          <Tab value="packs" label={`Packs (${data.packs.length})`} icon="package">
            <Stack gap="md">
              {sDraft ? <SkillEditor draft={sDraft} saving={isSaving} /> : null}
              {pDraft ? <NewPackCreator draft={pDraft} saving={isSaving} /> : null}

              <Card
                title="Add pack source"
                description="Add any Git repository URL (HTTPS or SSH, public or private via your git credentials) or a local folder path. Packs are validated on add."
              >
                <Stack gap="sm">
                  <Input
                    label="Git URL or local folder"
                    placeholder="https://github.com/your-org/agent-pack.git or ~/my-pack"
                    value={read(newPackUrl)}
                    disabled={currentBusy === 'add-pack'}
                    onChange={(value) => set(newPackUrl, value)}
                    onSubmit={() => void addPackSource()}
                  />
                  <Row gap="xs" wrap>
                    <Button
                      variant="solid"
                      icon="add"
                      disabled={currentBusy === 'add-pack' || !read(newPackUrl).trim()}
                      onPress={() => void addPackSource()}
                    >
                      {currentBusy === 'add-pack' ? 'Validating & adding…' : 'Add & sync'}
                    </Button>
                    <Button
                      variant="outline"
                      icon="folder"
                      disabled={Boolean(currentBusy) || isSaving}
                      onPress={() => openCreateNewPack()}
                    >
                      Create a new pack
                    </Button>
                  </Row>
                </Stack>
              </Card>

              {data.packs.length > 1 ? (
                <Text muted size="xs">
                  Priority rule: the Primary pack wins when two packs define the same agent or bot
                  slug, followed by list order below.
                  {data.agentCollisions.length > 0
                    ? ` Active overrides: ${data.agentCollisions
                        .map((c) => `${c.slug} → ${c.winnerPack}`)
                        .join(', ')}.`
                    : ''}
                </Text>
              ) : null}

              <Separator />

              {data.packs.length === 0 ? (
                <Stack gap="sm">
                  <EmptyState
                    title="No pack sources configured"
                    description="Add a Git URL or local folder above, create a new pack, or restore the bundled Starter Pack."
                    icon="package"
                  />
                  <Row gap="xs" wrap>
                    <Button
                      variant="solid"
                      size="sm"
                      icon="package"
                      disabled={Boolean(currentBusy)}
                      onPress={() => void restoreStarterPackAction()}
                    >
                      Restore Starter Pack
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      icon="folder"
                      disabled={Boolean(currentBusy)}
                      onPress={() => openCreateNewPack()}
                    >
                      Create a new pack
                    </Button>
                  </Row>
                </Stack>
              ) : (
                <Stack gap="sm">
                  {data.packs.map((pack) => {
                    const updates = pack.upstreamUpdates ?? []
                    const actionableUpdates = updates.filter((u) => !u.pinned)
                    const conflictingUpdates = actionableUpdates.filter((u) => u.hasConflict)
                    const showUpdateBanner = updates.length > 0 && !pack.upstreamSkipped
                    const sourceLabel =
                      pack.sourceKind === 'starter'
                        ? 'Starter pack'
                        : pack.sourceKind === 'local'
                          ? 'Local folder'
                          : pack.role === 'mine'
                            ? 'My pack'
                            : 'Upstream template'

                    return (
                      <Card
                        key={pack.slug}
                        title={pack.slug}
                        description={
                          pack.sourceKind === 'starter'
                            ? 'Bundled default pack (read-only)'
                            : pack.localPath || pack.url
                        }
                      >
                        <Stack gap="sm">
                          <Row gap="xs" wrap>
                            {pack.isPrimary ? <Badge tone="accent">Primary</Badge> : null}
                            <Badge
                              tone={
                                pack.sourceKind === 'starter'
                                  ? 'neutral'
                                  : pack.sourceKind === 'local'
                                    ? 'success'
                                    : pack.role === 'mine'
                                      ? 'accent'
                                      : 'warning'
                              }
                            >
                              {sourceLabel}
                            </Badge>
                            <Badge
                              tone={
                                pack.status === 'ready'
                                  ? 'success'
                                  : pack.status === 'error'
                                    ? 'danger'
                                    : 'warning'
                              }
                            >
                              {pack.status}
                            </Badge>
                            {pack.commitSha ? <Badge tone="neutral">{pack.commitSha}</Badge> : null}
                            <Badge tone="neutral">{pack.agentCount} agents</Badge>
                            <Badge tone="neutral">{pack.botCount} bots</Badge>
                            <Badge tone="neutral">{pack.skillCount} skills</Badge>
                            {pack.pendingSyncCount > 0 ? (
                              <Badge tone="warning">{pack.pendingSyncCount} pending sync</Badge>
                            ) : null}
                          </Row>

                          <Text muted size="xs">
                            Synced {formatSyncTime(pack.lastSyncedAt)}
                            {pack.commitSha ? ` · commit ${pack.commitSha}` : ''}
                            {pack.commitSubject ? ` — ${pack.commitSubject}` : ''}
                          </Text>

                          {pack.error ? (
                            <Text tone="danger" size="xs">
                              {pack.error}
                            </Text>
                          ) : null}
                          {pack.validationWarnings && pack.validationWarnings.length > 0 ? (
                            <Text tone="warning" size="xs">
                              Validation warning: {pack.validationWarnings.join(' ')}
                            </Text>
                          ) : null}
                          {pack.recoveryNote ? (
                            <Text tone="warning" size="xs">
                              {pack.recoveryNote}
                            </Text>
                          ) : null}
                          {pack.upstreamError ? (
                            <Text tone="warning" size="xs">
                              Upstream check: {pack.upstreamError}
                            </Text>
                          ) : null}

                          {pack.pendingSyncCount > 0 ? (
                            <Callout
                              tone="warning"
                              title={`${pack.pendingSyncCount} edit(s) pending sync`}
                              icon="upload"
                            >
                              <Stack gap="xs">
                                <Text size="xs">
                                  Queued locally while offline/unpushable:{' '}
                                  {(pack.pendingSyncItems ?? []).join(', ')}. Retries automatically on
                                  next sync or launch.
                                </Text>
                                <Row gap="xs">
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    icon="refresh"
                                    disabled={Boolean(currentBusy)}
                                    onPress={() => void retryPendingSyncAction(pack.slug)}
                                  >
                                    {currentBusy === `retry:${pack.slug}` ? 'Retrying…' : 'Retry sync now'}
                                  </Button>
                                </Row>
                              </Stack>
                            </Callout>
                          ) : null}

                          {!pack.canPush && !pack.upstreamUrl && pack.sourceKind === 'git' ? (
                            <Callout
                              tone="warning"
                              title="Read-only template pack"
                              icon="branch"
                            >
                              <Stack gap="xs">
                                <Text size="xs">
                                  Create a private copy under your GitHub account so edits sync across
                                  all your devices and you can opt into upstream updates.
                                </Text>
                                <Row gap="xs">
                                  <Button
                                    variant="solid"
                                    size="sm"
                                    icon="branch"
                                    disabled={Boolean(currentBusy)}
                                    onPress={() => void makePackMineAction(pack)}
                                  >
                                    {currentBusy === `mine:${pack.slug}`
                                      ? 'Creating private copy…'
                                      : 'Make it mine'}
                                  </Button>
                                </Row>
                              </Stack>
                            </Callout>
                          ) : null}

                          {pack.upstreamUrl ? (
                            <Stack gap="xs">
                              <Text muted size="xs">
                                Upstream template: <Code>{pack.upstreamUrl}</Code>
                              </Text>
                              <Select
                                label="Upstream updates"
                                value={pack.updatePolicy}
                                disabled={Boolean(currentBusy)}
                                options={UPDATE_POLICY_OPTIONS}
                                onChange={(val) =>
                                  void setPackUpdatePolicy(pack.slug, val as UpstreamUpdatePolicy)
                                }
                              />

                              {showUpdateBanner ? (
                                <Callout
                                  tone={conflictingUpdates.length > 0 ? 'danger' : 'warning'}
                                  title={`${updates.length} upstream update(s) available`}
                                  icon="download"
                                >
                                  <Stack gap="xs">
                                    <Text size="xs">
                                      {actionableUpdates.length} mergeable
                                      {updates.length - actionableUpdates.length > 0
                                        ? `, ${updates.length - actionableUpdates.length} pinned (Keep mine)`
                                        : ''}
                                      {conflictingUpdates.length > 0
                                        ? `, ${conflictingUpdates.length} conflict(s) need your choice`
                                        : ''}
                                      .
                                    </Text>
                                    <Row gap="xs" wrap>
                                      <Button
                                        variant="solid"
                                        size="sm"
                                        icon="check"
                                        disabled={Boolean(currentBusy)}
                                        onPress={() => void acceptUpstreamAction(pack.slug)}
                                      >
                                        {currentBusy === `accept:${pack.slug}`
                                          ? 'Merging…'
                                          : 'Accept'}
                                      </Button>
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        icon="close"
                                        disabled={Boolean(currentBusy)}
                                        onPress={() => void skipUpstreamAction(pack.slug)}
                                      >
                                        {currentBusy === `skip:${pack.slug}` ? 'Skipping…' : 'Skip'}
                                      </Button>
                                    </Row>
                                    <Collapsible title={`View diff (${updates.length} file(s))`}>
                                      <Stack gap="xs">
                                        {updates.map((u) => (
                                          <Card
                                            key={u.path}
                                            title={u.path}
                                            description={`${u.status} · ${u.itemKind}${u.itemSlug ? `:${u.itemSlug}` : ''}`}
                                          >
                                            <Stack gap="xs">
                                              <Row gap="xs" wrap>
                                                <Badge tone="neutral">{u.status}</Badge>
                                                {u.pinned ? (
                                                  <Badge tone="accent">pinned (skipped)</Badge>
                                                ) : null}
                                                {u.hasConflict ? (
                                                  <Badge tone="danger">conflict</Badge>
                                                ) : null}
                                              </Row>
                                              {u.diff ? <Code block>{u.diff}</Code> : null}
                                              {u.hasConflict && !u.pinned ? (
                                                <Row gap="xs" wrap>
                                                  <Button
                                                    variant="outline"
                                                    size="sm"
                                                    disabled={Boolean(currentBusy)}
                                                    onPress={() =>
                                                      void acceptUpstreamAction(pack.slug, {
                                                        paths: [u.path],
                                                        conflictResolution: 'keep-mine'
                                                      })
                                                    }
                                                  >
                                                    Keep mine
                                                  </Button>
                                                  <Button
                                                    variant="solid"
                                                    tone="danger"
                                                    size="sm"
                                                    disabled={Boolean(currentBusy)}
                                                    onPress={() =>
                                                      void acceptUpstreamAction(pack.slug, {
                                                        paths: [u.path],
                                                        conflictResolution: 'use-upstream'
                                                      })
                                                    }
                                                  >
                                                    Use upstream
                                                  </Button>
                                                </Row>
                                              ) : null}
                                            </Stack>
                                          </Card>
                                        ))}
                                      </Stack>
                                    </Collapsible>
                                  </Stack>
                                </Callout>
                              ) : pack.upstreamSkipped && updates.length > 0 ? (
                                <Row gap="xs" align="center" wrap>
                                  <Text muted size="xs">
                                    Skipped {updates.length} upstream update(s) (
                                    {pack.upstreamHeadSha?.slice(0, 7)}).
                                  </Text>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={Boolean(currentBusy)}
                                    onPress={() => void acceptUpstreamAction(pack.slug)}
                                  >
                                    Accept anyway
                                  </Button>
                                </Row>
                              ) : null}
                            </Stack>
                          ) : null}

                          <Row gap="xs" wrap>
                            {!pack.isPrimary ? (
                              <Button
                                variant="solid"
                                size="sm"
                                icon="star"
                                disabled={Boolean(currentBusy)}
                                onPress={() => void setPrimaryPackAction(pack.url, pack.slug)}
                              >
                                {currentBusy === `primary:${pack.slug}` ? 'Setting…' : 'Set as primary'}
                              </Button>
                            ) : null}
                            <Button
                              variant="outline"
                              size="sm"
                              icon="refresh"
                              disabled={data.syncing || Boolean(currentBusy)}
                              onPress={() => void syncPacks()}
                            >
                              Sync
                            </Button>
                            {pack.canPush ? (
                              <Button
                                variant="outline"
                                size="sm"
                                icon="add"
                                disabled={Boolean(currentBusy) || isSaving}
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
                              disabled={Boolean(currentBusy)}
                              onPress={() => void removePackSource(pack.url, pack.slug)}
                            >
                              {currentBusy === `rm:${pack.slug}` ? 'Removing…' : 'Remove'}
                            </Button>
                          </Row>
                        </Stack>
                      </Card>
                    )
                  })}
                </Stack>
              )}
            </Stack>
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
