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
  mcpServers: string[]
  packSlug: string
  packUrl: string
  instructionsPreview: string
}

export interface PackSummary {
  slug: string
  url: string
  status: 'ready' | 'syncing' | 'error'
  error?: string
  lastSyncedAt?: number
  agentCount: number
  skillCount: number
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
      output: { applied: boolean; agentSlug: string; workspacePath: string; writtenPaths: string[]; notes: string[] }
    }
  }
  interface PluginPanelEvents {
    'packs.updated': PacksSnapshot
  }
}
