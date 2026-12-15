import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './main'
import { extractWorkspacePathFromId, matchAgentByLabel } from './main'
import { harnessesCompatible, loadPackFromDir, parseAgentMarkdown, parseBotMarkdown, validatePackDir } from './pack-parser'
import { packSlugFromUrl, parsePackUrls, syncPackGitRepo } from './pack-sync'
import { resolveStarterPackDir, scaffoldNewPack, STARTER_PACK_SLUG } from './starter-pack'
import { buildPackLaunchCommand } from './shell-builder'
import {
  listPendingOverrides,
  loadPackWithOverrides,
  removeLocalAgentOverride,
  retryPendingOverrides,
  saveAgentToPack,
  saveBotToPack,
  saveSkillToPack,
  serializeAgentMarkdown,
  serializeBotMarkdown
} from './pack-writer'
import {
  applyUpstreamUpdates,
  checkUpstreamUpdates,
  makePackMine,
  queuePendingBotProjectLink,
  readPackMeta,
  readPendingBotProjectLinks,
  retryPendingBotProjectLinks,
  savePackMeta,
  skipUpstreamUpdates
} from './pack-upstream'
import { formatWorkerChatTitle, renameWorktreeAgentChats } from './worker-naming'
import {
  botForAgent,
  findMatchingInstalledBot,
  listInstalledOrcaBots,
  syncBotAutomations,
  syncPackBotToHome
} from './bot-sync'
import { provisionWorkspaceForAgent } from './workspace-provisioner'
import {
  encodeClaudeProjectDirName,
  formatWorkspaceRecordLogLine,
  listWorkspaceRecords,
  observeClaudeSessionApiParams,
  recordWorkspaceEntry
} from './workspace-records'
import { agyShimDir, ensureAgyShim } from './agy-shim'
import { createBackupService } from './backup-service'
import {
  applyOwnershipClaim,
  botBackupsRoot,
  handleRelayMessage,
  readBotLineage,
  readOwnership,
  readStoredSnapshot,
  writeOwnership
} from './bot-backup'
import type { OrcaJsonResult } from './peer-relay'
import {
  ensureBotCli,
  readBotIntentResults,
  readPendingBotIntents
} from './bot-intent'
import {
  collectFleetSnapshot,
  dedupeWorkerRows,
  formatFleetStatusBar,
  openFleetWorkerThread,
  parseRemotePluginLogs,
  resolveFleetGate
} from './fleet-collector'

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
  assert.equal(matchAgentByLabel('spark-local-bench', agents, 'opencode2')?.slug, 'spark-local')
  assert.equal(matchAgentByLabel('spark-local-bench', agents, 'claude'), null)
  assert.equal(harnessesCompatible('opencode', 'opencode2'), true)
  assert.equal(harnessesCompatible('claude', 'opencode'), false)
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
    mkdirSync(join(packDir, '.git'), { recursive: true })
    mkdirSync(join(packDir, 'agents', 'cody'), { recursive: true })
    mkdirSync(join(packDir, 'agents', 'doug'), { recursive: true })
    mkdirSync(join(packDir, 'skills', 'diagnose'), { recursive: true })
    mkdirSync(join(packDir, 'skills', 'github-git'), { recursive: true })
    writeFileSync(join(packDir, 'skills', 'diagnose', 'SKILL.md'), '---\nname: diagnose\n---\nDiagnose bugs.\n')
    writeFileSync(join(packDir, 'skills', 'github-git', 'SKILL.md'), '---\nname: github-git\n---\nGit rules.\n')
    writeFileSync(
      join(packDir, 'agents', 'cody', 'agent.md'),
      `---\nname: Cody\nharness: antigravity\nmodel: gemini-4-neon\neffort: high\nskills:\n  - diagnose\n---\n\nAlways verify against real artifacts.\n`
    )
    writeFileSync(
      join(packDir, 'agents', 'doug', 'agent.md'),
      `---\nname: Doug\nharness: claude\nmodel: claude-opus-5-5\neffort: medium\nskills:\n  - github-git\n---\n\nShip clean PRs.\n`
    )
    const loaded = loadPackFromDir(packDir, packSlug, packUrl)
    assert.equal(loaded.agents.length, 2)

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

    // Concurrent workspace.create.before/after with prefixed git branches (e.g. user/cody-par-1)
    // must match each worktree to its own agent without LIFO swapping across parallel starts.
    const parRoot = mkdtempSync(join(tmpdir(), 'orca-agent-packs-par-'))
    try {
      const codyWs = join(parRoot, 'cody-par-1')
      const dougWs = join(parRoot, 'doug-par-1')
      mkdirSync(codyWs, { recursive: true })
      mkdirSync(dougWs, { recursive: true })
      await worker.hooks.fire('workspace.create.before', {
        kind: 'worktree',
        projectId: 'proj-1',
        name: 'cody-par-1'
      })
      await worker.hooks.fire('workspace.create.before', {
        kind: 'worktree',
        projectId: 'proj-1',
        name: 'doug-par-1'
      })
      await worker.hooks.fire('workspace.create.after', {
        workspaceId: `proj-1::${codyWs}`,
        kind: 'worktree',
        path: codyWs,
        branch: 'oldbettie/cody-par-1'
      })
      await worker.hooks.fire('workspace.create.after', {
        workspaceId: `proj-1::${dougWs}`,
        kind: 'worktree',
        path: dougWs,
        branch: 'oldbettie/doug-par-1'
      })
      assert.ok(existsSync(join(codyWs, '.agents', 'skills', 'diagnose', 'SKILL.md')))
      assert.ok(!existsSync(join(codyWs, '.agents', 'skills', 'github-git', 'SKILL.md')))
      assert.ok(existsSync(join(dougWs, '.agents', 'skills', 'github-git', 'SKILL.md')))
      assert.ok(!existsSync(join(dougWs, '.agents', 'skills', 'diagnose', 'SKILL.md')))
    } finally {
      rmSync(parRoot, { recursive: true, force: true })
    }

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
    assert.equal(claudeSettings.env?.AGENT_PACK_AGENT, 'doug')
    assert.equal(claudeSettings.env?.AGENT_PACK_NAME, 'Doug')
    assert.equal(claudeSettings.env?.AGENT_PACK_REPO, 'demo-pack')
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

    const randy = parseAgentMarkdown(
      `---\nname: Randy\nharness: codex\nmodel: gpt-5.4\neffort: high\nskills:\n  - diagnose\n---\n\nReview carefully.\n`,
      'randy',
      'demo-pack',
      'https://example.invalid/demo/pack.git'
    )!
    const randyRes = provisionWorkspaceForAgent({ workspacePath: wsDir, packDir, agent: randy })
    assert.equal(randyRes.applied, true)
    assert.deepEqual(randyRes.envVarsConfigured, ['AGENT_PACK_AGENT', 'AGENT_PACK_NAME', 'AGENT_PACK_REPO'])
    const codexToml = readFileSync(join(wsDir, '.codex', 'config.toml'), 'utf8')
    assert.ok(codexToml.includes('model = "gpt-5.4"'))
    assert.ok(codexToml.includes('model_reasoning_effort = "high"'))
    assert.ok(codexToml.includes('[shell_environment_policy]'))
    assert.ok(codexToml.includes('[shell_environment_policy.set]'))
    assert.ok(codexToml.includes('AGENT_PACK_AGENT = "randy"'))
    assert.ok(codexToml.includes('AGENT_PACK_NAME = "Randy"'))
    assert.ok(codexToml.includes('AGENT_PACK_REPO = "demo-pack"'))
    const wsRecord = JSON.parse(readFileSync(join(wsDir, '.orca-pack-record.json'), 'utf8'))
    assert.equal(wsRecord.agentSlug, 'randy')
    assert.equal(wsRecord.harness, 'codex')
    assert.deepEqual(wsRecord.skills, ['diagnose'])
    assert.deepEqual(wsRecord.envVarsConfigured, ['AGENT_PACK_AGENT', 'AGENT_PACK_NAME', 'AGENT_PACK_REPO'])
    assert.equal(execFileSync('git', ['-C', wsDir, 'status', '--short'], { encoding: 'utf8' }).trim(), '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('records per-workspace state, observes Claude JSONL output_config.effort, and formats log lines', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-records-'))
  try {
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'worktrees', 'doug-proof')
    mkdirSync(join(wsDir, '.claude', 'skills', 'github-git'), { recursive: true })
    mkdirSync(join(wsDir, '.claude', 'skills', 'diagnose'), { recursive: true })
    const claudeProjDir = join(homeDir, '.claude', 'projects', encodeClaudeProjectDirName(wsDir))
    mkdirSync(claudeProjDir, { recursive: true })
    writeFileSync(
      join(claudeProjDir, 'session-abc.jsonl'),
      `${JSON.stringify({ type: 'user', message: 'hi' })}\n${JSON.stringify({
        type: 'api-request',
        params: { model: 'claude-opus-5-5', output_config: { effort: 'medium' } }
      })}\n`
    )

    const observed = observeClaudeSessionApiParams(wsDir, homeDir)
    assert.ok(observed)
    assert.equal(observed.model, 'claude-opus-5-5')
    assert.equal(observed.effort, 'medium')
    assert.equal(observed.source, 'claude-jsonl:session-abc.jsonl')

    const saved = recordWorkspaceEntry(
      {
        workspaceId: `repo::${wsDir}`,
        workspaceName: 'doug-proof',
        workspacePath: wsDir,
        mode: 'chat-provision',
        agentSlug: 'doug',
        agentName: 'Doug',
        packSlug: 'demo-pack',
        harness: 'claude',
        requestedModel: 'claude-opus-5-5',
        requestedEffort: 'medium',
        skillsDir: '.claude/skills',
        skills: ['github-git'],
        instructionsFile: 'CLAUDE.local.md',
        envVarsConfigured: ['AGENT_PACK_AGENT', 'AGENT_PACK_NAME', 'AGENT_PACK_REPO']
      },
      homeDir
    )
    assert.equal(saved.observedModel, 'claude-opus-5-5')
    assert.equal(saved.observedEffort, 'medium')
    assert.deepEqual(saved.skills, ['diagnose', 'github-git'])

    const listed = listWorkspaceRecords({ workspacePath: 'doug-proof', home: homeDir })
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.observedEffort, 'medium')

    const logLine = formatWorkspaceRecordLogLine(saved)
    assert.ok(logLine.startsWith('[agent-packs:record] '))
    const parsedLine = JSON.parse(logLine.slice('[agent-packs:record] '.length))
    assert.equal(parsedLine.agent, 'doug')
    assert.equal(parsedLine.observedEffort, 'medium')
    assert.deepEqual(parsedLine.skills, ['diagnose', 'github-git'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('syncPackGitRepo recovers stranded pack-edit branches into local overrides and syncs default branch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-sync-recover-'))
  try {
    const bareRemote = join(root, 'remote.git')
    const seedClone = join(root, 'seed')
    const homeDir = join(root, 'home')
    mkdirSync(bareRemote, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    execFileSync('git', ['init', '--bare', '-q', bareRemote])
    execFileSync('git', ['clone', '-q', bareRemote, seedClone])
    execFileSync('git', ['-C', seedClone, 'config', 'user.name', 'Test User'])
    execFileSync('git', ['-C', seedClone, 'config', 'user.email', 'test@example.com'])
    mkdirSync(join(seedClone, 'agents', 'advosary'), { recursive: true })
    writeFileSync(
      join(seedClone, 'agents', 'advosary', 'agent.md'),
      '---\nname: Advosary\nharness: claude\nmodel: claude-opus-5-5\neffort: high\n---\n\nInitial.\n'
    )
    execFileSync('git', ['-C', seedClone, 'add', '.'])
    execFileSync('git', ['-C', seedClone, 'commit', '-q', '-m', 'init'])
    execFileSync('git', ['-C', seedClone, 'branch', '-M', 'main'])
    execFileSync('git', ['-C', seedClone, 'push', '-q', '-u', 'origin', 'main'])
    execFileSync('git', ['--git-dir', bareRemote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])

    // Initial sync clones into ~/.orca-packs/<slug>.
    const first = await syncPackGitRepo(bareRemote, { home: homeDir })
    assert.equal(first.recoveryNote, undefined)

    // Simulate an interrupted panel save: clone left on pack-edit/advosary-stuck with unpushed commit.
    execFileSync('git', ['-C', first.dir, 'config', 'user.name', 'Test User'])
    execFileSync('git', ['-C', first.dir, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', first.dir, 'checkout', '-q', '-b', 'pack-edit/advosary-stuck'])
    writeFileSync(
      join(first.dir, 'agents', 'advosary', 'agent.md'),
      '---\nname: Advosary\nharness: claude\nmodel: claude-opus-5-5\neffort: xhigh\n---\n\nStranded edit.\n'
    )
    execFileSync('git', ['-C', first.dir, 'add', '.'])
    execFileSync('git', ['-C', first.dir, 'commit', '-q', '-m', 'stranded edit'])

    // Advance remote main independently so fast-forward from pack-edit/* would fail.
    writeFileSync(join(seedClone, 'README.md'), '# Updated remote\n')
    execFileSync('git', ['-C', seedClone, 'add', 'README.md'])
    execFileSync('git', ['-C', seedClone, 'commit', '-q', '-m', 'remote advance'])
    execFileSync('git', ['-C', seedClone, 'push', '-q', 'origin', 'main'])

    const recovered = await syncPackGitRepo(bareRemote, { home: homeDir })
    assert.ok(recovered.recoveryNote)
    assert.ok(recovered.recoveryNote.includes('pack-edit/advosary-stuck'))
    assert.ok(recovered.recoveryNote.includes('agent:advosary'))
    assert.equal(
      execFileSync('git', ['-C', recovered.dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(),
      'main'
    )
    assert.ok(existsSync(join(recovered.dir, 'README.md')))
    const remainingPackBranches = execFileSync('git', ['-C', recovered.dir, 'branch', '--list', 'pack-edit/*'], {
      encoding: 'utf8'
    }).trim()
    assert.equal(remainingPackBranches, '')

    // Rescued stranded edit is preserved as a local override.
    const overlaid = loadPackWithOverrides(recovered.dir, recovered.slug, bareRemote, homeDir)
    assert.equal(overlaid.hasLocalChanges, true)
    const adv = overlaid.agents.find((a) => a.slug === 'advosary')
    assert.ok(adv)
    assert.equal(adv.effort, 'xhigh')
    assert.equal(adv.instructions, 'Stranded edit.')
    assert.equal(adv.hasLocalChanges, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('serializes agent.md cleanly, commits & pushes to writable repo, and falls back to local override', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-writer-'))
  try {
    const md = serializeAgentMarkdown({
      slug: 'cody',
      name: 'Cody',
      description: 'Code & research',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      skills: ['diagnose', 'github-git'],
      mcp: { docs: { url: 'https://mcp.example.com/mcp' } },
      instructions: 'Be thorough.'
    })
    const reparsed = parseAgentMarkdown(md, 'cody', 'p', 'u')
    assert.ok(reparsed)
    assert.equal(reparsed.name, 'Cody')
    assert.equal(reparsed.model, 'gemini-4-neon')
    assert.equal(reparsed.effort, 'high')
    assert.deepEqual(reparsed.skills, ['diagnose', 'github-git'])
    assert.equal(reparsed.mcp.docs?.url, 'https://mcp.example.com/mcp')
    assert.equal(reparsed.instructions, 'Be thorough.')

    // Writable bare remote: saveAgentToPack should commit and push cleanly.
    const bareRemote = join(root, 'remote.git')
    const cloneDir = join(root, 'clone')
    const homeDir = join(root, 'home')
    mkdirSync(bareRemote, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    execFileSync('git', ['init', '--bare', '-q', bareRemote])
    execFileSync('git', ['clone', '-q', bareRemote, cloneDir])
    execFileSync('git', ['-C', cloneDir, 'config', 'user.name', 'Test User'])
    execFileSync('git', ['-C', cloneDir, 'config', 'user.email', 'test@example.com'])
    writeFileSync(join(cloneDir, 'README.md'), '# Pack\n')
    execFileSync('git', ['-C', cloneDir, 'add', 'README.md'])
    execFileSync('git', ['-C', cloneDir, 'commit', '-q', '-m', 'init'])
    execFileSync('git', ['-C', cloneDir, 'push', '-q', 'origin', 'HEAD'])

    const pushed = await saveAgentToPack({
      packDir: cloneDir,
      packSlug: 'demo-pack',
      packUrl: bareRemote,
      home: homeDir,
      input: {
        slug: 'cody',
        name: 'Cody',
        description: 'Edited',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        skills: ['diagnose'],
        mcp: {},
        instructions: 'Updated instructions.'
      }
    })
    assert.equal(pushed.pushed, true)
    assert.equal(pushed.hasLocalChanges, false)
    assert.ok(pushed.commitSha)

    // Unpushable remote: should reset clone and store local override with hasLocalChanges = true.
    execFileSync('git', ['-C', cloneDir, 'remote', 'set-url', 'origin', join(root, 'missing.git')])
    const overrideRes = await saveAgentToPack({
      packDir: cloneDir,
      packSlug: 'demo-pack',
      packUrl: bareRemote,
      home: homeDir,
      originalSlug: 'cody',
      input: {
        slug: 'cody',
        name: 'Cody Local',
        description: 'Local edit',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        skills: ['diagnose'],
        mcp: {},
        instructions: 'Local override instructions.'
      }
    })
    assert.equal(overrideRes.pushed, false)
    assert.equal(overrideRes.hasLocalChanges, true)

    const overlaid = loadPackWithOverrides(cloneDir, 'demo-pack', bareRemote, homeDir)
    assert.equal(overlaid.hasLocalChanges, true)
    assert.equal(overlaid.agents[0]?.name, 'Cody Local')
    assert.equal(overlaid.agents[0]?.effort, 'xhigh')
    assert.equal(overlaid.agents[0]?.hasLocalChanges, true)

    assert.equal(removeLocalAgentOverride('demo-pack', 'cody', homeDir), true)
    const restored = loadPackWithOverrides(cloneDir, 'demo-pack', bareRemote, homeDir)
    assert.equal(Boolean(restored.hasLocalChanges), false)
    assert.equal(restored.agents[0]?.name, 'Cody')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parses, serializes, saves, and syncs pack bots into Orca bot home folders', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-bots-'))
  try {
    const md = serializeBotMarkdown({
      slug: 'captain',
      name: 'Captain',
      description: 'Per-project Orca coordinator',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
      maxParallelWorkers: 12,
      skills: ['diagnose', 'github-git'],
      automations: [
        {
          name: 'Captain sweep',
          schedule: '0 */2 * * *',
          prompt: 'Sweep active workers for {{project}}.',
          enabled: true
        }
      ],
      soul: 'You are Captain for {{project}} (max {{maxParallelWorkers}} workers).\n\n## Roster\n{{agentRoster}}'
    })
    const parsed = parseBotMarkdown(md, 'captain', 'demo-pack', 'https://example.invalid/pack.git')
    assert.ok(parsed)
    assert.equal(parsed.name, 'Captain')
    assert.equal(parsed.harness, 'claude')
    assert.equal(parsed.model, 'claude-opus-5-5')
    assert.equal(parsed.effort, 'high')
    assert.equal(parsed.maxParallelWorkers, 12)
    assert.deepEqual(parsed.skills, ['diagnose', 'github-git'])
    assert.equal(parsed.automations.length, 1)
    assert.equal(parsed.automations[0]?.schedule, '0 */2 * * *')

    const packDir = join(root, 'pack')
    const homeDir = join(root, 'home')
    mkdirSync(join(packDir, 'skills', 'diagnose'), { recursive: true })
    writeFileSync(join(packDir, 'skills', 'diagnose', 'SKILL.md'), '---\nname: diagnose\n---\n')
    const botHome = join(homeDir, '.orca', 'bots', 'captain-orca-agent-packs')
    mkdirSync(botHome, { recursive: true })
    writeFileSync(
      join(botHome, 'bot.json'),
      JSON.stringify({ id: 'bot-1', name: 'Orca', agent: 'claude' })
    )
    writeFileSync(join(botHome, 'MEMORY.md'), '# Memory\n- Keep existing memory.\n')

    const installed = listInstalledOrcaBots(homeDir)
    assert.equal(installed.length, 1)
    assert.equal(installed[0]?.name, 'Orca')
    // Matches JJ's renamed bot via folder prefix without requiring a name match.
    assert.equal(findMatchingInstalledBot(installed, parsed, 'orca-agent-packs')?.id, 'bot-1')

    const rosterAgents = [
      parseAgentMarkdown(
        '---\nname: Cody\ndescription: Code and GUI\nharness: antigravity\nmodel: gemini-4-neon\neffort: high\n---\n',
        'cody',
        'demo-pack',
        'https://example.invalid/pack.git'
      )!,
      parseAgentMarkdown(
        '---\nname: Doug\ndescription: Complex implementation\nharness: claude\nmodel: claude-opus-5-5\neffort: medium\n---\n',
        'doug',
        'demo-pack',
        'https://example.invalid/pack.git'
      )!
    ]

    const synced = syncPackBotToHome({
      bot: parsed,
      botHomeDir: botHome,
      botName: 'Orca',
      packDir,
      project: { name: 'orca-agent-packs', path: '/repo/orca-agent-packs' },
      agents: rosterAgents
    })
    assert.equal(synced.synced, true)
    const soulOut = readFileSync(join(botHome, 'SOUL.md'), 'utf8')
    assert.ok(soulOut.includes('You are Captain for orca-agent-packs (max 12 workers).'))
    assert.ok(soulOut.includes('`cody` (**Cody**): harness `antigravity`, model `gemini-4-neon`, effort `high`'))
    assert.ok(soulOut.includes('`doug` (**Doug**): harness `claude`, model `claude-opus-5-5`, effort `medium`'))
    assert.ok(!soulOut.includes('{{agentRoster}}'))
    // Must NEVER touch JJ's bot.json display name or MEMORY.md.
    assert.equal(JSON.parse(readFileSync(join(botHome, 'bot.json'), 'utf8')).name, 'Orca')
    assert.ok(readFileSync(join(botHome, 'MEMORY.md'), 'utf8').includes('Keep existing memory.'))
    assert.ok(existsSync(join(botHome, 'skills', 'diagnose', 'SKILL.md')))
    assert.ok(existsSync(join(botHome, '.agents', 'skills', 'diagnose', 'SKILL.md')))
    assert.ok(existsSync(join(botHome, '.claude', 'skills', 'diagnose', 'SKILL.md')))
    const settings = JSON.parse(readFileSync(join(botHome, '.claude', 'settings.local.json'), 'utf8'))
    assert.equal(settings.model, 'claude-opus-5-5')
    assert.equal(settings.effortLevel, 'high')

    // After sync, SOUL.md sync tag lets renamed bots match even in an unrelated folder name.
    const installedAfter = listInstalledOrcaBots(homeDir)
    assert.equal(installedAfter[0]?.syncedBotSlug, 'captain')
    assert.equal(installedAfter[0]?.syncedProject, 'orca-agent-packs')

    // Automations registration is enabled and idempotent across repeated syncs.
    const cliCalls: string[][] = []
    let registeredAutomations: Record<string, unknown>[] = []
    const mockRunner = async (cliArgs: string[]): Promise<string> => {
      cliCalls.push(cliArgs)
      if (cliArgs[1] === 'list') {
        return JSON.stringify({ ok: true, result: { automations: registeredAutomations } })
      }
      if (cliArgs[1] === 'create') {
        registeredAutomations.push({
          id: 'auto-1',
          name: 'Captain sweep',
          bot: { botId: 'bot-1' },
          enabled: true,
          rrule: '0 */2 * * *',
          prompt: 'Sweep active workers for orca-agent-packs.'
        })
        return JSON.stringify({ ok: true, result: { id: 'auto-1' } })
      }
      return '{}'
    }
    const autoFirst = await syncBotAutomations({
      bot: parsed,
      botName: 'Orca',
      botId: 'bot-1',
      botAgent: 'claude',
      project: { name: 'orca-agent-packs', path: '/repo/orca-agent-packs' },
      runOrca: mockRunner
    })
    assert.deepEqual(autoFirst.created, ['Captain sweep'])
    assert.equal(autoFirst.warnings.length, 0)
    assert.ok(cliCalls[1]?.includes('--enabled'))
    assert.ok(cliCalls[1]?.includes('--bot'))
    assert.ok(cliCalls[1]?.includes('Orca'))
    assert.ok(cliCalls[1]?.includes('Sweep active workers for orca-agent-packs.'))

    const autoSecond = await syncBotAutomations({
      bot: parsed,
      botName: 'Orca',
      botId: 'bot-1',
      botAgent: 'claude',
      project: { name: 'orca-agent-packs', path: '/repo/orca-agent-packs' },
      runOrca: mockRunner
    })
    assert.deepEqual(autoSecond.created, [])
    assert.deepEqual(autoSecond.existing, ['Captain sweep'])

    // A Claude template on an OpenCode 2 bot keeps its automations but never forces Claude's agent or model.
    const onOpencode: string[][] = []
    await syncBotAutomations({
      bot: botForAgent(parsed, 'opencode2'),
      botName: 'Orca 2',
      botId: 'bot-2',
      botAgent: 'opencode2',
      runOrca: async (cliArgs) => {
        onOpencode.push(cliArgs)
        return cliArgs[1] === 'list' ? JSON.stringify({ ok: true, result: { automations: [] } }) : '{}'
      }
    })
    const created = onOpencode.find((cliArgs) => cliArgs[1] === 'create')
    assert.ok(created)
    assert.equal(created.includes('--agent'), false)
    assert.equal(created.includes('--model'), false)

    const saved = await saveBotToPack({
      packDir,
      packSlug: 'demo-pack',
      packUrl: 'https://example.invalid/pack.git',
      home: homeDir,
      input: {
        slug: 'captain',
        name: 'Captain',
        description: 'Local override bot',
        harness: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        skills: ['diagnose'],
        automations: [],
        soul: 'Local Captain soul.'
      }
    })
    assert.equal(saved.hasLocalChanges, true)
    const loaded = loadPackWithOverrides(packDir, 'demo-pack', 'https://example.invalid/pack.git', homeDir)
    assert.equal(loaded.bots.length, 1)
    assert.equal(loaded.bots[0]?.hasLocalChanges, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('makePackMine, notify/auto upstream updates, Keep-mine pins, Skip, and conflict protection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-upstream-'))
  try {
    const upstreamBare = join(root, 'upstream.git')
    const upstreamWork = join(root, 'upstream-work')
    const mineBare = join(root, 'mine.git')
    const homeDir = join(root, 'home')
    mkdirSync(upstreamBare, { recursive: true })
    mkdirSync(mineBare, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    execFileSync('git', ['init', '--bare', '-q', upstreamBare])
    execFileSync('git', ['init', '--bare', '-q', mineBare])
    execFileSync('git', ['clone', '-q', upstreamBare, upstreamWork])
    execFileSync('git', ['-C', upstreamWork, 'config', 'user.name', 'Template Author'])
    execFileSync('git', ['-C', upstreamWork, 'config', 'user.email', 'author@example.com'])
    mkdirSync(join(upstreamWork, 'agents', 'cody'), { recursive: true })
    mkdirSync(join(upstreamWork, 'agents', 'doug'), { recursive: true })
    mkdirSync(join(upstreamWork, 'skills', 'diagnose'), { recursive: true })
    writeFileSync(
      join(upstreamWork, 'agents', 'cody', 'agent.md'),
      '---\nname: "Cody"\nharness: antigravity\nmodel: "gemini-4-neon"\neffort: high\n---\n\nInitial Cody.\n'
    )
    writeFileSync(
      join(upstreamWork, 'agents', 'doug', 'agent.md'),
      '---\nname: "Doug"\nharness: claude\nmodel: "claude-opus-5-5"\neffort: medium\n---\n\nInitial Doug.\n'
    )
    writeFileSync(join(upstreamWork, 'skills', 'diagnose', 'SKILL.md'), '---\nname: diagnose\n---\nV1.\n')
    execFileSync('git', ['-C', upstreamWork, 'add', '.'])
    execFileSync('git', ['-C', upstreamWork, 'commit', '-q', '-m', 'init template'])
    execFileSync('git', ['-C', upstreamWork, 'branch', '-M', 'main'])
    execFileSync('git', ['-C', upstreamWork, 'push', '-q', '-u', 'origin', 'main'])
    execFileSync('git', ['--git-dir', upstreamBare, 'symbolic-ref', 'HEAD', 'refs/heads/main'])

    // Initial install of upstream template.
    const installedUpstream = await syncPackGitRepo(upstreamBare, { home: homeDir })

    // "Make it mine" creates user's own private repo and initializes .orca-pack.json.
    const made = await makePackMine({
      packDir: installedUpstream.dir,
      packSlug: installedUpstream.slug,
      upstreamUrl: upstreamBare,
      home: homeDir,
      createRepoFn: async () => ({
        owner: 'jayleaton',
        repo: 'my-template-copy',
        cloneUrl: mineBare,
        htmlUrl: 'https://github.com/jayleaton/my-template-copy'
      })
    })
    assert.equal(made.newUrl, mineBare)
    const meta0 = readPackMeta(made.newPackDir, made.newPackSlug, homeDir)
    assert.equal(meta0.upstreamUrl, upstreamBare)
    assert.equal(meta0.updatePolicy, 'notify')
    assert.ok(meta0.lastUpstreamSha)

    // Pin cody ("Keep mine") so upstream updates skip cody.
    await savePackMeta({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      patch: { pinnedAgents: ['cody'] },
      home: homeDir
    })

    // Upstream advances: modifies cody (pinned), doug (unpinned), and adds a new skill.
    writeFileSync(
      join(upstreamWork, 'agents', 'cody', 'agent.md'),
      '---\nname: "Cody"\nharness: antigravity\nmodel: "gemini-4-neon"\neffort: xhigh\n---\n\nUpstream Cody v2.\n'
    )
    writeFileSync(
      join(upstreamWork, 'agents', 'doug', 'agent.md'),
      '---\nname: "Doug"\nharness: claude\nmodel: "claude-opus-5-5"\neffort: high\n---\n\nUpstream Doug v2.\n'
    )
    mkdirSync(join(upstreamWork, 'skills', 'upstream-skill'), { recursive: true })
    writeFileSync(
      join(upstreamWork, 'skills', 'upstream-skill', 'SKILL.md'),
      '---\nname: upstream-skill\n---\nNew skill from upstream.\n'
    )
    execFileSync('git', ['-C', upstreamWork, 'add', '.'])
    execFileSync('git', ['-C', upstreamWork, 'commit', '-q', '-m', 'upstream v2'])
    execFileSync('git', ['-C', upstreamWork, 'push', '-q', 'origin', 'main'])

    // In notify mode, updates are detected with diffs and pin flags without auto-merging.
    const checked = await checkUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir
    })
    assert.equal(checked.skipped, false)
    assert.equal(checked.updates.length, 3)
    const codyUp = checked.updates.find((u) => u.path === 'agents/cody/agent.md')
    const dougUp = checked.updates.find((u) => u.path === 'agents/doug/agent.md')
    assert.equal(codyUp?.pinned, true)
    assert.equal(dougUp?.pinned, false)
    assert.equal(dougUp?.hasConflict, false)
    assert.ok(dougUp?.diff.includes('Upstream Doug v2.'))

    // Skip marks the upstream SHA as skipped.
    await skipUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir
    })
    const afterSkip = await checkUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir
    })
    assert.equal(afterSkip.skipped, true)

    // Accept merges unpinned files (doug + upstream-skill) and skips pinned cody.
    const accepted = await applyUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir
    })
    assert.equal(accepted.pushed, true)
    assert.ok(accepted.appliedPaths.includes('agents/doug/agent.md'))
    assert.ok(accepted.appliedPaths.includes('skills/upstream-skill/SKILL.md'))
    assert.deepEqual(accepted.skippedPinned, ['agents/cody/agent.md'])
    assert.ok(readFileSync(join(made.newPackDir, 'agents', 'cody', 'agent.md'), 'utf8').includes('Initial Cody.'))
    assert.ok(readFileSync(join(made.newPackDir, 'agents', 'doug', 'agent.md'), 'utf8').includes('Upstream Doug v2.'))
    assert.ok(existsSync(join(made.newPackDir, 'skills', 'upstream-skill', 'SKILL.md')))

    // Conflict protection: user edits doug AND upstream edits the same line -> never overwritten automatically.
    await saveAgentToPack({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir,
      originalSlug: 'doug',
      input: {
        slug: 'doug',
        name: 'Doug',
        description: '',
        harness: 'claude',
        model: 'claude-opus-5-5',
        effort: 'low',
        skills: [],
        mcp: {},
        instructions: 'My custom Doug line.'
      }
    })
    writeFileSync(
      join(upstreamWork, 'agents', 'doug', 'agent.md'),
      '---\nname: "Doug"\nharness: claude\nmodel: "claude-opus-5-5"\neffort: xhigh\n---\n\nUpstream conflicting Doug line.\n'
    )
    execFileSync('git', ['-C', upstreamWork, 'add', '.'])
    execFileSync('git', ['-C', upstreamWork, 'commit', '-q', '-m', 'upstream conflict'])
    execFileSync('git', ['-C', upstreamWork, 'push', '-q', 'origin', 'main'])

    const conflictCheck = await checkUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir
    })
    const conflictDoug = conflictCheck.updates.find((u) => u.path === 'agents/doug/agent.md')
    assert.equal(conflictDoug?.hasConflict, true)

    const defaultAccept = await applyUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir
    })
    assert.deepEqual(defaultAccept.conflictsRemaining, ['agents/doug/agent.md'])
    assert.ok(readFileSync(join(made.newPackDir, 'agents', 'doug', 'agent.md'), 'utf8').includes('My custom Doug line.'))

    // Explicit resolution ("use-upstream") resolves the conflict cleanly.
    const resolved = await applyUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      paths: ['agents/doug/agent.md'],
      conflictResolution: 'use-upstream',
      home: homeDir
    })
    assert.equal(resolved.pushed, true)
    assert.equal(resolved.conflictsRemaining.length, 0)
    assert.ok(readFileSync(join(made.newPackDir, 'agents', 'doug', 'agent.md'), 'utf8').includes('Upstream conflicting Doug line.'))

    // Auto mode merges non-conflicting upstream updates automatically on check/sync.
    await savePackMeta({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      patch: { updatePolicy: 'auto' },
      home: homeDir
    })
    writeFileSync(join(upstreamWork, 'skills', 'diagnose', 'SKILL.md'), '---\nname: diagnose\n---\nV2 auto.\n')
    execFileSync('git', ['-C', upstreamWork, 'add', '.'])
    execFileSync('git', ['-C', upstreamWork, 'commit', '-q', '-m', 'upstream auto skill'])
    execFileSync('git', ['-C', upstreamWork, 'push', '-q', 'origin', 'main'])

    const autoCheck = await checkUpstreamUpdates({
      packDir: made.newPackDir,
      packSlug: made.newPackSlug,
      packUrl: mineBare,
      home: homeDir
    })
    assert.ok(autoCheck.autoAppliedPaths?.includes('skills/diagnose/SKILL.md'))
    assert.ok(readFileSync(join(made.newPackDir, 'skills', 'diagnose', 'SKILL.md'), 'utf8').includes('V2 auto.'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('queues offline agent and skill edits as pending sync and retries automatically when back online', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-pending-'))
  try {
    const bareRemote = join(root, 'remote.git')
    const cloneDir = join(root, 'clone')
    const homeDir = join(root, 'home')
    mkdirSync(bareRemote, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    execFileSync('git', ['init', '--bare', '-q', bareRemote])
    execFileSync('git', ['clone', '-q', bareRemote, cloneDir])
    execFileSync('git', ['-C', cloneDir, 'config', 'user.name', 'Test User'])
    execFileSync('git', ['-C', cloneDir, 'config', 'user.email', 'test@example.com'])
    writeFileSync(join(cloneDir, 'README.md'), '# Pack\n')
    execFileSync('git', ['-C', cloneDir, 'add', 'README.md'])
    execFileSync('git', ['-C', cloneDir, 'commit', '-q', '-m', 'init'])
    execFileSync('git', ['-C', cloneDir, 'branch', '-M', 'main'])
    execFileSync('git', ['-C', cloneDir, 'push', '-q', '-u', 'origin', 'main'])

    // Simulate offline remote: agent & skill saves queue as pending sync.
    execFileSync('git', ['-C', cloneDir, 'remote', 'set-url', 'origin', join(root, 'offline.git')])
    const agentRes = await saveAgentToPack({
      packDir: cloneDir,
      packSlug: 'my-pack',
      packUrl: bareRemote,
      home: homeDir,
      input: {
        slug: 'cody',
        name: 'Cody',
        description: 'Offline edit',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        skills: ['review-pr'],
        mcp: {},
        instructions: 'Pending agent edit.'
      }
    })
    assert.equal(agentRes.pushed, false)
    assert.equal(agentRes.hasLocalChanges, true)

    const skillRes = await saveSkillToPack({
      packDir: cloneDir,
      packSlug: 'my-pack',
      packUrl: bareRemote,
      home: homeDir,
      input: {
        slug: 'review-pr',
        description: 'Review PRs thoroughly',
        content: 'Check every diff carefully.'
      }
    })
    assert.equal(skillRes.pushed, false)
    assert.equal(skillRes.hasLocalChanges, true)
    assert.deepEqual(
      listPendingOverrides('my-pack', homeDir).map((i) => i.label),
      ['agent:cody', 'skill:review-pr']
    )

    // Back online: retryPendingOverrides pushes both cleanly and clears the pending queue.
    execFileSync('git', ['-C', cloneDir, 'remote', 'set-url', 'origin', bareRemote])
    const retried = await retryPendingOverrides({
      packDir: cloneDir,
      packSlug: 'my-pack',
      packUrl: bareRemote,
      home: homeDir
    })
    assert.equal(retried.retried, true)
    assert.equal(retried.pushed, true)
    assert.deepEqual(retried.items, ['agent:cody', 'skill:review-pr'])
    assert.equal(listPendingOverrides('my-pack', homeDir).length, 0)
    assert.ok(existsSync(join(cloneDir, 'agents', 'cody', 'agent.md')))
    assert.ok(existsSync(join(cloneDir, 'skills', 'review-pr', 'SKILL.md')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('collects Fleet snapshot across hosts, parses remote records & drift, formats status bar, opens threads, and resolves gates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-agent-packs-fleet-'))
  try {
    const homeDir = join(root, 'home')
    recordWorkspaceEntry(
      {
        workspaceName: 'cody-fleet-1',
        workspacePath: '/ws/cody-fleet-1',
        host: 'Studio-01',
        mode: 'chat-provision',
        agentSlug: 'cody',
        agentName: 'Cody',
        packSlug: 'jayleaton-agent-pack',
        harness: 'antigravity',
        requestedModel: 'gemini-4-neon',
        requestedEffort: 'high',
        skillsDir: '.agents/skills',
        skills: ['diagnose'],
        envVarsConfigured: []
      },
      homeDir
    )

    const remoteLogs = [
      { line: 'Synced pack jayleaton-agent-pack (deadbee): 6 agents, 1 bots, 15 skills' },
      {
        line: `[agent-packs:record] ${JSON.stringify({
          workspace: 'doug-fleet-pc',
          workspacePath: 'C:/ws/doug-fleet-pc',
          host: 'desktop-pc',
          mode: 'chat-provision',
          agent: 'doug',
          harness: 'claude',
          observedModel: 'claude-opus-5-5',
          observedEffort: 'medium',
          observedSource: 'claude-jsonl:s1.jsonl',
          skillsDir: '.claude/skills',
          skills: ['github-git'],
          envVarsConfigured: ['AGENT_PACK_AGENT'],
          updatedAt: '2026-11-29T05:30:00Z'
        })}`
      }
    ]
    const parsedRemote = parseRemotePluginLogs(remoteLogs)
    assert.equal(parsedRemote.packCommits.get('jayleaton-agent-pack'), 'deadbee')
    assert.equal(parsedRemote.records[0]?.observedEffort, 'medium')

    const nowMs = Date.now()
    const cliCalls: string[][] = []
    const mockOrca = async (args: string[]): Promise<string> => {
      cliCalls.push(args)
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { bots: [{ id: 'bot-1', name: 'Orca', agent: 'claude' }] } })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            items: [
              {
                uid: 'item-uid-2',
                number: 2,
                title: 'Fleet proof',
                status: 'needs_you',
                question: { eventId: 'e5', text: 'Keep threads open?' },
                wait: null,
                links: [
                  {
                    kind: 'dispatch',
                    ref: 'ctx_local1',
                    title: 'Worker cody-fleet-1',
                    state: 'working',
                    host: null,
                    startedAt: nowMs - 45_000,
                    settledAt: null
                  },
                  {
                    kind: 'dispatch',
                    ref: 'ctx_pc1',
                    title: 'Worker doug-fleet-pc',
                    state: 'working',
                    host: 'desktop-pc',
                    startedAt: nowMs - 30_000,
                    settledAt: null
                  }
                ],
                createdAt: nowMs - 60_000,
                updatedAt: nowMs - 5_000,
                closedAt: null
              }
            ]
          }
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return JSON.stringify({
          ok: true,
          result: {
            events: [
              {
                id: 'e5',
                kind: 'commented',
                data: {
                  ask: {
                    context: 'All workers verified.',
                    questions: [
                      {
                        prompt: 'Keep threads open?',
                        options: [{ label: 'Keep open' }, { label: 'Clean up' }],
                        recommended: 0
                      }
                    ]
                  }
                }
              }
            ]
          }
        })
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return JSON.stringify({
          ok: true,
          result: {
            workers: [
              {
                dispatchId: 'ctx_local1',
                state: 'running',
                liveness: 'live',
                terminal: 'structworker_1',
                terminalState: 'active',
                workspace: 'repo::/ws/cody-fleet-1',
                host: 'local'
              },
              {
                dispatchId: 'ctx_pc1',
                state: 'running',
                host: 'desktop-pc'
              }
            ]
          }
        })
      }
      if (args[0] === 'environment' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { environments: [{ id: 'env-1', name: 'desktop-pc' }] } })
      }
      if (args[0] === 'status' && args.includes('desktop-pc')) {
        return JSON.stringify({
          ok: true,
          result: { app: { running: true, desktopWindowStatus: 'available' }, runtime: { reachable: true } }
        })
      }
      if (args[0] === 'status') {
        return JSON.stringify({
          ok: true,
          result: { app: { running: true, desktopWindowStatus: 'available' }, runtime: { reachable: true } }
        })
      }
      if (args[0] === 'plugin' && args[1] === 'logs') {
        return JSON.stringify({ ok: true, result: { lines: remoteLogs } })
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-resolve') {
        return JSON.stringify({ ok: true })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'comment') {
        return JSON.stringify({ ok: true })
      }
      return '{}'
    }

    const fleet = await collectFleetSnapshot({
      packs: [
        {
          slug: 'jayleaton-agent-pack',
          url: 'https://github.com/jayleaton/agent-pack.git',
          role: 'mine',
          canPush: true,
          status: 'ready',
          commitSha: '8e35e9e',
          agentCount: 2,
          botCount: 1,
          skillCount: 1,
          skills: ['diagnose'],
          hasLocalChanges: false,
          pendingSyncCount: 0,
          updatePolicy: 'notify',
          pinnedAgents: [],
          pinnedBots: [],
          upstreamUpdates: []
        }
      ],
      agents: [
        {
          slug: 'cody',
          name: 'Cody',
          description: '',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'high',
          fallbacks: [],
          skills: [],
          mcp: {},
          mcpServers: [],
          packSlug: 'jayleaton-agent-pack',
          packUrl: '',
          instructions: '',
          instructionsPreview: '',
          hasLocalChanges: false
        },
        {
          slug: 'doug',
          name: 'Doug',
          description: '',
          harness: 'claude',
          model: 'claude-opus-5-5',
          effort: 'medium',
          fallbacks: [],
          skills: [],
          mcp: {},
          mcpServers: [],
          packSlug: 'jayleaton-agent-pack',
          packUrl: '',
          instructions: '',
          instructionsPreview: '',
          hasLocalChanges: false
        }
      ],
      packBots: [],
      installedBots: [
        {
          id: 'bot-1',
          name: 'Orca',
          folder: 'captain-orca-agent-packs',
          folderPath: '/bots/captain',
          agent: 'claude',
          soulPreview: '',
          syncedProject: 'orca-agent-packs'
        }
      ],
      workspaces: [
        {
          id: 'repo::/ws/cody-fleet-1',
          kind: 'worktree',
          name: 'cody-fleet-1',
          path: '/ws/cody-fleet-1',
          branch: 'cody-fleet-1',
          hostId: 'local'
        },
        {
          id: 'repo::C:/ws/doug-fleet-pc',
          kind: 'worktree',
          name: 'doug-fleet-pc',
          path: 'C:/ws/doug-fleet-pc',
          branch: 'doug-fleet-pc',
          hostId: 'runtime:env-1'
        }
      ],
      summaryPopoverOpen: false,
      localHostName: 'Studio-01',
      nowMs,
      home: homeDir,
      runOrca: mockOrca,
      checkLocalListen: async () => ({ localhostOnly: false, summary: '*:6768 (LAN)' })
    })

    assert.equal(fleet.counts.running, 2)
    assert.equal(fleet.counts.failed, 0)
    assert.equal(fleet.counts.needsYou, 1)
    assert.equal(fleet.bots.length, 1)
    assert.equal(fleet.bots[0]?.activeWorkers, 2)
    assert.equal(fleet.bots[0]?.items[0]?.gate?.prompt, 'Keep threads open?')
    assert.deepEqual(
      fleet.bots[0]?.items[0]?.gate?.options.map((o) => o.label),
      ['Keep open', 'Clean up']
    )
    const codyWorker = fleet.bots[0]?.items[0]?.workers.find((w) => w.agentSlug === 'cody')
    assert.equal(codyWorker?.agentName, 'Cody')
    assert.equal(codyWorker?.actualSource, 'configured')
    const pcWorker = fleet.bots[0]?.items[0]?.workers.find((w) => w.host === 'desktop-pc')
    assert.equal(pcWorker?.agentName, 'Doug')
    assert.equal(pcWorker?.model, 'claude-opus-5-5')
    assert.equal(pcWorker?.effort, 'medium')
    assert.equal(pcWorker?.actualSource, 'session-jsonl')
    assert.equal(fleet.packDrifts[0]?.drifted, true)

    const sb = formatFleetStatusBar(fleet)
    assert.ok(sb.text.includes('● 2'))
    assert.ok(sb.text.includes('1 need you'))
    assert.equal(sb.tone, 'danger')

    // Failed worker with harness/model mismatch: Fleet must show actual launched codex/gpt-5.4,
    // surface a mismatchWarning against pack antigravity/gemini-4-neon, and report state='failed'
    // (counted in counts.failed, NOT counts.running).
    const mismatchOrca = async (args: string[]): Promise<string> => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { bots: [{ id: 'bot-1', name: 'Orca', agent: 'claude' }] } })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            items: [
              {
                uid: 'item-uid-3',
                number: 3,
                title: 'Mismatch proof',
                status: 'in_progress',
                links: [
                  {
                    kind: 'dispatch',
                    ref: 'ctx_randy_bad',
                    title: 'Worker randy-fleet-1',
                    state: 'working',
                    host: null,
                    startedAt: nowMs - 20_000,
                    settledAt: null
                  }
                ],
                createdAt: nowMs - 30_000,
                updatedAt: nowMs - 5_000,
                closedAt: null
              }
            ]
          }
        })
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return JSON.stringify({
          ok: true,
          result: {
            workers: [
              {
                dispatchId: 'ctx_randy_bad',
                state: 'running',
                liveness: 'live',
                terminal: 'structworker_bad',
                terminalState: 'retained',
                workspace: 'repo::/ws/randy-fleet-1',
                host: 'local'
              }
            ]
          }
        })
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        return JSON.stringify({
          ok: true,
          result: {
            dispatch: { id: 'ctx_randy_bad', status: 'dispatched' },
            worker: {
              state: 'ready',
              worktreeId: 'repo::/ws/randy-fleet-1',
              startOptions: {
                agent: 'codex',
                launch: {
                  effective: { agent: 'codex', model: 'gpt-5.4', effort: 'high' }
                }
              }
            },
            projection: { provider: { id: 'codex', model: 'gpt-5.4' } }
          }
        })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                worktreeId: 'repo::/ws/randy-fleet-1',
                path: '/ws/randy-fleet-1',
                sidebarStatus: 'failed',
                agents: [{ agentType: 'codex', state: 'done', mainAgent: { state: 'done', outcome: 'failure' } }]
              }
            ]
          }
        })
      }
      if (args[0] === 'environment' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { environments: [] } })
      }
      if (args[0] === 'status') {
        return JSON.stringify({
          ok: true,
          result: { app: { running: true, desktopWindowStatus: 'available' }, runtime: { reachable: true } }
        })
      }
      return '{}'
    }

    const mismatchFleet = await collectFleetSnapshot({
      packs: [],
      agents: [
        {
          slug: 'randy',
          name: 'Randy',
          description: '',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'high',
          fallbacks: [],
          skills: [],
          mcp: {},
          mcpServers: [],
          packSlug: 'jayleaton-agent-pack',
          packUrl: '',
          instructions: '',
          instructionsPreview: '',
          hasLocalChanges: false
        }
      ],
      packBots: [],
      installedBots: [],
      workspaces: [],
      summaryPopoverOpen: false,
      localHostName: 'Studio-01',
      nowMs,
      home: homeDir,
      runOrca: mismatchOrca,
      checkLocalListen: async () => ({ localhostOnly: false, summary: '*:6768 (LAN)' })
    })
    assert.equal(mismatchFleet.counts.running, 0)
    assert.equal(mismatchFleet.counts.failed, 1)
    assert.equal(mismatchFleet.bots[0]?.activeWorkers, 0)
    const randyRow = mismatchFleet.bots[0]?.items[0]?.workers[0]
    assert.equal(randyRow?.agentName, 'Randy')
    assert.equal(randyRow?.state, 'failed')
    assert.equal(randyRow?.harness, 'codex')
    assert.equal(randyRow?.model, 'gpt-5.4')
    assert.equal(randyRow?.effort, 'high')
    assert.equal(randyRow?.actualSource, 'launch-effective')
    assert.ok(randyRow?.mismatchWarning?.includes('codex/gpt-5.4'))
    assert.ok(randyRow?.mismatchWarning?.includes('antigravity/gemini-4-neon'))
    const failBar = formatFleetStatusBar(mismatchFleet)
    assert.ok(failBar.text.includes('1 failed'))
    assert.equal(failBar.tone, 'danger')

    // Clicking a desktop-pc worker opens its workspace via workspace.open.
    let openedId = ''
    const openRes = await openFleetWorkerThread({
      req: { worktreeName: 'doug-fleet-pc', environment: 'desktop-pc' },
      workspaces: [
        {
          id: 'repo::C:/ws/doug-fleet-pc',
          kind: 'worktree',
          name: 'doug-fleet-pc',
          path: 'C:/ws/doug-fleet-pc',
          branch: 'doug-fleet-pc',
          hostId: 'runtime:env-1'
        }
      ],
      openWorkspace: async (id) => {
        openedId = id
        return { opened: true }
      }
    })
    assert.equal(openRes.opened, true)
    assert.equal(openedId, 'repo::C:/ws/doug-fleet-pc')

    // Answering both bot-item and orchestration gates invokes the right Orca CLI command.
    const itemAns = await resolveFleetGate({
      req: { source: 'bot-item', itemNumber: 2, answer: 'Keep open' },
      runOrca: mockOrca
    })
    assert.equal(itemAns.resolved, true)
    assert.ok(cliCalls.some((c) => c[0] === 'bot' && c[1] === 'item' && c[2] === 'comment' && c[3] === '2'))

    const gateAns = await resolveFleetGate({
      req: { source: 'orchestration-gate', gateId: 'gate_1', answer: 'Yes' },
      runOrca: mockOrca
    })
    assert.equal(gateAns.resolved, true)
    assert.ok(cliCalls.some((c) => c[0] === 'orchestration' && c[1] === 'gate-resolve' && c[3] === 'gate_1'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('agy shim is a no-op without Agent Storage and installs cleanly when Agent Storage launcher exists', () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-agy-shim-test-'))
  try {
    const zshrc = join(tmpHome, '.zshrc')
    const initialZshrc = 'export PATH="$HOME/.local/bin:$PATH"\n'
    writeFileSync(zshrc, initialZshrc, 'utf8')
    const stockDir = join(tmpHome, '.local', 'bin')
    mkdirSync(stockDir, { recursive: true })
    const stockAgy = join(stockDir, 'agy')
    writeFileSync(stockAgy, '#!/usr/bin/env sh\necho "STOCK:$*"\n', { mode: 0o755 })

    // Without Agent Storage installed, ensureAgyShim must do NOTHING (no shim file, no shell rc edits).
    const noopRes = ensureAgyShim({ home: tmpHome, platform: 'darwin', updateUserPath: true })
    const shimPath = join(agyShimDir(tmpHome), 'agy')
    assert.equal(noopRes.installed, false)
    assert.equal(noopRes.writtenFiles.length, 0)
    assert.equal(noopRes.updatedProfiles.length, 0)
    assert.equal(existsSync(shimPath), false)
    assert.equal(readFileSync(zshrc, 'utf8'), initialZshrc)

    // Once Agent Storage launcher exists, ensureAgyShim installs the shim and updates shell PATH.
    const launcherDir = join(tmpHome, 'Library', 'Application Support', 'agent-storage', 'bin')
    mkdirSync(launcherDir, { recursive: true })
    const launcherAgy = join(launcherDir, 'agy')
    writeFileSync(
      launcherAgy,
      '#!/usr/bin/env sh\nprintf "LAUNCHER->"\nexec agy "$@"\n',
      { mode: 0o755 }
    )

    const res = ensureAgyShim({ home: tmpHome, platform: 'darwin', updateUserPath: true })
    assert.equal(res.installed, true)
    assert.ok(existsSync(shimPath))
    assert.ok(res.updatedProfiles.includes(zshrc))
    const rcContent = readFileSync(zshrc, 'utf8')
    assert.ok(rcContent.indexOf('.orca-packs/bin') > rcContent.indexOf('.local/bin'))
    // Stock ~/.local/bin/agy must remain untouched.
    assert.equal(readFileSync(stockAgy, 'utf8'), '#!/usr/bin/env sh\necho "STOCK:$*"\n')

    // Shim prefers Agent Storage launcher AND strips shim dir from PATH so it does not recurse.
    const launcherOut = execFileSync(shimPath, ['acp', '--flag'], {
      env: { ...process.env, HOME: tmpHome, PATH: `${agyShimDir(tmpHome)}:${stockDir}:/usr/bin:/bin` },
      encoding: 'utf8'
    }).trim()
    assert.equal(launcherOut, 'LAUNCHER->STOCK:acp --flag')

    // If Agent Storage launcher is later removed, existing shim falls back gracefully to stock CLI.
    rmSync(launcherAgy, { force: true })
    const fallbackOut = execFileSync(shimPath, ['hello'], {
      env: { ...process.env, HOME: tmpHome, PATH: `${agyShimDir(tmpHome)}:/usr/bin:/bin` },
      encoding: 'utf8'
    }).trim()
    assert.equal(fallbackOut, 'STOCK:hello')

    // Windows shim: no-op without launcher, installs agy.cmd + PowerShell profile when launcher exists.
    const winHome = join(tmpHome, 'win-home')
    mkdirSync(winHome, { recursive: true })
    const winNoop = ensureAgyShim({ home: winHome, platform: 'win32', env: {}, updateUserPath: true })
    assert.equal(winNoop.installed, false)
    assert.equal(existsSync(join(agyShimDir(winHome), 'agy.cmd')), false)

    const winLauncherDir = join(winHome, 'AppData', 'Local', 'agent-storage', 'bin')
    mkdirSync(winLauncherDir, { recursive: true })
    writeFileSync(join(winLauncherDir, 'agy.exe'), 'fake', 'utf8')
    const winRes = ensureAgyShim({ home: winHome, platform: 'win32', env: {}, updateUserPath: true })
    assert.equal(winRes.installed, true)
    const winCmd = readFileSync(join(agyShimDir(winHome), 'agy.cmd'), 'utf8')
    assert.ok(winCmd.includes('%LOCALAPPDATA%\\agent-storage\\bin\\agy.exe'))
    assert.ok(winCmd.includes('%LOCALAPPDATA%\\agy\\bin\\agy.exe'))
    assert.ok(winRes.updatedProfiles.some((p) => p.endsWith('Microsoft.PowerShell_profile.ps1')))

    // Shell builder guards PATH prepend with `-x "$HOME/.orca-packs/bin/agy"`.
    const cmd = buildPackLaunchCommand({
      agent: {
        slug: 'doug',
        name: 'Doug',
        description: '',
        harness: 'antigravity',
        fallbacks: [],
        skills: [],
        mcp: {},
        args: [],
        instructions: '',
        packSlug: 'demo-pack',
        packUrl: 'https://example.invalid/demo/pack.git'
      },
      launchedHarness: 'antigravity',
      originalCommand: 'agy --dangerously-skip-permissions'
    })
    assert.ok(cmd.includes('if [ -x "$HOME/.orca-packs/bin/agy" ]; then export PATH="$HOME/.orca-packs/bin:$PATH"; fi'))
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('orca-pack-bot CLI registers pending bot intent and worker applies template via shared wizard path', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-bot-intent-test-'))
  const prevEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  try {
    const packUrl = join(tmpHome, 'demo-pack')
    const packSlug = packSlugFromUrl(packUrl)
    const packDir = packUrl
    mkdirSync(join(packDir, 'bots', 'captain'), { recursive: true })
    mkdirSync(join(packDir, 'agents', 'cody'), { recursive: true })
    mkdirSync(join(packDir, 'skills', 'github-git'), { recursive: true })
    writeFileSync(join(packDir, 'skills', 'github-git', 'SKILL.md'), '---\nname: github-git\n---\nGit skill.\n')
    writeFileSync(
      join(packDir, 'agents', 'cody', 'agent.md'),
      '---\nname: Cody\nharness: antigravity\nmodel: gemini-4-neon\neffort: high\n---\nWork fast.\n'
    )
    writeFileSync(
      join(packDir, 'bots', 'captain', 'bot.md'),
      `---
name: Captain
description: Project Captain
harness: claude
model: claude-opus-5-5
effort: medium
maxParallelWorkers: 12
skills:
  - github-git
---

Captain for {{project}} ({{repoPath}}), up to {{maxParallelWorkers}} workers.

{{agentRoster}}
`
    )
    writeFileSync(join(packDir, '.orca-pack.json'), JSON.stringify({ updatePolicy: 'notify', pinnedAgents: [], pinnedBots: [], botProjectLinks: {} }, null, 2))

    mkdirSync(join(packDir, 'bots', 'navigator'), { recursive: true })
    writeFileSync(
      join(packDir, 'bots', 'navigator', 'bot.md'),
      '---\nname: Navigator\nharness: opencode\nmodel: local/demo\nskills:\n  - github-git\n---\nNavigate {{project}}.\n'
    )
    const cliInfo = ensureBotCli({ home: tmpHome, platform: process.platform })
    const cliBin = join(cliInfo.binDir, 'orca-pack-bot')
    assert.ok(existsSync(cliBin))

    // Shipwright registers pending intent via CLI before offering bot creation.
    const regOut = execFileSync(
      process.execPath,
      [
        cliBin,
        'register',
        '--bot-name',
        'Captain (alpha)',
        '--template',
        'captain',
        '--project',
        'alpha',
        '--repo-path',
        '/tmp/alpha',
        '--host',
        'Studio-01'
      ],
      { env: { ...process.env, HOME: tmpHome, ORCA_PACKS_HOME: tmpHome }, encoding: 'utf8' }
    )
    const regParsed = JSON.parse(regOut) as { ok: boolean; intent: { id: string; botName: string } }
    assert.equal(regParsed.ok, true)
    assert.equal(readPendingBotIntents(tmpHome).length, 1)

    const host = mockHost({
      settings: { packUrls: packUrl },
      results: { 'workspace.list': { workspaces: [], truncated: false } }
    })
    const worker = await mountWorker(main, { host })

    // Simulate JJ clicking "Create bot" in Orca: ~/.orca/bots/captain-alpha/bot.json appears.
    const newBotDir = join(tmpHome, '.orca', 'bots', 'captain-alpha')
    mkdirSync(newBotDir, { recursive: true })
    writeFileSync(
      join(newBotDir, 'bot.json'),
      JSON.stringify({ id: 'bot-alpha-1', name: 'Captain (alpha)', agent: 'claude' })
    )
    writeFileSync(join(newBotDir, 'SOUL.md'), 'Initial placeholder soul\n')

    // Trigger shared intent handler (same path polled by watcher & used by wizard).
    const applyRes = (await worker.request('packs.applyPendingBotIntents', {})) as { synced: boolean }
    assert.equal(applyRes.synced, true)

    // Verify template was applied cleanly.
    const soul = readFileSync(join(newBotDir, 'SOUL.md'), 'utf8')
    assert.ok(soul.includes('Captain for alpha (/tmp/alpha), up to 12 workers.'))
    assert.ok(soul.includes('`cody` (**Cody**)'))
    assert.ok(soul.includes(`<!-- orca-agent-packs:bot=captain pack=${packSlug} project=alpha -->`))
    assert.ok(existsSync(join(newBotDir, 'skills', 'github-git', 'SKILL.md')))
    assert.ok(existsSync(join(newBotDir, '.claude', 'skills', 'github-git', 'SKILL.md')))
    const claudeCfg = JSON.parse(readFileSync(join(newBotDir, '.claude', 'settings.local.json'), 'utf8'))
    assert.equal(claudeCfg.model, 'claude-opus-5-5')
    assert.equal(claudeCfg.effortLevel, 'medium')

    // Intent consumed and receipt written.
    assert.equal(readPendingBotIntents(tmpHome).length, 0)
    const results = readBotIntentResults(tmpHome)
    assert.equal(results[0]?.botFolder, 'captain-alpha')
    assert.equal(results[0]?.projectName, 'alpha')

    // Status CLI reports the newly linked bot.
    const statusOut = execFileSync(
      process.execPath,
      [cliBin, 'status', '--project', 'alpha'],
      { env: { ...process.env, HOME: tmpHome, ORCA_PACKS_HOME: tmpHome }, encoding: 'utf8' }
    )
    const statusParsed = JSON.parse(statusOut) as { ok: boolean; matchingBots: { folder: string }[] }
    assert.equal(statusParsed.ok, true)
    assert.equal(statusParsed.matchingBots[0]?.folder, 'captain-alpha')
    // A second template for the same repo must not touch its Captain, even on a wrong-agent acceptance.
    const register = (slug: string, name: string) => execFileSync(
      process.execPath,
      [cliBin, 'register', '--bot-name', name, '--template', slug, '--project', 'alpha'],
      { env: { ...process.env, HOME: tmpHome, ORCA_PACKS_HOME: tmpHome } }
    )
    register('captain', 'Other Captain')
    register('navigator', 'Navigator (alpha)')
    assert.equal(readPendingBotIntents(tmpHome).length, 2)
    await worker.request('packs.applyPendingBotIntents', {})
    await worker.request('packs.cancelPendingCaptain')
    assert.deepEqual(readPendingBotIntents(tmpHome).map((intent) => intent.templateSlug), ['navigator'])
    const nav = join(tmpHome, '.orca', 'bots', 'navigator-alpha')
    mkdirSync(nav, { recursive: true })
    const accept = (agent: string) => writeFileSync(
      join(nav, 'bot.json'), JSON.stringify({ id: 'nav-alpha', name: 'Navigator (alpha)', agent })
    )
    accept('opencode2')
    await worker.request('packs.applyPendingBotIntents', {})
    assert.equal(readPendingBotIntents(tmpHome).length, 0)
    assert.equal(readBotIntentResults(tmpHome)[0].templateSlug, 'navigator')
    assert.ok(readFileSync(join(nav, 'SOUL.md'), 'utf8').includes('Navigate alpha.'))
    assert.ok(existsSync(join(nav, '.opencode', 'skills', 'github-git', 'SKILL.md')))
    assert.ok(existsSync(join(nav, '.agents', 'skills', 'github-git', 'SKILL.md')))
    assert.equal(JSON.parse(readFileSync(join(nav, '.opencode', 'opencode.json'), 'utf8')).model, 'local/demo')
    assert.equal(readFileSync(join(newBotDir, 'SOUL.md'), 'utf8'), soul)

    // Any agent the owner picks gets the template; a model is written only when it fits that agent or was asked for.
    const acceptNew = async (slug: string, project: string, agent: string, extra: string[] = []) => {
      const name = `${slug} (${project})`
      execFileSync(process.execPath, [cliBin, 'register', '--bot-name', name, '--template', slug, '--project', project, ...extra], {
        env: { ...process.env, HOME: tmpHome, ORCA_PACKS_HOME: tmpHome }
      })
      const dir = join(tmpHome, '.orca', 'bots', `${slug}-${project}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'bot.json'), JSON.stringify({ id: `${slug}-${project}`, name, agent }))
      await worker.request('packs.applyPendingBotIntents', {})
      return dir
    }
    const claudeOnOpencode = await acceptNew('captain', 'beta', 'opencode2')
    assert.ok(readFileSync(join(claudeOnOpencode, 'SOUL.md'), 'utf8').includes('Captain for beta'))
    assert.ok(existsSync(join(claudeOnOpencode, '.opencode', 'skills', 'github-git', 'SKILL.md')))
    assert.equal(existsSync(join(claudeOnOpencode, '.opencode', 'opencode.json')), false)
    assert.equal(existsSync(join(claudeOnOpencode, '.claude', 'settings.local.json')), false)
    const overridden = await acceptNew('navigator', 'gamma', 'claude', ['--model', 'claude-sonnet-5-5'])
    assert.ok(existsSync(join(overridden, '.claude', 'skills', 'github-git', 'SKILL.md')))
    assert.equal(JSON.parse(readFileSync(join(overridden, '.claude', 'settings.local.json'), 'utf8')).model, 'claude-sonnet-5-5')
    assert.equal(readPendingBotIntents(tmpHome).length, 0)
    await worker.deactivate()
  } finally {
    process.env.HOME = prevEnv.HOME
    process.env.USERPROFILE = prevEnv.USERPROFILE
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('pack sync re-applies updated templates to existing bots only when the template changed', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-bot-resync-test-'))
  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    ORCA_AGENT_PACKS_SKIP_BOT_CLI: process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI
  }
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI = '1'
  try {
    const packDir = join(tmpHome, 'my-pack')
    mkdirSync(join(packDir, 'bots', 'captain'), { recursive: true })
    mkdirSync(join(packDir, 'skills', 'github-git'), { recursive: true })
    writeFileSync(join(packDir, 'skills', 'github-git', 'SKILL.md'), '---\nname: github-git\n---\nGit v2.\n')
    writeFileSync(
      join(packDir, 'bots', 'captain', 'bot.md'),
      '---\nname: Captain\nharness: claude\nskills:\n  - github-git\n---\n\nCaptain v2 for {{project}}.\n'
    )
    const botDir = join(tmpHome, '.orca', 'bots', 'captain-alpha')
    mkdirSync(botDir, { recursive: true })
    writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ id: 'bot-alpha', name: 'Captain (alpha)', agent: 'claude' }))
    writeFileSync(join(botDir, 'SOUL.md'), 'Captain v1.\n\n<!-- orca-agent-packs:bot=captain pack=old project=alpha -->\n')
    writeFileSync(join(botDir, 'MEMORY.md'), 'run_id=run_keep\n')
    const otherBotDir = join(tmpHome, '.orca', 'bots', 'hand-made')
    mkdirSync(otherBotDir, { recursive: true })
    writeFileSync(join(otherBotDir, 'bot.json'), JSON.stringify({ id: 'bot-hand', name: 'Hand made', agent: 'claude' }))
    writeFileSync(join(otherBotDir, 'SOUL.md'), 'Untagged soul.\n')

    const host = mockHost({
      settings: { packUrls: packDir },
      results: { 'workspace.list': { workspaces: [], truncated: false } }
    })
    const worker = await mountWorker(main, { host })
    await worker.request('packs.sync', {})

    const soul = readFileSync(join(botDir, 'SOUL.md'), 'utf8')
    assert.ok(soul.includes('Captain v2 for alpha.'))
    assert.ok(soul.includes('project=alpha -->'))
    assert.ok(readFileSync(join(botDir, 'skills', 'github-git', 'SKILL.md'), 'utf8').includes('Git v2.'))
    assert.equal(readFileSync(join(botDir, 'MEMORY.md'), 'utf8'), 'run_id=run_keep\n')
    assert.equal(readFileSync(join(otherBotDir, 'SOUL.md'), 'utf8'), 'Untagged soul.\n')

    writeFileSync(join(botDir, 'SOUL.md'), `${soul}\nlocal note\n`)
    await worker.request('packs.sync', {})
    assert.ok(readFileSync(join(botDir, 'SOUL.md'), 'utf8').includes('local note'))

    writeFileSync(join(packDir, 'skills', 'github-git', 'SKILL.md'), '---\nname: github-git\n---\nGit v3.\n')
    await worker.request('packs.sync', {})
    assert.ok(readFileSync(join(botDir, 'skills', 'github-git', 'SKILL.md'), 'utf8').includes('Git v3.'))
    await worker.deactivate()
  } finally {
    process.env.HOME = prevEnv.HOME
    process.env.USERPROFILE = prevEnv.USERPROFILE
    process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI = prevEnv.ORCA_AGENT_PACKS_SKIP_BOT_CLI
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('fresh user gets bundled starter pack, Pack Bot onboarding works, and legacy Shipwright migrates cleanly', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-onboarding-test-'))
  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    ORCA_AGENT_PACKS_SKIP_BOT_CLI: process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI
  }
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI = '1'
  try {
    // Starter pack on disk must pass validation and have zero JJ-specific hardcoding.
    const starterDir = resolveStarterPackDir()
    const starterVal = validatePackDir(starterDir)
    assert.equal(starterVal.valid, true)
    assert.equal(starterVal.agentCount, 3)
    assert.ok(starterVal.botCount >= 2)
    assert.ok(starterVal.skillCount >= 3)

    const host = mockHost({
      settings: { packUrls: '' },
      results: { 'workspace.list': { workspaces: [], truncated: false } }
    })
    const worker = await mountWorker(main, { host })

    // Fresh user with empty packUrls gets bundled starter-pack automatically + onboarding prompt.
    const initial = (await worker.request('packs.state', {})) as {
      usingStarterFallback: boolean
      packs: { slug: string; sourceKind: string; isPrimary: boolean }[]
      agents: { slug: string; model?: string }[]
      bots: { slug: string }[]
      packBotOnboarding: { installed: boolean; dismissed: boolean; pending: boolean }
    }
    assert.equal(initial.usingStarterFallback, true)
    assert.equal(initial.packs.length, 1)
    assert.equal(initial.packs[0].slug, STARTER_PACK_SLUG)
    assert.equal(initial.packs[0].sourceKind, 'starter')
    assert.equal(initial.packs[0].isPrimary, true)
    assert.ok(initial.bots.some((b) => b.slug === 'pack-bot'))
    assert.ok(initial.bots.some((b) => b.slug === 'captain'))
    assert.ok(initial.agents.every((a) => !a.model))
    assert.equal(initial.packBotOnboarding.installed, false)
    assert.equal(initial.packBotOnboarding.dismissed, false)

    // Dismissing "Not now" persists and hides the prompt.
    const afterDismiss = (await worker.request('packs.dismissPackBotOnboarding', {
      dismissed: true
    })) as { packBotOnboarding: { dismissed: boolean } }
    assert.equal(afterDismiss.packBotOnboarding.dismissed, true)

    // Coming back via "Set up Pack Bot" arms the pending intent with acceptAnyNewBot + greetOnSync.
    const setupRes = (await worker.request('packs.startPackBotSetup', {})) as {
      alreadyInstalled?: boolean
      snapshot: { packBotOnboarding: { pending: boolean; dismissed: boolean } }
    }
    assert.equal(setupRes.alreadyInstalled, false)
    assert.equal(setupRes.snapshot.packBotOnboarding.pending, true)
    assert.equal(setupRes.snapshot.packBotOnboarding.dismissed, false)
    const intents = readPendingBotIntents(tmpHome)
    assert.equal(intents.length, 1)
    assert.equal(intents[0].templateSlug, 'pack-bot')
    assert.equal(intents[0].acceptAnyNewBot, true)
    assert.equal(intents[0].greetOnSync, true)

    // Simulate user confirming once in Orca's New bot dialog.
    const newBotDir = join(tmpHome, '.orca', 'bots', 'pack-bot')
    mkdirSync(newBotDir, { recursive: true })
    writeFileSync(join(newBotDir, 'bot.json'), JSON.stringify({ id: 'bot-pb-1', name: 'Pack Bot', agent: 'claude' }))
    writeFileSync(join(newBotDir, 'SOUL.md'), 'Blank\n')

    const applyRes = (await worker.request('packs.applyPendingBotIntents', {})) as {
      synced: boolean
      snapshot: { packBotOnboarding: { installed: boolean; pending: boolean } }
    }
    assert.equal(applyRes.synced, true)
    assert.equal(applyRes.snapshot.packBotOnboarding.installed, true)
    assert.equal(applyRes.snapshot.packBotOnboarding.pending, false)
    const soul = readFileSync(join(newBotDir, 'SOUL.md'), 'utf8')
    assert.ok(soul.includes('Pack Bot'))
    assert.ok(soul.includes('<!-- orca-agent-packs:bot=pack-bot pack=starter-pack -->'))
    assert.ok(existsSync(join(newBotDir, 'skills', 'principle-prove-it-works', 'SKILL.md')))

    await worker.deactivate()

    // Legacy Shipwright bot in ~/.orca/bots/shipwright is recognized as Pack Bot installed (never re-prompts).
    rmSync(newBotDir, { recursive: true, force: true })
    const legacyDir = join(tmpHome, '.orca', 'bots', 'shipwright')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'bot.json'), JSON.stringify({ id: 'bot-sw-1', name: 'Bot Bot', agent: 'claude' }))
    writeFileSync(join(legacyDir, 'SOUL.md'), 'You are Shipwright.\n<!-- orca-agent-packs:bot=shipwright pack=old -->\n')

    const worker2 = await mountWorker(main, { host })
    const state2 = (await worker2.request('packs.state', {})) as {
      packBotOnboarding: { installed: boolean; installedBot?: { folder: string } }
    }
    assert.equal(state2.packBotOnboarding.installed, true)
    assert.equal(state2.packBotOnboarding.installedBot?.folder, 'shipwright')
    await worker2.deactivate()
  } finally {
    process.env.HOME = prevEnv.HOME
    process.env.USERPROFILE = prevEnv.USERPROFILE
    if (prevEnv.ORCA_AGENT_PACKS_SKIP_BOT_CLI === undefined) {
      delete process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI
    } else {
      process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI = prevEnv.ORCA_AGENT_PACKS_SKIP_BOT_CLI
    }
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('onboarding stays hidden when Pack Bot exists on a paired host or sticky completed flag is set', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-remote-onboarding-'))
  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    ORCA_AGENT_PACKS_BOT_LIST_JSON: process.env.ORCA_AGENT_PACKS_BOT_LIST_JSON,
    ORCA_AGENT_PACKS_SKIP_BOT_CLI: process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI
  }
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  delete process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI
  try {
    // 1. Paired host (studio-01) has Pack Bot; this machine has zero local bots.
    process.env.ORCA_AGENT_PACKS_BOT_LIST_JSON = JSON.stringify({
      ok: true,
      result: {
        bots: [
          {
            id: 'bot-pack-remote',
            name: 'Pack Bot',
            agent: 'claude',
            specialty: 'You are **Pack Bot**, an Orca bot whose only job is to set up Captains.',
            server: { name: 'studio-01', on: 'studio-01' }
          }
        ]
      }
    })
    const host = mockHost({
      settings: { packUrls: '' },
      results: { 'workspace.list': { workspaces: [], truncated: false } }
    })
    const worker = await mountWorker(main, { host })
    const snap = (await worker.request('packs.state', {})) as {
      packBotOnboarding: {
        installed: boolean
        installedBot?: { name: string; linkedHost?: string }
      }
    }
    assert.equal(snap.packBotOnboarding.installed, true)
    assert.equal(snap.packBotOnboarding.installedBot?.name, 'Pack Bot')
    assert.equal(snap.packBotOnboarding.installedBot?.linkedHost, 'studio-01')
    await worker.deactivate()

    // 2. Paired host temporarily unreachable (empty bot list): sticky completed flag persisted on host keeps onboarding hidden across restarts.
    process.env.ORCA_AGENT_PACKS_BOT_LIST_JSON = JSON.stringify({ ok: true, result: { bots: [] } })
    const workerSticky = await mountWorker(main, { host })
    const snapSticky = (await workerSticky.request('packs.state', {})) as {
      packBotOnboarding: { installed: boolean }
    }
    assert.equal(snapSticky.packBotOnboarding.installed, true)
    await workerSticky.deactivate()

    // 3. Brand-new isolated user (empty bot list, no local bots, no sticky flag) still sees onboarding prompt.
    const hostFresh = mockHost({
      settings: { packUrls: '' },
      results: { 'workspace.list': { workspaces: [], truncated: false } }
    })
    const workerFresh = await mountWorker(main, { host: hostFresh })
    const snapFresh = (await workerFresh.request('packs.state', {})) as {
      packBotOnboarding: { installed: boolean; dismissed: boolean }
    }
    assert.equal(snapFresh.packBotOnboarding.installed, false)
    assert.equal(snapFresh.packBotOnboarding.dismissed, false)
    await workerFresh.deactivate()
  } finally {
    process.env.HOME = prevEnv.HOME
    process.env.USERPROFILE = prevEnv.USERPROFILE
    if (prevEnv.ORCA_AGENT_PACKS_BOT_LIST_JSON === undefined) {
      delete process.env.ORCA_AGENT_PACKS_BOT_LIST_JSON
    } else {
      process.env.ORCA_AGENT_PACKS_BOT_LIST_JSON = prevEnv.ORCA_AGENT_PACKS_BOT_LIST_JSON
    }
    if (prevEnv.ORCA_AGENT_PACKS_SKIP_BOT_CLI === undefined) {
      delete process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI
    } else {
      process.env.ORCA_AGENT_PACKS_SKIP_BOT_CLI = prevEnv.ORCA_AGENT_PACKS_SKIP_BOT_CLI
    }
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('validates packs on add, supports local folders and scaffolding, and resolves collisions deterministically by primary pack', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-multipack-test-'))
  const prevEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  try {
    // Invalid empty folder must fail validation with clear error.
    const emptyDir = join(tmpHome, 'not-a-pack')
    mkdirSync(emptyDir, { recursive: true })
    const badVal = validatePackDir(emptyDir)
    assert.equal(badVal.valid, false)
    assert.ok(badVal.errors[0].includes('Not a valid agent pack'))

    // Invalid agent.md missing harness must fail validation.
    const brokenAgentDir = join(tmpHome, 'broken-pack')
    mkdirSync(join(brokenAgentDir, 'agents', 'bad'), { recursive: true })
    writeFileSync(join(brokenAgentDir, 'agents', 'bad', 'agent.md'), '---\nname: Bad\n---\nNo harness.\n')
    const badAgentVal = validatePackDir(brokenAgentDir)
    assert.equal(badAgentVal.valid, false)
    assert.ok(badAgentVal.errors.some((e) => e.includes('missing required frontmatter key "harness"')))

    const host = mockHost({
      settings: { packUrls: '' },
      results: { 'workspace.list': { workspaces: [], truncated: false } }
    })
    const worker = await mountWorker(main, { host })

    // Adding an invalid local folder via RPC rejects cleanly and does not pollute packUrls.
    let addErr = ''
    try {
      await worker.request('packs.addPackUrl', { url: emptyDir })
    } catch (e) {
      addErr = e instanceof Error ? e.message : String(e)
    }
    assert.ok(addErr.includes('Invalid agent pack'))

    // Scaffold a brand-new local pack via packs.createPack (set as primary alongside starter-pack).
    const customDir = join(tmpHome, 'my-custom-pack')
    const created = (await worker.request('packs.createPack', {
      name: 'My Custom Pack',
      targetDir: customDir,
      initGit: true,
      setPrimary: true
    })) as {
      dir: string
      slug: string
      gitInitialized: boolean
      snapshot: {
        packs: { slug: string; url: string; sourceKind: string; isPrimary: boolean; priority: number }[]
        agents: { slug: string; packSlug: string; overriddenPacks?: string[] }[]
        agentCollisions: { slug: string; winnerPack: string; shadowedPacks: string[] }[]
      }
    }
    assert.equal(created.dir, customDir)
    assert.equal(created.gitInitialized, true)
    assert.equal(created.snapshot.packs.length, 2)
    assert.equal(created.snapshot.packs[0].slug, 'my-custom-pack')
    assert.equal(created.snapshot.packs[0].sourceKind, 'local')
    assert.equal(created.snapshot.packs[0].isPrimary, true)
    assert.equal(created.snapshot.packs[1].slug, STARTER_PACK_SLUG)
    assert.equal(created.snapshot.packs[1].isPrimary, false)

    // Primary pack wins deterministic collision for `doug`.
    assert.deepEqual(
      [...new Set(created.snapshot.agents.map((a) => a.slug))].sort(),
      ['cody', 'danny', 'doug']
    )
    const dougAgent = created.snapshot.agents.find((a) => a.slug === 'doug')
    assert.equal(dougAgent?.packSlug, 'my-custom-pack')
    assert.deepEqual(dougAgent?.overriddenPacks, [STARTER_PACK_SLUG])
    assert.ok(created.snapshot.agentCollisions.some((c) => c.slug === 'doug' && c.winnerPack === 'my-custom-pack'))

    // Promoting starter-pack to primary flips the winner deterministically.
    const flipped = (await worker.request('packs.setPrimaryPack', {
      url: 'builtin:starter-pack'
    })) as {
      packs: { slug: string; isPrimary: boolean }[]
      agents: { slug: string; packSlug: string; overriddenPacks?: string[] }[]
    }
    assert.equal(flipped.packs[0].slug, STARTER_PACK_SLUG)
    assert.equal(flipped.packs[0].isPrimary, true)
    const flippedDoug = flipped.agents.find((a) => a.slug === 'doug')
    assert.equal(flippedDoug?.packSlug, STARTER_PACK_SLUG)
    assert.deepEqual(flippedDoug?.overriddenPacks, ['my-custom-pack'])

    // Editing an agent in a local folder pack writes directly to disk & commits.
    const saved = (await worker.request('packs.saveAgent', {
      packSlug: 'my-custom-pack',
      originalSlug: 'doug',
      slug: 'doug',
      name: 'Custom Doug',
      description: 'Edited locally',
      harness: 'claude',
      skills: ['principle-prove-it-works'],
      mcp: {},
      instructions: 'Custom local instructions.'
    })) as { pushed: boolean }
    assert.equal(saved.pushed, true)
    const editedDisk = readFileSync(join(customDir, 'agents', 'doug', 'agent.md'), 'utf8')
    assert.ok(editedDisk.includes('Custom local instructions.'))

    // Direct scaffoldNewPack refuses non-empty folder.
    let scaffoldErr = ''
    try {
      await scaffoldNewPack({ name: 'Dup', targetDir: customDir, home: tmpHome })
    } catch (e) {
      scaffoldErr = e instanceof Error ? e.message : String(e)
    }
    assert.ok(scaffoldErr.includes('not empty'))

    // Removing both packs leaves 0 packs; restoreStarterPack restores starter-pack.
    await worker.request('packs.removePackUrl', { url: customDir })
    const afterRemoveAll = (await worker.request('packs.removePackUrl', {
      url: 'builtin:starter-pack'
    })) as { packs: unknown[] }
    assert.equal(afterRemoveAll.packs.length, 0)

    const restored = (await worker.request('packs.restoreStarterPack', {})) as {
      packs: { slug: string }[]
    }
    assert.equal(restored.packs.length, 1)
    assert.equal(restored.packs[0].slug, STARTER_PACK_SLUG)

    await worker.deactivate()
  } finally {
    process.env.HOME = prevEnv.HOME
    process.env.USERPROFILE = prevEnv.USERPROFILE
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('Fleet routes remote bot reads to bot.server.name and resolves null-host links to the bot home', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-packs-remote-fleet-'))
  const nowMs = Date.now()
  const calls: string[][] = []
  try {
    const fakeRunOrca = async (args: string[]): Promise<string> => {
      calls.push(args)
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: 'bot-orca',
                name: 'Orca',
                agent: 'claude',
                server: { name: 'studio-01', on: 'studio-01' }
              },
              {
                id: 'bot-wealthye',
                name: 'WealthyE',
                agent: 'claude',
                server: { name: 'studio-01', on: 'studio-01' }
              }
            ]
          }
        })
      }
      if (args[0] === 'environment' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            environments: [{ id: 'env-studio', name: 'studio-01' }]
          }
        })
      }
      if (args[0] === 'status') {
        return JSON.stringify({
          ok: true,
          result: {
            app: { running: true, desktopWindowStatus: 'available' },
            runtime: { reachable: true }
          }
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        if (!args.includes('--environment') || !args.includes('studio-01')) {
          return JSON.stringify({ ok: false, error: { message: 'No bot named WealthyE' } })
        }
        if (args.includes('WealthyE')) {
          return JSON.stringify({
            ok: true,
            result: {
              items: [
                {
                  uid: 'item-7',
                  number: 7,
                  title: 'Competitor audit',
                  status: 'in_progress',
                  updatedAt: nowMs - 10_000,
                  createdAt: nowMs - 60_000,
                  links: [
                    {
                      kind: 'dispatch',
                      ref: 'ctx_386cc9a78a75',
                      title: 'Competitor audit',
                      state: 'working',
                      host: null,
                      startedAt: nowMs - 40_000
                    }
                  ]
                }
              ]
            }
          })
        }
        return JSON.stringify({ ok: true, result: { items: [] } })
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        if (args.includes('--environment') && args.includes('studio-01')) {
          return JSON.stringify({
            ok: true,
            result: {
              workers: [
                {
                  dispatchId: 'ctx_386cc9a78a75',
                  state: 'running',
                  liveness: 'live',
                  terminalState: 'active',
                  workspace: 'repo1::/Users/studio-01/orca/workspaces/wealth-platform/cody-competitor-audit',
                  host: 'local'
                }
              ]
            }
          })
        }
        return JSON.stringify({ ok: true, result: { workers: [] } })
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        if (!args.includes('--environment') || !args.includes('studio-01')) {
          return JSON.stringify({ ok: false, error: { message: 'Dispatch not found' } })
        }
        return JSON.stringify({
          ok: true,
          result: {
            dispatch: { id: 'ctx_386cc9a78a75', status: 'dispatched' },
            worker: {
              state: 'ready',
              worktreeId: 'repo1::/Users/studio-01/orca/workspaces/wealth-platform/cody-competitor-audit',
              startOptions: {
                agent: 'antigravity',
                launch: {
                  effective: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }
                }
              }
            },
            projection: {
              provider: { id: 'antigravity', model: 'gemini-4-neon' },
              stage: { activity: 'working' }
            }
          }
        })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (args.includes('--environment') && args.includes('studio-01')) {
          return JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'repo1::/Users/studio-01/orca/workspaces/wealth-platform/cody-competitor-audit',
                  path: '/Users/studio-01/orca/workspaces/wealth-platform/cody-competitor-audit',
                  sidebarStatus: 'working',
                  agents: [{ agentType: 'antigravity', state: 'working' }]
                }
              ]
            }
          })
        }
        return JSON.stringify({ ok: true, result: { worktrees: [] } })
      }
      if (args[0] === 'plugin' && args[1] === 'logs') {
        return JSON.stringify({
          ok: true,
          result: {
            lines: [
              { line: 'Synced pack my-pack (fb2b705): 1 agents, 2 bots, 1 skills' }
            ]
          }
        })
      }
      return JSON.stringify({ ok: true, result: {} })
    }

    const fleet = await collectFleetSnapshot({
      packs: [
        {
          slug: 'my-pack',
          url: 'https://example.com/my-pack.git',
          sourceKind: 'git',
          isPrimary: true,
          priority: 0,
          role: 'mine',
          canPush: true,
          status: 'ready',
          commitSha: 'fb2b705',
          agentCount: 1,
          botCount: 2,
          skillCount: 1,
          skills: [],
          hasLocalChanges: false,
          pendingSyncCount: 0,
          updatePolicy: 'notify',
          pinnedAgents: [],
          pinnedBots: [],
          upstreamUpdates: []
        }
      ],
      agents: [
        {
          slug: 'cody',
          name: 'Cody',
          description: 'Frontend specialist',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'high',
          fallbacks: [],
          skills: [],
          mcp: {},
          mcpServers: [],
          packSlug: 'my-pack',
          packUrl: 'https://example.com/my-pack.git',
          instructions: '',
          instructionsPreview: '',
          hasLocalChanges: false,
          pinned: false
        }
      ],
      packBots: [],
      installedBots: [],
      workspaces: [],
      summaryPopoverOpen: false,
      localHostName: 'desktop-pc',
      nowMs,
      home: tmpHome,
      runOrca: fakeRunOrca,
      checkLocalListen: async () => ({ localhostOnly: false, summary: '*:6768' })
    })

    const wealthye = fleet.bots.find((b) => b.botName === 'WealthyE')
    assert.ok(wealthye)
    assert.equal(wealthye.host, 'studio-01')
    assert.equal(wealthye.environment, 'studio-01')
    assert.equal(wealthye.activeWorkers, 1)
    assert.equal(wealthye.items.length, 1)
    assert.equal(wealthye.items[0].environment, 'studio-01')
    const cody = wealthye.items[0].workers[0]
    assert.ok(cody)
    assert.equal(cody.agentName, 'Cody')
    assert.equal(cody.state, 'running')
    assert.equal(cody.harness, 'antigravity')
    assert.equal(cody.model, 'gemini-4-neon')
    assert.equal(cody.host, 'studio-01')
    assert.equal(cody.environment, 'studio-01')

    // Linked worker on WealthyE must NOT be duplicated as an unlinked worker under Orca.
    const orcaBot = fleet.bots.find((b) => b.botName === 'Orca')
    assert.ok(orcaBot)
    assert.equal(orcaBot.items.length, 0)
    assert.equal(fleet.counts.running, 1)

    const studioHost = fleet.hosts.find((h) => h.name === 'studio-01')
    assert.equal(studioHost?.runningWorkers, 1)
    const localHost = fleet.hosts.find((h) => h.isLocal)
    assert.equal(localHost?.runningWorkers, 0)

    assert.ok(calls.some((c) => c[0] === 'bot' && c[1] === 'item' && c[2] === 'list' && c.includes('--environment') && c.includes('studio-01')))
    assert.ok(calls.some((c) => c[0] === 'orchestration' && c[1] === 'worker-list' && c.includes('--environment') && c.includes('studio-01')))
    assert.ok(calls.some((c) => c[0] === 'orchestration' && c[1] === 'worker-show' && c.includes('--environment') && c.includes('studio-01')))
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('formatWorkerChatTitle and renameWorktreeAgentChats prefix Orca worker chats with <Agent> — <task>', async () => {
  assert.equal(
    formatWorkerChatTitle('Cody', 'Competitor audit: Rethink Investing', 'cody-competitor-audit', 'cody'),
    'Cody — Competitor audit: Rethink Investing'
  )
  assert.equal(
    formatWorkerChatTitle('Cody', 'Cody — Competitor audit: Rethink Investing', 'cody-competitor-audit', 'cody'),
    null
  )
  assert.equal(
    formatWorkerChatTitle('Doug', 'doug-fix-auth', 'doug-fix-auth', 'doug'),
    'Doug — fix auth'
  )

  const renameCalls: string[][] = []
  const fakeRunOrca = async (args: string[]): Promise<string> => {
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return JSON.stringify({
        ok: true,
        result: {
          worktrees: [
            {
              worktreeId: 'repo1::/tmp/cody-demo-task',
              path: '/tmp/cody-demo-task',
              displayName: 'cody-demo-task',
              agents: [
                {
                  orcaSessionId: 'sess-123',
                  conversationName: 'Verify sidebar title',
                  displayName: 'Verify sidebar title'
                }
              ]
            }
          ]
        }
      })
    }
    if (args[0] === 'chat' && args[1] === 'rename') {
      renameCalls.push(args)
      return JSON.stringify({ ok: true })
    }
    return JSON.stringify({ ok: true })
  }

  const renamedSessions = new Set<string>()
  const first = await renameWorktreeAgentChats({
    worktreeId: 'repo1::/tmp/cody-demo-task',
    worktreePath: '/tmp/cody-demo-task',
    worktreeName: 'cody-demo-task',
    agentSlug: 'cody',
    agentName: 'Cody',
    renamedSessions,
    runOrca: fakeRunOrca
  })
  assert.equal(first.foundAnySession, true)
  assert.deepEqual(first.renamed, [{ sessionId: 'sess-123', title: 'Cody — Verify sidebar title' }])
  assert.equal(renameCalls.length, 1)
  assert.deepEqual(renameCalls[0], [
    'chat',
    'rename',
    '--session',
    'sess-123',
    '--name',
    'Cody — Verify sidebar title',
    '--json'
  ])

  // Second tick skips the already-renamed session.
  const second = await renameWorktreeAgentChats({
    worktreeId: 'repo1::/tmp/cody-demo-task',
    worktreePath: '/tmp/cody-demo-task',
    worktreeName: 'cody-demo-task',
    agentSlug: 'cody',
    agentName: 'Cody',
    renamedSessions,
    runOrca: fakeRunOrca
  })
  assert.equal(second.renamed.length, 0)
  assert.equal(renameCalls.length, 1)
})

test('pending bot project links survive failed pushes and auto-retry on next sync', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-packs-pending-link-'))
  const tmpHome = join(root, 'home')
  const remoteBare = join(root, 'remote.git')
  const packClone = join(root, 'clone')
  mkdirSync(tmpHome, { recursive: true })
  try {
    execFileSync('git', ['init', '--bare', remoteBare], { stdio: 'ignore' })
    execFileSync('git', ['clone', remoteBare, packClone], { stdio: 'ignore' })
    execFileSync('git', ['-C', packClone, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
    execFileSync('git', ['-C', packClone, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
    writeFileSync(
      join(packClone, '.orca-pack.json'),
      JSON.stringify({ updatePolicy: 'notify', pinnedAgents: [], pinnedBots: [], botProjectLinks: {} }, null, 2) + '\n'
    )
    execFileSync('git', ['-C', packClone, 'add', '.orca-pack.json'], { stdio: 'ignore' })
    execFileSync('git', ['-C', packClone, 'commit', '-m', 'init'], { stdio: 'ignore' })
    execFileSync('git', ['-C', packClone, 'push', '-u', 'origin', 'HEAD'], { stdio: 'ignore' })

    queuePendingBotProjectLink(
      'test-pack',
      'captain-wealthye',
      {
        projectName: 'WealthyE',
        repoPath: '/tmp/wealth-platform',
        host: 'Studio-01',
        botName: 'WealthyE',
        templateSlug: 'captain'
      },
      tmpHome
    )
    assert.ok(readPackMeta(packClone, 'test-pack', tmpHome).botProjectLinks?.['captain-wealthye'])
    assert.ok(readPendingBotProjectLinks('test-pack', tmpHome)['captain-wealthye'])

    const retry = await retryPendingBotProjectLinks({
      packDir: packClone,
      packSlug: 'test-pack',
      packUrl: remoteBare,
      home: tmpHome
    })
    assert.equal(retry.retried, true)
    assert.equal(retry.pushed, true)
    assert.deepEqual(retry.folders, ['captain-wealthye'])
    assert.equal(Object.keys(readPendingBotProjectLinks('test-pack', tmpHome)).length, 0)

    const diskMeta = JSON.parse(readFileSync(join(packClone, '.orca-pack.json'), 'utf8'))
    assert.equal(diskMeta.botProjectLinks['captain-wealthye'].projectName, 'WealthyE')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Fleet merges sparse server_record with execution host worker-show and never emits configured unknown', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-fleet-actuals-'))
  const nowMs = Date.now()
  try {
    const fakeRunOrca = async (args: string[]): Promise<string> => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: { bots: [{ id: 'bot-orca', name: 'Orca', agent: 'claude' }] }
        })
      }
      if (args[0] === 'environment' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: { environments: [{ id: 'env-dev', name: 'dev-box' }] }
        })
      }
      if (args[0] === 'status') {
        return JSON.stringify({
          ok: true,
          result: { app: { running: true, desktopWindowStatus: 'available' }, runtime: { reachable: true } }
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            items: [
              {
                uid: 'item-6',
                number: 6,
                title: 'dev-box proof worker',
                status: 'done',
                updatedAt: nowMs - 5000,
                createdAt: nowMs - 10_000,
                closedAt: nowMs - 1000,
                links: [
                  {
                    kind: 'dispatch',
                    ref: 'ctx_devbox_6',
                    title: 'Proof check',
                    state: 'completed',
                    host: null,
                    startedAt: nowMs - 9000,
                    settledAt: nowMs - 2000
                  },
                  {
                    kind: 'dispatch',
                    ref: 'ctx_generic_harness',
                    title: 'Generic worker',
                    state: 'completed',
                    host: null,
                    startedAt: nowMs - 8000,
                    settledAt: nowMs - 2000
                  },
                  {
                    kind: 'dispatch',
                    ref: 'ctx_unreachable_3rd_hop',
                    title: 'Unreachable worker',
                    state: 'completed',
                    host: 'offline-box',
                    startedAt: nowMs - 7000,
                    settledAt: nowMs - 2000
                  }
                ]
              }
            ]
          }
        })
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        const dispatchId = args[args.indexOf('--dispatch') + 1]
        const envIdx = args.indexOf('--environment')
        const envName = envIdx >= 0 ? args[envIdx + 1] : 'local'
        if (dispatchId === 'ctx_devbox_6' && envName === 'local') {
          return JSON.stringify({
            ok: true,
            result: {
              dispatch: { id: 'ctx_devbox_6', status: 'completed' },
              worker: { state: 'succeeded', stage: 'server_record', worktreeId: null },
              projection: null,
              server: { name: 'dev-box' }
            }
          })
        }
        if (dispatchId === 'ctx_devbox_6' && envName === 'dev-box') {
          return JSON.stringify({
            ok: true,
            result: {
              dispatch: { id: 'ctx_devbox_6', status: 'completed' },
              worker: {
                state: 'succeeded',
                worktreeId: 'repo::/home/u/orca/workspaces/orca-agent-packs/proof-devbox-fleet',
                startOptions: {
                  name: 'proof-devbox-fleet',
                  agent: 'claude',
                  launch: { effective: { agent: 'claude', model: 'claude-haiku-5-5', effort: null } }
                }
              }
            }
          })
        }
        if (dispatchId === 'ctx_generic_harness') {
          return JSON.stringify({
            ok: true,
            result: {
              dispatch: { id: 'ctx_generic_harness', status: 'completed' },
              worker: { state: 'succeeded', startOptions: { name: 'misc-task', agent: 'codex' } }
            }
          })
        }
        if (dispatchId === 'ctx_unreachable_3rd_hop' && envName === 'local') {
          return JSON.stringify({
            ok: true,
            result: {
              dispatch: { id: 'ctx_unreachable_3rd_hop', status: 'completed' },
              worker: { state: 'succeeded', stage: 'server_record', worktreeId: null },
              projection: null
            }
          })
        }
        return JSON.stringify({ ok: false, error: { message: 'unreachable' } })
      }
      return JSON.stringify({ ok: true, result: { workers: [], worktrees: [], lines: [] } })
    }

    const fleet = await collectFleetSnapshot({
      packs: [],
      agents: [],
      packBots: [],
      installedBots: [],
      workspaces: [],
      summaryPopoverOpen: false,
      localHostName: 'Studio-01',
      nowMs,
      home: tmpHome,
      runOrca: fakeRunOrca,
      checkLocalListen: async () => ({ localhostOnly: false, summary: '*:6768' })
    })
    const workers = fleet.bots[0]?.items[0]?.workers ?? []
    const devboxW = workers.find((w) => w.dispatchId === 'ctx_devbox_6')
    assert.equal(devboxW?.harness, 'claude')
    assert.equal(devboxW?.model, 'claude-haiku-5-5')
    assert.equal(devboxW?.actualSource, 'launch-effective')
    assert.equal(devboxW?.worktreeName, 'proof-devbox-fleet')

    const genericW = workers.find((w) => w.dispatchId === 'ctx_generic_harness')
    assert.equal(genericW?.harness, 'codex')
    assert.equal(genericW?.model, undefined)
    assert.equal(genericW?.actualSource, 'launch-effective')

    const thirdHopW = workers.find((w) => w.dispatchId === 'ctx_unreachable_3rd_hop')
    assert.equal(thirdHopW?.harness, undefined)
    assert.equal(thirdHopW?.model, undefined)
    assert.equal(thirdHopW?.actualSource, undefined)
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('Fleet deduplicates repeated dispatches of the same worker, caps history at 5, and excludes closed failures from active Failed count', async () => {
  const deduped = dedupeWorkerRows([
    {
      id: 'ctx_1',
      dispatchId: 'ctx_1',
      agentSlug: 'cody',
      agentName: 'Cody',
      worktreeName: 'cody-fleet-proof',
      workspaceId: 'repo::/ws/cody-fleet-proof',
      host: 'Studio-01',
      environment: 'local',
      state: 'done',
      settledAt: 1000
    },
    {
      id: 'ctx_2',
      dispatchId: 'ctx_2',
      agentSlug: 'cody',
      agentName: 'Cody',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      worktreeName: 'cody-fleet-proof',
      workspaceId: 'repo::/ws/cody-fleet-proof',
      host: 'Studio-01',
      environment: 'local',
      state: 'running',
      startedAt: 2000
    },
    {
      id: 'ctx_3',
      dispatchId: 'ctx_3',
      agentSlug: 'cody',
      agentName: 'Cody',
      worktreeName: 'cody-fleet-proof',
      workspaceId: 'repo::/ws/cody-fleet-proof',
      host: 'Studio-01',
      environment: 'local',
      state: 'done',
      settledAt: 1500
    }
  ])
  assert.equal(deduped.length, 1)
  assert.equal(deduped[0].dispatchId, 'ctx_2')
  assert.equal(deduped[0].state, 'running')
  assert.equal(deduped[0].dispatchCount, 3)

  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-fleet-overview-'))
  const nowMs = Date.now()
  try {
    const historyItems = Array.from({ length: 7 }, (_, i) => ({
      uid: `done-${i}`,
      number: i + 1,
      title: `Done item ${i + 1}`,
      status: 'done',
      updatedAt: nowMs - (7 - i) * 1000,
      createdAt: nowMs - 20_000,
      closedAt: nowMs - (7 - i) * 1000,
      links:
        i === 0
          ? [
              {
                kind: 'dispatch',
                ref: 'ctx_old_fail',
                title: 'Old failed proof',
                state: 'failed',
                host: null,
                startedAt: nowMs - 19_000,
                settledAt: nowMs - 18_000
              }
            ]
          : []
    }))
    const fakeRunOrca = async (args: string[]): Promise<string> => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: 'bot-1',
                name: 'Orca',
                agent: 'claude',
                specialty: 'Project Captain for `orca-agent-packs` (/repo).',
                server: { name: 'studio-01', on: 'studio-01' }
              }
            ]
          }
        })
      }
      if (args[0] === 'environment' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { environments: [{ id: 'e1', name: 'studio-01' }] } })
      }
      if (args[0] === 'status') {
        return JSON.stringify({ ok: true, result: { app: { running: true, desktopWindowStatus: 'available' }, runtime: { reachable: true } } })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return JSON.stringify({ ok: true, result: { items: historyItems } })
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return JSON.stringify({
          ok: true,
          result: {
            workers: [
              {
                dispatchId: 'ctx_orphaned_retained',
                state: 'succeeded',
                liveness: 'exited',
                terminalState: 'retained',
                workspace: 'repo::/ws/deleted-proof-worktree',
                host: 'local'
              }
            ]
          }
        })
      }
      return JSON.stringify({ ok: true, result: { workers: [], worktrees: [], lines: [] } })
    }
    const fleet = await collectFleetSnapshot({
      packs: [],
      agents: [],
      packBots: [],
      installedBots: [],
      workspaces: [],
      summaryPopoverOpen: false,
      localHostName: 'desktop-pc',
      nowMs,
      home: tmpHome,
      runOrca: fakeRunOrca,
      checkLocalListen: async () => ({ localhostOnly: false, summary: '*:6768' })
    })
    assert.equal(fleet.bots[0]?.projectName, 'orca-agent-packs')
    assert.equal(fleet.bots[0]?.items.length, 5)
    assert.equal(fleet.counts.failed, 0)
    assert.equal(fleet.bots[0]?.counts?.failed, 0)
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('backs up pack bots to paired machines, takes over on a peer, and pauses the old primary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-bot-backup-'))
  try {
    type Machine = {
      name: string
      runtimeId: string
      home: string
      logs: string[]
      peers: Machine[]
      edits: string[][]
      service: ReturnType<typeof createBackupService>
      intents: { botName: string; restoreBackupKey: string }[]
    }
    const ok = (result: unknown): OrcaJsonResult => {
      const json = { ok: true, result } as Record<string, unknown>
      return { ok: true, json, raw: JSON.stringify(json) }
    }
    const makeMachine = (name: string, runtimeId: string): Machine => {
      const home = join(root, name)
      mkdirSync(join(home, '.orca', 'bots'), { recursive: true })
      const machine = { name, runtimeId, home, logs: [], peers: [], edits: [], intents: [] } as unknown as Machine
      const run = async (args: string[]): Promise<OrcaJsonResult> => {
        const envIdx = args.indexOf('--environment')
        if (envIdx !== -1) {
          const peer = machine.peers.find((p) => p.name === args[envIdx + 1])
          if (!peer) return { ok: false, json: null, raw: '' }
          const cmd = args.slice(0, 2).join(' ')
          if (cmd === 'plugin list') return ok({ plugins: [{ pluginKey: 'local.agent-packs', status: 'running' }] })
          if (cmd === 'worktree list') return ok({ worktrees: [{ id: 'repo::~', displayName: '~' }] })
          if (cmd === 'terminal create') return ok({ terminal: { handle: `term_${peer.name}` } })
          if (cmd === 'terminal close') return ok({ closed: true })
          if (cmd === 'plugin logs') return ok({ lines: peer.logs.map((line) => ({ line })) })
          if (cmd === 'terminal send') {
            const handled = peer.service.handleTerminalSend(args[args.indexOf('--text') + 1])
            if (!handled) return ok({ send: { accepted: true } })
            const json = { ok: false, error: { code: 'denied_by_plugin', data: { reason: handled.deny } } }
            return { ok: false, json, raw: JSON.stringify(json) }
          }
          return { ok: false, json: null, raw: '' }
        }
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'status --json') return ok({ runtime: { runtimeId: machine.runtimeId } })
        if (cmd === 'host name') return ok({ machineName: machine.name })
        if (cmd === 'environment list') {
          return ok({ environments: machine.peers.map((p) => ({ id: p.runtimeId, name: p.name, runtimeId: p.runtimeId })) })
        }
        if (cmd === 'automations list') {
          return ok({
            automations: [
              { id: `auto-${machine.name}`, name: 'Captain watchdog sweep', prompt: 'Sweep demo', rrule: '0 */2 * * *', enabled: true, bot: { botId: `bot-${machine.name}` } }
            ]
          })
        }
        if (cmd === 'automations edit') {
          machine.edits.push(args)
          return ok({})
        }
        if (cmd === 'bot item') {
          return ok({ items: [{ number: 3, title: 'Ship login', status: 'in-progress', links: [{ kind: 'url', ref: 'https://example.invalid/pr/1' }] }, { number: 1, title: 'Old', status: 'done', links: [] }] })
        }
        if (cmd === 'bot chats') return ok({ chats: [{ title: 'Home', home: true, lastActivityAt: 1, lastAsked: 'status?' }] })
        if (cmd === 'bot tools') return ok({ own: [{ name: 'docs', url: 'https://mcp.example.invalid', env: { TOKEN: 'secret' } }] })
        return ok({})
      }
      machine.service = createBackupService({
        home,
        runJson: run,
        log: (line) => machine.logs.push(line),
        notify: () => undefined,
        publish: () => undefined,
        listInstalledBots: () => listInstalledOrcaBots(home),
        registerRestoreIntent: (intent) => machine.intents.push(intent),
        remoteClaimPollMs: 5
      })
      return machine
    }
    const writeBot = (machine: Machine, extra: Record<string, string>) => {
      const dir = join(machine.home, '.orca', 'bots', 'captain-demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'bot.json'), JSON.stringify({ id: `bot-${machine.name}`, name: 'Captain (demo)', agent: 'claude' }))
      for (const [rel, text] of Object.entries(extra)) {
        mkdirSync(join(dir, rel, '..'), { recursive: true })
        writeFileSync(join(dir, rel), text)
      }
      return dir
    }

    const studio = makeMachine('studio', 'rt-studio-0001')
    const devBox = makeMachine('devbox', 'rt-devbox-0002')
    const lonely = makeMachine('lonely', 'rt-lonely-0003')
    studio.peers = [devBox]

    // Single machine with zero paired environments stays a no-op.
    writeBot(lonely, { 'SOUL.md': 'Captain.\n<!-- orca-agent-packs:bot=captain pack=demo project=demo -->\n' })
    await lonely.service.runBackupCycle()
    assert.equal(existsSync(botBackupsRoot(lonely.home)), false)

    const studioBotDir = writeBot(studio, {
      'SOUL.md': 'Captain for demo.\n<!-- orca-agent-packs:bot=captain pack=demo project=demo -->\n',
      'MEMORY.md': '# Memory\n- 2026-12-01 | project=demo | run_id=run_abc123 (Captain durable Run)\n- 2026-12-02 prefers squash merges\n',
      'memory/decisions.md': 'Use Postgres.\n',
      'skills/principle-prove-it-works/SKILL.md': 'verify\n',
      '.env': 'TOKEN=secret\n',
      'AGENTS.md': 'generated\n'
    })
    await devBox.service.resolveIdentity()
    await studio.service.runBackupCycle()

    const botKey = 'bot-studio'
    const onPeer = readStoredSnapshot(botKey, devBox.home)
    assert.ok(onPeer, 'backup replicated to paired machine')
    assert.equal(onPeer!.owner.name, 'studio')
    assert.equal(onPeer!.epoch, 1)
    assert.ok(onPeer!.files['MEMORY.md'].data.includes('prefers squash merges'))
    assert.equal(onPeer!.files['MEMORY.md'].data.includes('run_id=run_'), false)
    assert.ok(onPeer!.files['memory/decisions.md'])
    assert.ok(onPeer!.files['skills/principle-prove-it-works/SKILL.md'])
    assert.equal(onPeer!.files['.env'], undefined)
    assert.equal(onPeer!.files['AGENTS.md'], undefined)
    assert.deepEqual(onPeer!.openItems.map((i) => i.title), ['Ship login'])
    assert.deepEqual(onPeer!.tools, [{ name: 'docs', url: 'https://mcp.example.invalid', envKeys: ['TOKEN'] }])
    assert.equal(onPeer!.automations[0]?.name, 'Captain watchdog sweep')
    assert.equal(devBox.service.state().entries[0]?.role, 'standby')
    assert.equal(devBox.edits.length, 0)

    // Studio dies; take the bot over on dev-box (no bot there yet → needs one New bot click).
    const outcome = await devBox.service.takeover('Captain (demo)')
    assert.equal(outcome.needsUiCreation, true)
    assert.equal(devBox.intents[0]?.restoreBackupKey, botKey)
    const devBotDir = writeBot(devBox, { 'SOUL.md': 'Fresh bot\n' })
    const created = listInstalledOrcaBots(devBox.home)[0]
    const restored = await devBox.service.applyRestoreIntent(
      { id: 'i1', botName: 'Captain (demo)', templateSlug: 'captain', host: 'devbox', restoreBackupKey: botKey, createdAt: Date.now() },
      created
    )
    assert.equal(restored, true)
    assert.ok(readFileSync(join(devBotDir, 'MEMORY.md'), 'utf8').includes('prefers squash merges'))
    assert.ok(readFileSync(join(devBotDir, 'SOUL.md'), 'utf8').includes('Captain for demo.'))
    assert.ok(existsSync(join(devBotDir, 'skills', 'principle-prove-it-works', 'SKILL.md')))
    assert.deepEqual(readBotLineage(devBotDir), { botKey, epoch: 2 })
    assert.equal(readOwnership(devBox.home)[botKey]?.owner.name, 'devbox')
    assert.equal(devBox.service.state().entries[0]?.role, 'primary')

    // Studio comes back: it learns the takeover, pauses its copy, and never overwrites the newer backup.
    await studio.service.runBackupCycle()
    assert.equal(readOwnership(studio.home)[botKey]?.epoch, 2)
    assert.ok(readFileSync(join(studioBotDir, 'SOUL.md'), 'utf8').includes('STANDBY'))
    assert.ok(studio.edits.some((a) => a.includes('auto-studio') && a.includes('--disabled')))
    assert.equal(studio.service.state().entries[0]?.role, 'paused')
    assert.equal(listInstalledOrcaBots(studio.home)[0]?.syncedBotSlug, 'captain', 'standby note keeps the pack sync tag readable')
    assert.equal(readStoredSnapshot(botKey, devBox.home)?.owner.name, 'devbox')
    assert.equal(readStoredSnapshot(botKey, studio.home)?.owner.name, 'devbox')

    // Taking it back on studio restores into the paused copy and clears the standby note.
    const back = await studio.service.takeover(botKey)
    assert.equal(back.restored, true)
    assert.equal(readFileSync(join(studioBotDir, 'SOUL.md'), 'utf8').includes('STANDBY'), false)
    assert.deepEqual(readBotLineage(studioBotDir), { botKey, epoch: 3 })
    await studio.service.runBackupCycle()
    assert.equal(readOwnership(devBox.home)[botKey]?.epoch, 3)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(devBox.edits.some((a) => a.includes('auto-devbox') && a.includes('--disabled')))
    assert.ok(readFileSync(join(devBotDir, 'SOUL.md'), 'utf8').includes('STANDBY'))

    // From studio's panel, move the running bot to devbox: devbox restores its paused copy and studio pauses at once.
    assert.deepEqual(studio.service.state().entries[0]?.takeoverTargets, [{ machine: 'devbox', here: false }])
    assert.deepEqual(devBox.service.state().entries[0]?.takeoverTargets, [{ machine: 'devbox', here: true }])
    const moved = await studio.service.takeoverOn(botKey, 'devbox')
    assert.equal(moved.restored, true)
    assert.equal(readOwnership(studio.home)[botKey]?.owner.name, 'devbox')
    assert.equal(readOwnership(studio.home)[botKey]?.epoch, 4)
    assert.deepEqual(readBotLineage(devBotDir), { botKey, epoch: 4 })
    assert.equal(readFileSync(join(devBotDir, 'SOUL.md'), 'utf8').includes('STANDBY'), false)
    assert.ok(readFileSync(join(studioBotDir, 'SOUL.md'), 'utf8').includes('STANDBY'))
    assert.equal(studio.service.state().entries[0]?.role, 'paused')
    await assert.rejects(studio.service.takeoverOn(botKey, 'nowhere'), /not a paired machine/)

    // Orca restarts with a new runtime id: studio's own claim stays its own and never pauses it.
    assert.equal((await studio.service.takeover(botKey)).restored, true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const restarted = makeMachine('studio', 'rt-reboot-9999')
    restarted.peers = [devBox]
    await restarted.service.runBackupCycle()
    assert.equal(readFileSync(join(studioBotDir, 'SOUL.md'), 'utf8').includes('STANDBY'), false)
    assert.equal(readOwnership(studio.home)[botKey]?.owner.runtimeId, 'rt-reboot-9999')
    assert.equal(restarted.service.state().entries[0]?.role, 'primary')
    assert.equal(restarted.logs.some((line) => line.startsWith('Paused')), false)
    assert.equal(readStoredSnapshot(botKey, devBox.home)?.owner.runtimeId, 'rt-reboot-9999')

    // Concurrent takeovers at the same epoch resolve to the same winner on every machine.
    const a = { runtimeId: 'rt-aaaa', name: 'a' }
    const z = { runtimeId: 'rt-zzzz', name: 'z' }
    const tieHome = join(root, 'tie')
    assert.equal(applyOwnershipClaim({ botKey: 'k', epoch: 4, owner: a, botName: 'B' }, tieHome), true)
    assert.equal(applyOwnershipClaim({ botKey: 'k', epoch: 4, owner: z, botName: 'B' }, tieHome), true)
    assert.equal(applyOwnershipClaim({ botKey: 'k', epoch: 4, owner: a, botName: 'B' }, tieHome), false)
    assert.equal(readOwnership(tieHome).k?.owner.runtimeId, 'rt-zzzz')

    // hello pages by offset and never skips entries when a page cannot hold many.
    const pageHome = join(root, 'paging')
    const many: Record<string, { epoch: number; owner: typeof a; botName: string; updatedAt: number }> = {}
    for (let i = 0; i < 23; i++) many[`bot-${String(i).padStart(2, '0')}-${'x'.repeat(30)}`] = { epoch: 1, owner: a, botName: `B${i}`, updatedAt: 1 }
    writeOwnership(many, pageHome)
    const seen: string[] = []
    let offset: number | undefined = 0
    while (offset !== undefined) {
      const reply = handleRelayMessage({ op: 'hello', from: a, offset }, { me: { runtimeId: 'r'.repeat(36), name: 'n'.repeat(40) }, home: pageHome, log: () => undefined })
      seen.push(...(reply.claims ?? []).map((c) => c[0]))
      offset = reply.next
    }
    assert.equal(new Set(seen).size, 23)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
