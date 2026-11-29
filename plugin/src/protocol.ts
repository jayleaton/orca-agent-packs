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
  instructions: string
  instructionsPreview: string
  hasLocalChanges: boolean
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
  soul: string
  soulPreview: string
  hasLocalChanges: boolean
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
}

export interface PackSummary {
  slug: string
  url: string
  status: 'ready' | 'syncing' | 'error'
  error?: string
  recoveryNote?: string
  lastSyncedAt?: number
  agentCount: number
  botCount: number
  skillCount: number
  skills: string[]
  hasLocalChanges: boolean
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

export interface PacksSnapshot {
  packUrlsText: string
  packs: PackSummary[]
  agents: PackAgentSummary[]
  bots: PackBotSummary[]
  installedBots: InstalledOrcaBotSummary[]
  workspaceRecords: WorkspaceRecordEntry[]
  syncing: boolean
  selectedAgentSlug: string | null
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

declare module 'orca' {
  interface PluginRequests {
    'packs.state': {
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
    'packs.createProjectBot': {
      input: { slug: string; projectName?: string }
      output: SyncBotActionResponse
    }
    'packs.syncBot': {
      input: { slug: string; botFolder?: string; projectName?: string }
      output: SyncBotActionResponse
    }
    'packs.workspaceRecords': {
      input?: { workspacePath?: string; limit?: number }
      output: { host: string; records: WorkspaceRecordEntry[] }
    }
  }
  interface PluginPanelEvents {
    'packs.updated': PacksSnapshot
  }
}
