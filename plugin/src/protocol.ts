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

export interface PackSummary {
  slug: string
  url: string
  status: 'ready' | 'syncing' | 'error'
  error?: string
  lastSyncedAt?: number
  agentCount: number
  skillCount: number
  skills: string[]
  hasLocalChanges: boolean
}

export interface PacksSnapshot {
  packUrlsText: string
  packs: PackSummary[]
  agents: PackAgentSummary[]
  syncing: boolean
  selectedAgentSlug: string | null
  activeWorkspace: {
    id: string
    name: string
    branch: string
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
  }
  interface PluginPanelEvents {
    'packs.updated': PacksSnapshot
  }
}
