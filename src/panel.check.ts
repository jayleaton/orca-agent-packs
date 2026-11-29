import { defineCheck } from 'orca/testing'

const EMPTY_STATE = {
  packUrlsText: '',
  packs: [],
  agents: [],
  bots: [],
  installedBots: [],
  projects: [],
  pendingCaptain: null,
  workspaceRecords: [],
  syncing: false,
  selectedAgentSlug: null,
  activeWorkspace: null
}

const EMPTY_FLEET = {
  updatedAt: 0,
  counts: { running: 0, needsYou: 0, waiting: 0, failed: 0, doneToday: 0 },
  bots: [],
  hosts: [],
  quotaWarnings: [],
  packDrifts: [],
  summaryPopoverOpen: false
}

const LOADED_STATE = {
  packUrlsText: 'https://github.com/jayleaton/agent-pack.git',
  packs: [
    {
      slug: 'jayleaton-agent-pack',
      url: 'https://github.com/jayleaton/agent-pack.git',
      role: 'mine' as const,
      canPush: true,
      status: 'ready' as const,
      commitSha: 'a1b2c3d',
      commitSubject: 'Update agent cody',
      lastSyncedAt: 1795929139828,
      agentCount: 2,
      botCount: 1,
      skillCount: 3,
      skills: ['diagnose', 'github-git', 'principle-prove-it-works'],
      hasLocalChanges: false,
      pendingSyncCount: 0,
      updatePolicy: 'notify' as const,
      pinnedAgents: [],
      pinnedBots: [],
      upstreamUpdates: []
    }
  ],
  agents: [
    {
      slug: 'cody',
      name: 'Cody',
      description: 'Code, research and computer use',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      fallbacks: [],
      skills: ['principle-prove-it-works', 'diagnose', 'github-git'],
      mcp: {},
      mcpServers: [],
      packSlug: 'jayleaton-agent-pack',
      packUrl: 'https://github.com/jayleaton/agent-pack.git',
      instructions: 'Senior software architect & engineer.',
      instructionsPreview: 'Senior software architect & engineer.',
      hasLocalChanges: false,
      pinned: false
    },
    {
      slug: 'doug',
      name: 'Doug',
      description: 'General Coder Agent',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
      fallbacks: [],
      skills: ['principle-prove-it-works', 'diagnose'],
      mcp: {},
      mcpServers: [],
      packSlug: 'jayleaton-agent-pack',
      packUrl: 'https://github.com/jayleaton/agent-pack.git',
      instructions: 'Senior software architect & engineer.',
      instructionsPreview: 'Senior software architect & engineer.',
      hasLocalChanges: false,
      pinned: false
    }
  ],
  bots: [
    {
      slug: 'captain',
      name: 'Captain',
      description: 'Per-project Orca coordinator.',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
      maxParallelWorkers: 15,
      skills: ['principle-prove-it-works', 'diagnose', 'github-git'],
      automations: [],
      packSlug: 'jayleaton-agent-pack',
      packUrl: 'https://github.com/jayleaton/agent-pack.git',
      soul: 'You are Captain for {{project}}.',
      soulPreview: 'You are Captain for {{project}}.',
      hasLocalChanges: false,
      pinned: false
    }
  ],
  installedBots: [
    {
      id: 'bot-1',
      name: 'Orca',
      folder: 'captain-orca-agent-packs',
      folderPath: '/Users/me/.orca/bots/captain-orca-agent-packs',
      agent: 'claude',
      soulPreview: 'You are Captain for orca-agent-packs.',
      syncedBotSlug: 'captain',
      syncedProject: 'orca-agent-packs',
      linkedProject: 'orca-agent-packs',
      linkedHost: 'Studio-01'
    }
  ],
  projects: [
    {
      id: 'proj-1',
      name: 'orca-agent-packs',
      path: '/Users/studio-01/Documents/projects/orca-agent-packs',
      host: 'Studio-01',
      hostId: 'local',
      kind: 'git' as const
    }
  ],
  pendingCaptain: null,
  workspaceRecords: [],
  syncing: false,
  selectedAgentSlug: 'cody',
  activeWorkspace: null
}

const LOADED_FLEET = {
  updatedAt: 1795930200000,
  counts: { running: 2, needsYou: 1, waiting: 0, failed: 0, doneToday: 3 },
  bots: [
    {
      botId: 'bot-1',
      botName: 'Orca',
      projectName: 'orca-agent-packs',
      host: 'Studio-01',
      environment: 'local',
      activeWorkers: 2,
      maxParallelWorkers: 15,
      items: [
        {
          uid: 'item-2',
          number: 2,
          title: 'Fleet view proof & gate',
          status: 'needs_you' as const,
          environment: 'local',
          botName: 'Orca',
          gate: {
            source: 'bot-item' as const,
            itemNumber: 2,
            botName: 'Orca',
            environment: 'local',
            prompt: 'Keep all 6 worker threads open after verification?',
            options: [
              { label: 'Keep open', recommended: true },
              { label: 'Clean up now' }
            ]
          },
          workers: [
            {
              id: 'ctx_1',
              dispatchId: 'ctx_1',
              agentSlug: 'cody',
              agentName: 'Cody',
              harness: 'antigravity',
              worktreeName: 'cody-fleet-1',
              workspaceId: 'repo::/ws/cody-fleet-1',
              host: 'Studio-01',
              environment: 'local',
              state: 'running' as const,
              startedAt: 1795930100000,
              model: 'gemini-4-neon',
              effort: 'high'
            },
            {
              id: 'ctx_2',
              dispatchId: 'ctx_2',
              agentSlug: 'doug',
              agentName: 'Doug',
              harness: 'claude',
              worktreeName: 'doug-fleet-pc',
              workspaceId: 'repo::C:/ws/doug-fleet-pc',
              host: 'desktop-pc',
              environment: 'desktop-pc',
              state: 'running' as const,
              startedAt: 1795930110000,
              model: 'claude-opus-5-5',
              effort: 'medium'
            }
          ],
          updatedAt: 1795930190000
        }
      ]
    }
  ],
  hosts: [
    {
      id: 'local',
      name: 'Studio-01',
      isLocal: true,
      reachable: true,
      orcaWindowOpen: true,
      runningWorkers: 1,
      maxSlots: 15,
      localhostOnlyWarning: false,
      listenSummary: '*:6768 (LAN)',
      packCommitSha: '8e35e9e'
    },
    {
      id: 'desktop-pc',
      name: 'desktop-pc',
      isLocal: false,
      reachable: true,
      orcaWindowOpen: true,
      runningWorkers: 1,
      maxSlots: 15,
      packCommitSha: '8e35e9e'
    }
  ],
  quotaWarnings: [],
  packDrifts: [
    {
      packSlug: 'jayleaton-agent-pack',
      localSha: '8e35e9e',
      remoteSha: '8e35e9e',
      remoteHost: 'desktop-pc',
      drifted: false
    }
  ],
  summaryPopoverOpen: true
}

export default defineCheck({
  empty: {
    requests: {
      'packs.state': EMPTY_STATE,
      'packs.panelOpened': EMPTY_STATE,
      'fleet.state': EMPTY_FLEET
    }
  },
  loaded: {
    requests: {
      'packs.state': LOADED_STATE,
      'packs.panelOpened': LOADED_STATE,
      'fleet.state': LOADED_FLEET
    }
  }
})
