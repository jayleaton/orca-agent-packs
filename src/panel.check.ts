import { defineCheck } from 'orca/testing'

const EMPTY_STATE = {
  packUrlsText: '',
  packs: [],
  agents: [],
  bots: [],
  installedBots: [],
  workspaceRecords: [],
  syncing: false,
  selectedAgentSlug: null,
  activeWorkspace: null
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
      hasLocalChanges: true,
      pendingSyncCount: 1,
      pendingSyncItems: ['agent:doug'],
      upstreamUrl: 'https://github.com/acme/starter-pack.git',
      updatePolicy: 'notify' as const,
      pinnedAgents: ['cody'],
      pinnedBots: [],
      upstreamHeadSha: 'f9e8d7c',
      upstreamUpdates: [
        {
          path: 'agents/doug/agent.md',
          status: 'M' as const,
          itemKind: 'agent' as const,
          itemSlug: 'doug',
          pinned: false,
          hasConflict: false,
          diff: '@@ -1,3 +1,3 @@\n-effort: medium\n+effort: high'
        }
      ]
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
      instructions: 'Senior software architect & engineer. Work with full autonomy.',
      instructionsPreview: 'Senior software architect & engineer. Work with full autonomy.',
      hasLocalChanges: false,
      pinned: true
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
      mcp: { docs: { command: 'npx', args: ['-y', '@example/docs-mcp'] } },
      mcpServers: ['docs'],
      packSlug: 'jayleaton-agent-pack',
      packUrl: 'https://github.com/jayleaton/agent-pack.git',
      instructions: 'Senior software architect & engineer.',
      instructionsPreview: 'Senior software architect & engineer.',
      hasLocalChanges: true,
      pinned: false
    }
  ],
  bots: [
    {
      slug: 'captain',
      name: 'Captain',
      description: 'Per-project Orca orchestrator keeping workers running 24/7.',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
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
      soulPreview: 'You are Captain for orca-agent-packs.'
    }
  ],
  workspaceRecords: [
    {
      workspaceName: 'cody-demo',
      workspacePath: '/Users/me/orca/workspaces/orca-agent-packs/cody-demo',
      host: 'studio-01',
      mode: 'chat-provision' as const,
      agentSlug: 'cody',
      agentName: 'Cody',
      packSlug: 'jayleaton-agent-pack',
      harness: 'antigravity',
      requestedModel: 'gemini-4-neon',
      requestedEffort: 'high',
      skillsDir: '.agents/skills',
      skills: ['diagnose', 'github-git', 'principle-prove-it-works'],
      instructionsFile: '.agents/rules/agent-pack.md',
      envVarsConfigured: [],
      envNote: 'antigravity does not read arbitrary shell env vars from workspace config in Chat UI mode; see .orca-pack-record.json',
      recordedAt: '2026-11-29T12:00:00.000Z',
      updatedAt: '2026-11-29T12:00:00.000Z'
    }
  ],
  syncing: false,
  selectedAgentSlug: 'cody',
  activeWorkspace: {
    id: 'wt-1',
    name: 'cody-demo',
    branch: 'cody-demo',
    projectName: 'orca-agent-packs',
    matchedAgentSlug: 'cody'
  }
}

export default defineCheck({
  empty: {
    requests: {
      'packs.state': EMPTY_STATE,
      'packs.panelOpened': EMPTY_STATE
    }
  },
  loaded: {
    requests: {
      'packs.state': LOADED_STATE,
      'packs.panelOpened': LOADED_STATE
    }
  }
})
