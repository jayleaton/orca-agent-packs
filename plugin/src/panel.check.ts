import { defineCheck } from 'orca/testing'

const ONBOARDING_STATE = {
  packUrlsText: '',
  usingStarterFallback: true,
  agentCollisions: [],
  packs: [
    {
      slug: 'starter-pack',
      url: 'builtin:starter-pack',
      sourceKind: 'starter' as const,
      isPrimary: true,
      priority: 0,
      localPath: '/plugins/agent-packs/starter-pack',
      role: 'upstream' as const,
      canPush: false,
      status: 'ready' as const,
      lastSyncedAt: 1795929139828,
      agentCount: 3,
      botCount: 2,
      skillCount: 3,
      skills: ['github-git', 'orca-agents', 'principle-prove-it-works'],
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
      slug: 'doug',
      name: 'Doug',
      description: 'General coding agent.',
      harness: 'claude',
      fallbacks: [],
      skills: ['principle-prove-it-works', 'github-git'],
      mcp: {},
      mcpServers: [],
      packSlug: 'starter-pack',
      packUrl: 'builtin:starter-pack',
      instructions: 'Follow repository conventions and verify changes directly.',
      instructionsPreview: 'Follow repository conventions and verify changes directly.',
      hasLocalChanges: false,
      pinned: false
    },
    {
      slug: 'danny',
      name: 'Danny',
      description: 'Rapid code iteration.',
      harness: 'claude',
      fallbacks: [{ harness: 'codex' }],
      skills: ['principle-prove-it-works', 'orca-agents'],
      mcp: {},
      mcpServers: [],
      packSlug: 'starter-pack',
      packUrl: 'builtin:starter-pack',
      instructions: 'Ship small, verified increments fast.',
      instructionsPreview: 'Ship small, verified increments fast.',
      hasLocalChanges: false,
      pinned: false
    }
  ],
  bots: [
    {
      slug: 'pack-bot',
      name: 'Pack Bot',
      description: 'Sets up and verifies per-project Captain bots.',
      harness: 'claude',
      skills: ['principle-prove-it-works'],
      automations: [],
      packSlug: 'starter-pack',
      packUrl: 'builtin:starter-pack',
      soul: 'You are Pack Bot.',
      soulPreview: 'You are Pack Bot.',
      hasLocalChanges: false,
      pinned: false
    },
    {
      slug: 'captain',
      name: 'Captain',
      description: 'Per-project Orca coordinator.',
      harness: 'claude',
      maxParallelWorkers: 10,
      skills: ['principle-prove-it-works', 'github-git'],
      automations: [],
      packSlug: 'starter-pack',
      packUrl: 'builtin:starter-pack',
      soul: 'Project Captain for {{project}}.',
      soulPreview: 'Project Captain for {{project}}.',
      hasLocalChanges: false,
      pinned: false
    }
  ],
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
    hostName: 'Studio-01',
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
  packUrlsText: '/Users/dev/agent-packs/my-team-pack\nbuiltin:starter-pack',
  usingStarterFallback: false,
  agentCollisions: [
    {
      slug: 'doug',
      winnerPack: 'my-team-pack',
      shadowedPacks: ['starter-pack']
    }
  ],
  packs: [
    {
      slug: 'my-team-pack',
      url: '/Users/dev/agent-packs/my-team-pack',
      sourceKind: 'local' as const,
      isPrimary: true,
      priority: 0,
      localPath: '/Users/dev/agent-packs/my-team-pack',
      role: 'mine' as const,
      canPush: true,
      status: 'ready' as const,
      commitSha: 'a1b2c3d',
      commitSubject: 'Customize doug agent',
      lastSyncedAt: 1795929139828,
      agentCount: 2,
      botCount: 2,
      skillCount: 3,
      skills: ['github-git', 'orca-agents', 'principle-prove-it-works'],
      hasLocalChanges: false,
      pendingSyncCount: 0,
      updatePolicy: 'notify' as const,
      pinnedAgents: [],
      pinnedBots: [],
      upstreamUpdates: []
    },
    {
      slug: 'starter-pack',
      url: 'builtin:starter-pack',
      sourceKind: 'starter' as const,
      isPrimary: false,
      priority: 1,
      localPath: '/plugins/agent-packs/starter-pack',
      role: 'upstream' as const,
      canPush: false,
      status: 'ready' as const,
      lastSyncedAt: 1795929139828,
      agentCount: 3,
      botCount: 2,
      skillCount: 3,
      skills: ['github-git', 'orca-agents', 'principle-prove-it-works'],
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
      slug: 'doug',
      name: 'Doug',
      description: 'Team implementation agent',
      harness: 'claude',
      fallbacks: [],
      skills: ['principle-prove-it-works', 'github-git'],
      mcp: {},
      mcpServers: [],
      packSlug: 'my-team-pack',
      packUrl: '/Users/dev/agent-packs/my-team-pack',
      overriddenPacks: ['starter-pack'],
      instructions: 'Focused software engineer.',
      instructionsPreview: 'Focused software engineer.',
      hasLocalChanges: false,
      pinned: false
    },
    {
      slug: 'danny',
      name: 'Danny',
      description: 'Rapid code iteration',
      harness: 'claude',
      fallbacks: [{ harness: 'codex' }],
      skills: ['principle-prove-it-works', 'orca-agents'],
      mcp: {},
      mcpServers: [],
      packSlug: 'my-team-pack',
      packUrl: '/Users/dev/agent-packs/my-team-pack',
      instructions: 'Focus on correctness and edge cases.',
      instructionsPreview: 'Focus on correctness and edge cases.',
      hasLocalChanges: false,
      pinned: false
    }
  ],
  bots: [
    {
      slug: 'pack-bot',
      name: 'Pack Bot',
      description: 'Sets up and verifies per-project Captain bots.',
      harness: 'claude',
      skills: ['principle-prove-it-works'],
      automations: [],
      packSlug: 'my-team-pack',
      packUrl: '/Users/dev/agent-packs/my-team-pack',
      soul: 'You are Pack Bot.',
      soulPreview: 'You are Pack Bot.',
      hasLocalChanges: false,
      pinned: false
    },
    {
      slug: 'captain',
      name: 'Captain',
      description: 'Per-project Orca coordinator.',
      harness: 'claude',
      maxParallelWorkers: 10,
      skills: ['principle-prove-it-works', 'github-git'],
      automations: [],
      packSlug: 'my-team-pack',
      packUrl: '/Users/dev/agent-packs/my-team-pack',
      soul: 'Project Captain for {{project}}.',
      soulPreview: 'Project Captain for {{project}}.',
      hasLocalChanges: false,
      pinned: false
    }
  ],
  installedBots: [
    {
      id: 'bot-pack',
      name: 'Pack Bot',
      folder: 'pack-bot',
      folderPath: '/Users/dev/.orca/bots/pack-bot',
      agent: 'claude',
      soulPreview: 'You are Pack Bot.',
      syncedBotSlug: 'pack-bot',
      syncedPackSlug: 'my-team-pack'
    },
    {
      id: 'bot-1',
      name: 'Captain (demo-app)',
      folder: 'captain-demo-app',
      folderPath: '/Users/dev/.orca/bots/captain-demo-app',
      agent: 'claude',
      soulPreview: 'Project Captain for demo-app.',
      syncedBotSlug: 'captain',
      syncedProject: 'demo-app',
      linkedProject: 'demo-app',
      linkedHost: 'workstation'
    }
  ],
  packBotOnboarding: {
    installed: true,
    installedBot: {
      id: 'bot-pack',
      name: 'Pack Bot',
      folder: 'pack-bot',
      folderPath: '/Users/dev/.orca/bots/pack-bot',
      agent: 'claude',
      soulPreview: 'You are Pack Bot.',
      syncedBotSlug: 'pack-bot',
      syncedPackSlug: 'my-team-pack'
    },
    dismissed: false,
    pending: false,
    templateAvailable: true,
    hasOtherBots: true
  },
  projects: [
    {
      id: 'proj-1',
      name: 'demo-app',
      path: '/Users/dev/projects/demo-app',
      host: 'workstation',
      hostId: 'local',
      kind: 'git' as const
    }
  ],
  pendingCaptain: null,
  backups: {
    enabled: true,
    hostName: 'Studio-01',
    peers: [
      { name: 'dev-box', status: 'ok' as const, backups: 2, checkedAt: 1795929139828 },
      { name: 'desktop-pc', status: 'needs-update' as const, detail: 'Update Agent Packs on this machine to enable bot backups.', backups: 0, checkedAt: 1795929139828 }
    ],
    entries: [
      {
        botKey: '3fd28804-282c-4a18-97ce-db5376f2d4e3',
        botName: 'Captain (lockpick)',
        agent: 'claude',
        templateSlug: 'captain',
        project: 'lockpick',
        ownerName: 'Studio-01',
        ownerIsHere: true,
        epoch: 1,
        role: 'primary' as const,
        localBotName: 'Captain (lockpick)',
        takenAt: 1795929139828,
        openItems: 2,
        takeoverTargets: [{ machine: 'dev-box', here: false }]
      },
      {
        botKey: '9c1e2a77-0000-4000-8000-000000000001',
        botName: 'Captain (wealth)',
        agent: 'claude',
        templateSlug: 'captain',
        project: 'wealth',
        ownerName: 'dev-box',
        ownerIsHere: false,
        epoch: 2,
        role: 'standby' as const,
        takenAt: 1795929139828,
        openItems: 0,
        takeoverTargets: [{ machine: 'Studio-01', here: true }]
      }
    ],
    lastCycleAt: 1795929139828,
    running: false,
    pendingTakeover: null
  },
  workspaceRecords: [],
  syncing: false,
  selectedAgentSlug: 'doug',
  activeWorkspace: null
}

const LOADED_FLEET = {
  updatedAt: 1795930200000,
  counts: { running: 2, needsYou: 1, waiting: 0, failed: 0, doneToday: 4 },
  bots: [
    {
      botId: 'bot-1',
      botName: 'Captain (demo-app)',
      projectName: 'demo-app',
      host: 'workstation',
      environment: 'local',
      activeWorkers: 2,
      maxParallelWorkers: 10,
      counts: { running: 2, waiting: 0, needsYou: 1, failed: 0 },
      items: [
        {
          uid: 'item-2',
          number: 2,
          title: 'Add authentication tests',
          status: 'needs_you' as const,
          environment: 'local',
          botName: 'Captain (demo-app)',
          gate: {
            source: 'bot-item' as const,
            itemNumber: 2,
            botName: 'Captain (demo-app)',
            environment: 'local',
            prompt: 'Merge PR #12 once CI passes?',
            options: [
              { label: 'Merge now', recommended: true },
              { label: 'Wait for review' }
            ]
          },
          workers: [
            {
              id: 'ctx_1',
              dispatchId: 'ctx_1',
              agentSlug: 'doug',
              agentName: 'Doug',
              harness: 'claude',
              worktreeName: 'doug-auth-tests',
              workspaceId: 'repo::/ws/doug-auth-tests',
              host: 'workstation',
              environment: 'local',
              state: 'running' as const,
              startedAt: 1795930100000
            },
            {
              id: 'ctx_2',
              dispatchId: 'ctx_2',
              agentSlug: 'danny',
              agentName: 'Danny',
              harness: 'codex',
              worktreeName: 'danny-auth-pr',
              workspaceId: 'repo::/ws/danny-auth-pr',
              host: 'build-box',
              environment: 'build-box',
              state: 'running' as const,
              startedAt: 1795930110000
            }
          ],
          updatedAt: 1795930190000
        },
        {
          uid: 'item-1',
          number: 1,
          title: 'Initial CI setup',
          status: 'done' as const,
          environment: 'local',
          botName: 'Captain (demo-app)',
          workers: [
            {
              id: 'ctx_0',
              dispatchId: 'ctx_0',
              agentSlug: 'doug',
              agentName: 'Doug',
              harness: 'claude',
              worktreeName: 'doug-ci',
              host: 'workstation',
              environment: 'local',
              state: 'done' as const,
              startedAt: 1795920000000,
              settledAt: 1795920180000
            }
          ],
          updatedAt: 1795920180000,
          closedAt: 1795920180000
        },
        {
          uid: 'item-0',
          number: 0,
          title: 'Scaffold API routes',
          status: 'done' as const,
          environment: 'local',
          botName: 'Captain (demo-app)',
          workers: [],
          updatedAt: 1795918000000,
          closedAt: 1795918000000
        }
      ]
    },
    {
      botId: 'bot-2',
      botName: 'Captain (web-app)',
      projectName: 'web-app',
      host: 'workstation',
      environment: 'local',
      activeWorkers: 0,
      maxParallelWorkers: 10,
      counts: { running: 0, waiting: 0, needsYou: 0, failed: 0 },
      items: [
        {
          uid: 'item-web-1',
          number: 4,
          title: 'Landing page polish',
          status: 'done' as const,
          environment: 'local',
          botName: 'Captain (web-app)',
          workers: [],
          updatedAt: 1795925000000,
          closedAt: 1795925000000
        }
      ]
    },
    {
      botId: 'bot-pack',
      botName: 'Pack Bot',
      host: 'workstation',
      environment: 'local',
      activeWorkers: 0,
      maxParallelWorkers: 10,
      counts: { running: 0, waiting: 0, needsYou: 0, failed: 0 },
      items: []
    }
  ],
  hosts: [
    {
      id: 'local',
      name: 'workstation',
      isLocal: true,
      reachable: true,
      orcaWindowOpen: true,
      runningWorkers: 1,
      maxSlots: 10,
      localhostOnlyWarning: false,
      listenSummary: '*:6768 (LAN)',
      packCommitSha: 'a1b2c3d'
    },
    {
      id: 'build-box',
      name: 'build-box',
      isLocal: false,
      reachable: true,
      orcaWindowOpen: true,
      runningWorkers: 1,
      maxSlots: 10,
      packCommitSha: 'a1b2c3d'
    }
  ],
  quotaWarnings: [],
  packDrifts: [
    {
      packSlug: 'my-team-pack',
      localSha: 'a1b2c3d',
      remoteSha: 'a1b2c3d',
      remoteHost: 'build-box',
      drifted: false
    }
  ],
  summaryPopoverOpen: false
}

export default defineCheck({
  empty: {
    requests: {
      'packs.state': ONBOARDING_STATE,
      'packs.panelOpened': ONBOARDING_STATE,
      'fleet.state': EMPTY_FLEET
    }
  },
  loaded: {
    requests: {
      'packs.state': LOADED_STATE,
      'packs.panelOpened': LOADED_STATE,
      'fleet.state': LOADED_FLEET
    }
  },
  fleetExpanded: {
    requests: {
      'packs.state': LOADED_STATE,
      'packs.panelOpened': LOADED_STATE,
      'fleet.state': { ...LOADED_FLEET, defaultExpandedBotIds: ['bot-1'] }
    }
  },
  botBackups: {
    requests: {
      'packs.state': { ...LOADED_STATE, defaultTab: 'bots' as const },
      'packs.panelOpened': { ...LOADED_STATE, defaultTab: 'bots' as const },
      'fleet.state': LOADED_FLEET
    }
  },
  twoPacks: {
    requests: {
      'packs.state': { ...LOADED_STATE, defaultTab: 'packs' as const },
      'packs.panelOpened': { ...LOADED_STATE, defaultTab: 'packs' as const },
      'fleet.state': { ...LOADED_FLEET, summaryPopoverOpen: false }
    }
  }
})
