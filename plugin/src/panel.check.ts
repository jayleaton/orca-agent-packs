import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: {
    requests: {
      'packs.state': {
        packUrlsText: '',
        packs: [],
        agents: [],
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
            skillCount: 11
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
            mcpServers: [],
            packSlug: 'jayleaton-agent-pack',
            packUrl: 'https://github.com/jayleaton/agent-pack.git',
            instructionsPreview: 'Senior software architect & engineer. Work with full autonomy.'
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
            mcpServers: ['docs'],
            packSlug: 'jayleaton-agent-pack',
            packUrl: 'https://github.com/jayleaton/agent-pack.git',
            instructionsPreview: 'Senior software architect & engineer.'
          }
        ],
        syncing: false,
        selectedAgentSlug: 'cody',
        activeWorkspace: {
          id: 'wt-1',
          name: 'cody-demo',
          branch: 'cody-demo',
          matchedAgentSlug: 'cody'
        }
      }
    }
  }
})
