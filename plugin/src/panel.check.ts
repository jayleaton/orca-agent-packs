import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: {
    requests: {
      'packs.state': {
        packUrlsText: '',
        packs: [],
        agents: [],
        bots: [],
        installedBots: [],
        syncing: false,
        selectedAgentSlug: null,
        activeWorkspace: null
      }
    }
  },
  loaded: {
    requests: {
      'packs.state': {
        packUrlsText: 'https://github.com/jayleaton/agent-pack.git',
        packs: [
          {
            slug: 'jayleaton-agent-pack',
            url: 'https://github.com/jayleaton/agent-pack.git',
            status: 'ready',
            agentCount: 2,
            botCount: 1,
            skillCount: 3,
            skills: ['diagnose', 'github-git', 'principle-prove-it-works'],
            hasLocalChanges: true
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
            hasLocalChanges: false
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
            hasLocalChanges: true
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
            hasLocalChanges: false
          }
        ],
        installedBots: [
          {
            id: 'bot-1',
            name: 'Captain (orca-agent-packs)',
            folder: 'captain-orca-agent-packs',
            folderPath: '/Users/me/.orca/bots/captain-orca-agent-packs',
            agent: 'claude',
            soulPreview: 'You are Captain for orca-agent-packs.'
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
    }
  }
})
