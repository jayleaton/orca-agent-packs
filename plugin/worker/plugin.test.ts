import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './main'
import { extractWorkspacePathFromId, matchAgentByLabel } from './main'
import { loadPackFromDir, parseAgentMarkdown } from './pack-parser'
import { packSlugFromUrl, parsePackUrls } from './pack-sync'
import { buildPackLaunchCommand } from './shell-builder'
import { provisionWorkspaceForAgent } from './workspace-provisioner'

function posixScript(command: string): string {
  const b64 = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(command)?.[1]
  return b64 ? Buffer.from(b64, 'base64').toString('utf8') : command
}

test('parses agent.md YAML frontmatter including skills, fallbacks, and mcp', () => {
  const md = `---
name: "Cody"
description: "Code, research and computer use"
harness: antigravity
model: "gemini-4-neon"
effort: high
fallbacks:
  - harness: claude
    model: claude-opus-5-5
    effort: medium
skills:
  - principle-prove-it-works
  - diagnose
mcp:
  docs:
    command: npx
    args: ["-y", "@example/docs-mcp"]
    env:
      DOCS_MODE: local
  remote:
    url: https://mcp.example.com/mcp
---

You are Cody. Work autonomously.
`
  const agent = parseAgentMarkdown(md, 'cody', 'jayleaton-agent-pack', 'https://github.com/jayleaton/agent-pack.git')
  assert.ok(agent)
  assert.equal(agent.slug, 'cody')
  assert.equal(agent.name, 'Cody')
  assert.equal(agent.harness, 'antigravity')
  assert.equal(agent.model, 'gemini-4-neon')
  assert.equal(agent.effort, 'high')
  assert.deepEqual(agent.skills, ['principle-prove-it-works', 'diagnose'])
  assert.deepEqual(agent.fallbacks, [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'medium' }])
  assert.deepEqual(agent.mcp.docs, {
    command: 'npx',
    args: ['-y', '@example/docs-mcp'],
    env: { DOCS_MODE: 'local' }
  })
  assert.deepEqual(agent.mcp.remote, { url: 'https://mcp.example.com/mcp' })
  assert.equal(agent.instructions, 'You are Cody. Work autonomously.')
})

test('parses pack URLs and generates deterministic slugs', () => {
  const urls = parsePackUrls('# comment\nhttps://github.com/jayleaton/agent-pack.git\ngit@github.com:acme/team-pack.git\n')
  assert.deepEqual(urls, [
    'https://github.com/jayleaton/agent-pack.git',
    'git@github.com:acme/team-pack.git'
  ])
  assert.equal(packSlugFromUrl(urls[0]), 'jayleaton-agent-pack')
  assert.equal(packSlugFromUrl(urls[1]), 'acme-team-pack')
})

test('builds POSIX launch commands for antigravity, claude, codex, and opencode', () => {
  const baseAgent = {
    slug: 'cody',
    name: 'Cody',
    description: '',
    harness: 'antigravity',
    model: 'gemini-4-neon',
    effort: 'high',
    fallbacks: [],
    skills: ['principle-prove-it-works', 'diagnose'],
    mcp: {},
    args: [],
    instructions: 'Be thorough.',
    packSlug: 'jayleaton-agent-pack',
    packUrl: 'https://github.com/jayleaton/agent-pack.git'
  }

  const agyCmd = buildPackLaunchCommand({
    agent: baseAgent,
    launchedHarness: 'antigravity',
    originalCommand: 'agy --dangerously-skip-permissions --model old-model --effort low'
  })
  assert.ok(agyCmd.includes('"$HOME/.orca-packs/jayleaton-agent-pack"'))
  assert.ok(agyCmd.includes(`rm -rf '.agents/skills'`))
  assert.ok(agyCmd.includes(`cp -R "$_op_dir/skills/"'principle-prove-it-works' '.agents/skills/principle-prove-it-works'`))
  assert.ok(!agyCmd.includes('old-model'))
  assert.ok(agyCmd.includes(`exec 'agy' '--dangerously-skip-permissions' '--model' 'gemini-4-neon' '--effort' 'high'`))

  const claudeCmd = buildPackLaunchCommand({
    agent: {
      ...baseAgent,
      slug: 'doug',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
      mcp: { docs: { command: 'npx', args: ['-y', '@example/mcp'] } }
    },
    launchedHarness: 'claude',
    originalCommand: 'claude --dangerously-skip-permissions'
  })
  assert.ok(claudeCmd.includes(`'.claude/skills/principle-prove-it-works'`))
  assert.ok(claudeCmd.includes('.orca-pack-mcp.json'))
  assert.ok(claudeCmd.includes(`'--model' 'claude-opus-5-5' '--effort' 'medium' '--mcp-config' '.orca-pack-mcp.json'`))

  const ocCmd = buildPackLaunchCommand({
    agent: {
      ...baseAgent,
      slug: 'danny',
      harness: 'opencode',
      model: 'opencode-go/glm-5.3',
      effort: 'high'
    },
    launchedHarness: 'opencode',
    originalCommand: 'opencode --auto'
  })
  assert.ok(ocCmd.includes(`'.opencode/skills/principle-prove-it-works'`))
  assert.ok(ocCmd.includes('.orca-pack-opencode.json'))
  assert.ok(ocCmd.includes('OPENCODE_CONFIG="$PWD/.orca-pack-opencode.json" exec \'opencode\' \'--auto\''))
  const winCmd = buildPackLaunchCommand({
    agent: baseAgent,
    launchedHarness: 'antigravity',
    originalCommand: 'agy --dangerously-skip-permissions',
    windowsPowerShell: true
  })
  assert.ok(winCmd.includes(`C:\\Program Files\\Git\\bin\\sh.exe`))
  assert.ok(!winCmd.includes('"'))
  assert.ok(!winCmd.includes('& ('))
  const script = posixScript(winCmd)
  assert.ok(script.startsWith('rm -f "$0" 2>/dev/null; '))
  assert.ok(script.includes(`exec 'agy' '--dangerously-skip-permissions' '--model' 'gemini-4-neon'`))
})

test('matches longest agent slug prefix and checks harness compatibility', () => {
  const agents = [
    parseAgentMarkdown('---\nharness: opencode\n---\n', 'spark', 'p', 'u')!,
    parseAgentMarkdown('---\nharness: opencode\n---\n', 'spark-local', 'p', 'u')!,
    parseAgentMarkdown('---\nharness: antigravity\n---\n', 'cody', 'p', 'u')!
  ]
  assert.equal(matchAgentByLabel('spark-local-bench', agents, 'opencode')?.slug, 'spark-local')
  assert.equal(matchAgentByLabel('feat/cody-auth', agents, 'antigravity')?.slug, 'cody')
  assert.equal(matchAgentByLabel('cody-auth', agents, 'claude'), null)
  assert.equal(
    extractWorkspacePathFromId('repo-1::/Users/me/orca/workspaces/proj/cody-e2e'),
    '/Users/me/orca/workspaces/proj/cody-e2e'
  )
  assert.equal(extractWorkspacePathFromId('plain-id'), null)
})

test('worker hooks rewrite command on workspace prefix match and prepend instructions only on first prompt', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-agent-packs-test-'))
  const prevEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  try {
    const packUrl = 'https://example.invalid/demo/pack.git'
    const packSlug = packSlugFromUrl(packUrl)
    const packDir = join(tmpHome, '.orca-packs', packSlug)
    mkdirSync(join(packDir, 'agents', 'cody'), { recursive: true })
    mkdirSync(join(packDir, 'skills', 'diagnose'), { recursive: true })
    writeFileSync(join(packDir, 'skills', 'diagnose', 'SKILL.md'), '---\nname: diagnose\n---\nDiagnose bugs.\n')
    writeFileSync(
      join(packDir, 'agents', 'cody', 'agent.md'),
      `---\nname: Cody\nharness: antigravity\nmodel: gemini-4-neon\neffort: high\nskills:\n  - diagnose\n---\n\nAlways verify against real artifacts.\n`
    )
    const loaded = loadPackFromDir(packDir, packSlug, packUrl)
    assert.equal(loaded.agents.length, 1)

    const host = mockHost({
      settings: { packUrls: packUrl },
      results: { 'workspace.list': { workspaces: [], truncated: false } }
    })
    const worker = await mountWorker(main, { host })

    await worker.hooks.fire('workspace.create.before', {
      kind: 'worktree',
      projectId: 'proj-1',
      name: 'cody-verify',
      branch: 'cody-verify'
    })
    await worker.hooks.fire('workspace.create.after', {
      workspaceId: 'wt-cody-1',
      kind: 'worktree',
      path: '/repo/.worktrees/cody-verify',
      branch: 'cody-verify'
    })

    const launchRes = await worker.hooks.fire('agent.launch.before', {
      agent: 'antigravity',
      workspaceId: 'wt-cody-1',
      workspaceKind: 'worktree',
      terminalId: 'term-1',
      command: 'agy --dangerously-skip-permissions',
      env: {}
    })
    assert.equal(launchRes.kind, 'continue')
    assert.ok(posixScript(launchRes.event.command).includes(`'--model' 'gemini-4-neon' '--effort' 'high'`))
    assert.equal(launchRes.event.env.AGENT_PACK_AGENT, 'cody')

    const firstPrompt = await worker.hooks.fire('agent.prompt.before', {
      agent: 'antigravity',
      terminalId: 'term-1',
      prompt: 'Fix the flaky test.',
      inputKind: 'orchestration'
    })
    assert.equal(firstPrompt.kind, 'continue')
    assert.ok(firstPrompt.event.prompt.startsWith('<agent-instructions agent="Cody">'))
    assert.ok(firstPrompt.event.prompt.includes('Always verify against real artifacts.'))
    assert.ok(firstPrompt.event.prompt.endsWith('Fix the flaky test.'))

    const secondPrompt = await worker.hooks.fire('agent.prompt.before', {
      agent: 'antigravity',
      terminalId: 'term-1',
      prompt: 'Now open a PR.',
      inputKind: 'orchestration'
    })
    assert.equal(secondPrompt.kind, 'continue')
    assert.equal(secondPrompt.event.prompt, 'Now open a PR.')

    // Also matches brand-new worktree IDs synchronously via "<repoId>::<path>" without prior create hooks.
    const idLaunchRes = await worker.hooks.fire('agent.launch.before', {
      agent: 'antigravity',
      workspaceId: 'repo-1::/Users/me/orca/workspaces/proj/cody-fresh',
      workspaceKind: 'worktree',
      terminalId: 'term-2',
      command: 'agy --dangerously-skip-permissions',
      env: {}
    })
    assert.equal(idLaunchRes.kind, 'continue')
    assert.equal(idLaunchRes.event.env.AGENT_PACK_AGENT, 'cody')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('provisions harness-native workspace files for Chat UI mode and keeps git status clean', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-provision-'))
  try {
    const packDir = join(root, 'pack')
    const wsDir = join(root, 'repo')
    mkdirSync(join(packDir, 'skills', 'diagnose'), { recursive: true })
    mkdirSync(join(packDir, 'skills', 'github-git'), { recursive: true })
    writeFileSync(join(packDir, 'skills', 'diagnose', 'SKILL.md'), '---\nname: diagnose\n---\n')
    writeFileSync(join(packDir, 'skills', 'github-git', 'SKILL.md'), '---\nname: github-git\n---\n')
    mkdirSync(wsDir, { recursive: true })
    execFileSync('git', ['init', '-q', wsDir])

    const cody = parseAgentMarkdown(
      `---\nname: Cody\nharness: antigravity\nmodel: gemini-4-neon\neffort: high\nskills:\n  - diagnose\nmcp:\n  docs:\n    url: https://mcp.example.com/mcp\n---\n\nAlways verify against real artifacts.\n`,
      'cody',
      'demo-pack',
      'https://example.invalid/demo/pack.git'
    )!
    const codyRes = provisionWorkspaceForAgent({ workspacePath: wsDir, packDir, agent: cody })
    assert.equal(codyRes.applied, true)
    assert.ok(existsSync(join(wsDir, '.agents', 'skills', 'diagnose', 'SKILL.md')))
    assert.ok(!existsSync(join(wsDir, '.agents', 'skills', 'github-git')))
    const agyRule = readFileSync(join(wsDir, '.agents', 'rules', 'agent-pack.md'), 'utf8')
    assert.ok(agyRule.includes('trigger: always_on'))
    assert.ok(agyRule.includes('<agent-instructions agent="Cody">'))
    assert.ok(existsSync(join(wsDir, '.agents', 'plugins', 'orca-pack', 'mcp_config.json')))
    assert.equal(execFileSync('git', ['-C', wsDir, 'status', '--short'], { encoding: 'utf8' }).trim(), '')

    const doug = parseAgentMarkdown(
      `---\nname: Doug\nharness: claude\nmodel: claude-opus-5-5\neffort: medium\nskills:\n  - github-git\n---\n\nShip clean PRs.\n`,
      'doug',
      'demo-pack',
      'https://example.invalid/demo/pack.git'
    )!
    const dougRes = provisionWorkspaceForAgent({ workspacePath: wsDir, packDir, agent: doug })
    assert.equal(dougRes.applied, true)
    assert.ok(!existsSync(join(wsDir, '.agents', 'rules', 'agent-pack.md')))
    assert.ok(existsSync(join(wsDir, '.claude', 'skills', 'github-git', 'SKILL.md')))
    assert.ok(!existsSync(join(wsDir, '.agents', 'skills', 'diagnose')))
    assert.ok(readFileSync(join(wsDir, 'CLAUDE.local.md'), 'utf8').includes('<agent-instructions agent="Doug">'))
    const claudeSettings = JSON.parse(readFileSync(join(wsDir, '.claude', 'settings.local.json'), 'utf8'))
    assert.equal(claudeSettings.model, 'claude-opus-5-5')
    assert.equal(claudeSettings.effortLevel, 'medium')
    assert.equal(execFileSync('git', ['-C', wsDir, 'status', '--short'], { encoding: 'utf8' }).trim(), '')

    const danny = parseAgentMarkdown(
      `---\nname: Danny\nharness: opencode\nmodel: opencode-go/glm-5.3\nskills:\n  - diagnose\n---\n\nIterate quickly.\n`,
      'danny',
      'demo-pack',
      'https://example.invalid/demo/pack.git'
    )!
    provisionWorkspaceForAgent({ workspacePath: wsDir, packDir, agent: danny })
    const ocCfg = JSON.parse(readFileSync(join(wsDir, '.opencode', 'opencode.json'), 'utf8'))
    assert.equal(ocCfg.model, 'opencode-go/glm-5.3')
    assert.deepEqual(ocCfg.instructions, ['.opencode/agent-pack-instructions.md'])
    assert.equal(execFileSync('git', ['-C', wsDir, 'status', '--short'], { encoding: 'utf8' }).trim(), '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
