export interface McpServerSpec {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export interface AgentFallbackSpec {
  harness: string
  model?: string
  effort?: string
}

export interface BotAutomationSpec {
  name: string
  schedule: string
  prompt: string
  enabled?: boolean
}

export type UpstreamUpdatePolicy = 'auto' | 'notify' | 'off'

export interface UpstreamFileUpdate {
  path: string
  status: 'A' | 'M' | 'D'
  itemKind: 'agent' | 'bot' | 'skill' | 'other'
  itemSlug?: string
  pinned: boolean
  hasConflict: boolean
  diff: string
}

export interface PackAgentSummary {
  slug: string
  name: string
  description: string
  harness: string
  model?: string
  effort?: string
  fallbacks: AgentFallbackSpec[]
  skills: string[]
  mcp: Record<string, McpServerSpec>
  mcpServers: string[]
  packSlug: string
  packUrl: string
  overriddenPacks?: string[]
  instructions: string
  instructionsPreview: string
  hasLocalChanges: boolean
  pinned?: boolean
}

export interface PackBotSummary {
  slug: string
  name: string
  description: string
  harness: string
  model?: string
  effort?: string
  maxParallelWorkers?: number
  skills: string[]
  automations: BotAutomationSpec[]
  packSlug: string
  packUrl: string
  overriddenPacks?: string[]
  soul: string
  soulPreview: string
  hasLocalChanges: boolean
  pinned?: boolean
}

export interface InstalledOrcaBotSummary {
  id: string
  name: string
  folder: string
  folderPath: string
  agent: string
  soulPreview: string
  syncedBotSlug?: string
  syncedPackSlug?: string
  syncedProject?: string
  linkedProject?: string
  linkedHost?: string
  linkedRepoPath?: string
}

export interface OrcaProjectSummary {
  id: string
  name: string
  path: string
  host: string
  hostId: string
  kind: 'git' | 'folder'
}

export interface PendingCaptainSetup {
  botName: string
  templateSlug: string
  projectName: string
  repoPath?: string
  host: string
  harness: string
  model?: string
  effort?: string
  maxParallelWorkers?: number
  skills: string[]
  automations: BotAutomationSpec[]
  soul: string
  createdAt: number
}

export interface PackSummary {
  slug: string
  url: string
  sourceKind: 'starter' | 'local' | 'git'
  isPrimary: boolean
  priority: number
  localPath?: string
  role: 'mine' | 'upstream'
  canPush: boolean
  status: 'ready' | 'syncing' | 'error'
  error?: string
  recoveryNote?: string
  validationWarnings?: string[]
  commitSha?: string
  commitSubject?: string
  lastSyncedAt?: number
  agentCount: number
  botCount: number
  skillCount: number
  skills: string[]
  hasLocalChanges: boolean
  pendingSyncCount: number
  pendingSyncItems?: string[]
  upstreamUrl?: string
  updatePolicy: UpstreamUpdatePolicy
  pinnedAgents: string[]
  pinnedBots: string[]
  upstreamHeadSha?: string
  upstreamUpdates: UpstreamFileUpdate[]
  upstreamSkipped?: boolean
  upstreamError?: string
}

export interface PackBotOnboardingState {
  installed: boolean
  installedBot?: InstalledOrcaBotSummary
  dismissed: boolean
  pending: boolean
  templateAvailable: boolean
  hasOtherBots: boolean
}

export interface AgentCollisionInfo {
  slug: string
  winnerPack: string
  shadowedPacks: string[]
}

export interface WorkspaceRecordEntry {
  workspacePath: string
  workspaceName: string
  workspaceId?: string
  host: string
  mode: 'chat-provision' | 'terminal-launch'
  agentSlug: string
  agentName: string
  packSlug: string
  harness: string
  requestedModel?: string
  requestedEffort?: string
  observedModel?: string
  observedEffort?: string
  observedSource?: string
  skillsDir: string
  skills: string[]
  instructionsFile?: string
  envVarsConfigured: string[]
  envNote?: string
  recordedAt: string
  updatedAt: string
}

export interface BotBackupPeerStatus {
  name: string
  status: 'ok' | 'offline' | 'no-plugin' | 'needs-update' | 'no-workspace' | 'error'
  runtimeId?: string
  detail?: string
  backups: number
  pushed?: number
  checkedAt: number
}

export interface BotBackupEntry {
  botKey: string
  botName: string
  agent: string
  templateSlug?: string
  project?: string
  ownerName: string
  ownerIsHere: boolean
  epoch: number
  role: 'primary' | 'standby' | 'paused'
  localBotName?: string
  takenAt: number
  openItems: number
  takeoverTargets: BotTakeoverTarget[]
}

/** A machine this bot can be taken over on: this machine (`here`) or a reachable paired machine by environment name. */
export interface BotTakeoverTarget {
  machine: string
  here: boolean
}

export interface BotBackupsState {
  enabled: boolean
  hostName: string
  peers: BotBackupPeerStatus[]
  entries: BotBackupEntry[]
  lastCycleAt: number
  running: boolean
  pendingTakeover: { botKey: string; botName: string } | null
}

export interface BotTakeoverResponse {
  snapshot: PacksSnapshot
  restored: boolean
  needsUiCreation: boolean
  botName: string
  message: string
}

export interface PacksSnapshot {
  packUrlsText: string
  packs: PackSummary[]
  usingStarterFallback: boolean
  agentCollisions: AgentCollisionInfo[]
  agents: PackAgentSummary[]
  bots: PackBotSummary[]
  installedBots: InstalledOrcaBotSummary[]
  packBotOnboarding: PackBotOnboardingState
  projects: OrcaProjectSummary[]
  pendingCaptain: PendingCaptainSetup | null
  backups: BotBackupsState
  workspaceRecords: WorkspaceRecordEntry[]
  syncing: boolean
  selectedAgentSlug: string | null
  defaultTab?: 'fleet' | 'agents' | 'bots' | 'packs'
  activeWorkspace: {
    id: string
    name: string
    branch: string
    projectName?: string
    matchedAgentSlug: string | null
  } | null
}

export interface SaveAgentRequest {
  packSlug: string
  originalSlug?: string
  slug: string
  name: string
  description: string
  harness: string
  model?: string
  effort?: string
  skills: string[]
  mcp: Record<string, McpServerSpec>
  instructions: string
}

export interface SaveSkillRequest {
  packSlug: string
  slug: string
  name?: string
  description?: string
  content: string
}

export interface SaveAgentResponse {
  snapshot: PacksSnapshot
  slug: string
  pushed: boolean
  viaPr?: boolean
  prUrl?: string
  commitSha?: string
  hasLocalChanges: boolean
  message: string
}

export interface SaveBotRequest {
  packSlug: string
  originalSlug?: string
  slug: string
  name: string
  description: string
  harness: string
  model?: string
  effort?: string
  maxParallelWorkers?: number
  skills: string[]
  automations: BotAutomationSpec[]
  soul: string
}

export interface SyncBotActionResponse {
  snapshot: PacksSnapshot
  synced: boolean
  needsUiCreation?: boolean
  suggestedName: string
  harness: string
  botFolder?: string
  automationsCreated?: number
  automationsUpdated?: number
  message: string
}

export interface MakeItMineResponse {
  snapshot: PacksSnapshot
  newUrl: string
  newPackSlug: string
  upstreamUrl: string
  message: string
}

export interface AcceptUpstreamResponse {
  snapshot: PacksSnapshot
  appliedPaths: string[]
  skippedPinned: string[]
  conflictsRemaining: string[]
  pushed: boolean
  message: string
}

export interface FleetCounts {
  running: number
  needsYou: number
  waiting: number
  failed: number
  doneToday: number
}

export interface FleetGateOption {
  label: string
  detail?: string
  recommended?: boolean
}

export interface FleetGateQuestion {
  source: 'bot-item' | 'orchestration-gate'
  gateId?: string
  itemNumber?: number
  botName?: string
  environment?: string
  prompt: string
  context?: string
  options: FleetGateOption[]
  threadWorkspaceId?: string
  threadTerminalId?: string
}

export interface FleetWorkerRow {
  id: string
  dispatchId?: string
  agentSlug: string
  agentName: string
  harness?: string
  worktreeName: string
  workspaceId?: string
  workspacePath?: string
  terminalId?: string
  host: string
  environment: string
  state: 'running' | 'needs-you' | 'waiting' | 'done' | 'failed'
  startedAt?: number
  settledAt?: number
  model?: string
  effort?: string
  observedSource?: string
  actualSource?: 'session-jsonl' | 'launch-effective' | 'workspace-config' | 'configured'
  configuredHarness?: string
  configuredModel?: string
  configuredEffort?: string
  mismatchWarning?: string
  note?: string
  dispatchCount?: number
}

export interface FleetItemGroup {
  uid: string
  number?: number
  title: string
  status: 'in_progress' | 'needs_you' | 'waiting' | 'planned' | 'done' | 'canceled'
  environment: string
  botName: string
  waitNote?: string
  gate?: FleetGateQuestion
  workers: FleetWorkerRow[]
  updatedAt: number
  closedAt?: number
}

export interface FleetBotCounts {
  running: number
  waiting: number
  needsYou: number
  failed: number
}

export interface FleetBotGroup {
  botId: string
  botName: string
  projectName?: string
  host: string
  environment: string
  activeWorkers: number
  maxParallelWorkers: number
  counts?: FleetBotCounts
  items: FleetItemGroup[]
}

export interface FleetHostHealth {
  id: string
  name: string
  isLocal: boolean
  reachable: boolean
  orcaWindowOpen: boolean
  runningWorkers: number
  maxSlots: number
  localhostOnlyWarning?: boolean
  listenSummary?: string
  packCommitSha?: string
  error?: string
}

export interface FleetQuotaWarning {
  source: string
  message: string
  host?: string
}

export interface FleetPackDrift {
  packSlug: string
  localSha?: string
  remoteSha?: string
  remoteHost: string
  drifted: boolean
}

export interface FleetSnapshot {
  updatedAt: number
  counts: FleetCounts
  bots: FleetBotGroup[]
  hosts: FleetHostHealth[]
  quotaWarnings: FleetQuotaWarning[]
  packDrifts: FleetPackDrift[]
  summaryPopoverOpen: boolean
  defaultExpandedBotIds?: string[]
}

export interface OpenThreadRequest {
  workspaceId?: string
  terminalId?: string
  worktreeName?: string
  environment?: string
  botName?: string
}

export interface OpenThreadResponse {
  opened: boolean
  method: string
  message: string
}

export interface AnswerGateRequest {
  source: 'bot-item' | 'orchestration-gate'
  gateId?: string
  itemNumber?: number
  botName?: string
  environment?: string
  answer: string
}

export interface AnswerGateResponse {
  resolved: boolean
  snapshot: FleetSnapshot
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    'packs.state': {
      input?: Record<string, never>
      output: PacksSnapshot
    }
    'packs.panelOpened': {
      input?: Record<string, never>
      output: PacksSnapshot
    }
    'packs.sync': {
      input?: Record<string, never>
      output: PacksSnapshot
    }
    'packs.setPackUrls': {
      input: { packUrls: string }
      output: PacksSnapshot
    }
    'packs.addPackUrl': {
      input: { url: string }
      output: PacksSnapshot
    }
    'packs.removePackUrl': {
      input: { url: string }
      output: PacksSnapshot
    }
    'packs.setPrimaryPack': {
      input: { url: string }
      output: PacksSnapshot
    }
    'packs.createPack': {
      input: {
        name: string
        targetDir?: string
        initGit?: boolean
        setPrimary?: boolean
      }
      output: {
        snapshot: PacksSnapshot
        dir: string
        slug: string
        gitInitialized: boolean
        message: string
      }
    }
    'packs.restoreStarterPack': {
      input?: Record<string, never>
      output: PacksSnapshot
    }
    'packs.startPackBotSetup': {
      input?: { harness?: string }
      output: {
        snapshot: PacksSnapshot
        alreadyInstalled?: boolean
        message: string
      }
    }
    'packs.dismissPackBotOnboarding': {
      input: { dismissed: boolean }
      output: PacksSnapshot
    }
    'packs.select': {
      input: { slug: string | null }
      output: { selectedAgentSlug: string | null }
    }
    'packs.launch': {
      input: { slug: string; prompt?: string }
      output: { terminalId: string; workspaceId: string; agent: string }
    }
    'packs.apply': {
      input: { slug: string; workspacePath?: string }
      output: {
        applied: boolean
        agentSlug: string
        workspacePath: string
        writtenPaths: string[]
        notes: string[]
      }
    }
    'packs.saveAgent': {
      input: SaveAgentRequest
      output: SaveAgentResponse
    }
    'packs.saveSkill': {
      input: SaveSkillRequest
      output: SaveAgentResponse
    }
    'packs.resetAgentOverride': {
      input: { packSlug: string; slug: string }
      output: PacksSnapshot
    }
    'packs.saveBot': {
      input: SaveBotRequest
      output: SaveAgentResponse
    }
    'packs.resetBotOverride': {
      input: { packSlug: string; slug: string }
      output: PacksSnapshot
    }
    'packs.retryPendingSync': {
      input: { packSlug: string }
      output: { snapshot: PacksSnapshot; pushed: boolean; message: string }
    }
    'packs.makeItMine': {
      input: { packSlug: string; repoName?: string; targetUrl?: string }
      output: MakeItMineResponse
    }
    'packs.setUpdatePolicy': {
      input: { packSlug: string; updatePolicy: UpstreamUpdatePolicy }
      output: PacksSnapshot
    }
    'packs.togglePin': {
      input: { packSlug: string; kind: 'agent' | 'bot'; slug: string; pinned: boolean }
      output: PacksSnapshot
    }
    'packs.acceptUpstreamUpdates': {
      input: {
        packSlug: string
        paths?: string[]
        conflictResolution?: 'keep-mine' | 'use-upstream'
      }
      output: AcceptUpstreamResponse
    }
    'packs.skipUpstreamUpdates': {
      input: { packSlug: string }
      output: PacksSnapshot
    }
    'packs.createProjectBot': {
      input: { slug: string; projectName?: string }
      output: SyncBotActionResponse
    }
    'packs.prepareProjectCaptain': {
      input: {
        templateSlug: string
        botName: string
        projectName: string
        repoPath?: string
        host?: string
        harness: string
        model?: string
        effort?: string
        maxParallelWorkers?: number
        skills: string[]
        automations: BotAutomationSpec[]
        soul: string
      }
      output: {
        snapshot: PacksSnapshot
        syncedImmediately: boolean
        existingBotName?: string
        message: string
      }
    }
    'packs.cancelPendingCaptain': {
      input?: Record<string, never>
      output: PacksSnapshot
    }
    'packs.syncBot': {
      input: { slug: string; botFolder?: string; projectName?: string }
      output: SyncBotActionResponse
    }
    'packs.workspaceRecords': {
      input?: { workspacePath?: string; limit?: number }
      output: { host: string; records: WorkspaceRecordEntry[] }
    }
    'backups.syncNow': {
      input?: Record<string, never>
      output: PacksSnapshot
    }
    'backups.takeover': {
      input: { botKey: string; machine?: string }
      output: BotTakeoverResponse
    }
    'fleet.state': {
      input?: Record<string, never>
      output: FleetSnapshot
    }
    'fleet.refresh': {
      input?: Record<string, never>
      output: FleetSnapshot
    }
    'fleet.setSummaryOpen': {
      input: { open: boolean }
      output: FleetSnapshot
    }
    'fleet.openThread': {
      input: OpenThreadRequest
      output: OpenThreadResponse
    }
    'fleet.answerGate': {
      input: AnswerGateRequest
      output: AnswerGateResponse
    }
  }
  interface PluginPanelEvents {
    'packs.updated': PacksSnapshot
    'fleet.updated': FleetSnapshot
  }
}
