import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentFallbackSpec, BotAutomationSpec, McpServerSpec } from '../src/protocol'
import { openAndMergeProtectedBranchPr } from './github-api'
import {
  loadPackFromDir,
  parseAgentMarkdown,
  parseBotMarkdown,
  slugify,
  type LoadedPack,
  type PackAgent,
  type PackBot
} from './pack-parser'
import { detectPackSourceKind, localPacksBaseDir } from './pack-sync'
import { isStarterPackUrl } from './starter-pack'

const execFileAsync = promisify(execFile)

export interface AgentDraftInput {
  slug: string
  name: string
  description: string
  harness: string
  model?: string
  effort?: string
  fallbacks?: AgentFallbackSpec[]
  skills: string[]
  mcp: Record<string, McpServerSpec>
  args?: string[]
  instructions: string
}

export interface SaveAgentResult {
  slug: string
  pushed: boolean
  viaPr?: boolean
  prUrl?: string
  commitSha?: string
  hasLocalChanges: boolean
  message: string
}

function yamlQuote(value: string): string {
  return JSON.stringify(value)
}

export function serializeAgentMarkdown(input: AgentDraftInput): string {
  const lines: string[] = ['---']
  lines.push(`name: ${yamlQuote(input.name.trim() || input.slug)}`)
  if (input.description.trim()) {
    lines.push(`description: ${yamlQuote(input.description.trim())}`)
  }
  lines.push(`harness: ${input.harness.trim()}`)
  if (input.model?.trim()) {
    lines.push(`model: ${yamlQuote(input.model.trim())}`)
  }
  if (input.effort?.trim()) {
    lines.push(`effort: ${input.effort.trim()}`)
  }
  if (input.fallbacks && input.fallbacks.length > 0) {
    lines.push('fallbacks:')
    for (const fb of input.fallbacks) {
      lines.push(`  - harness: ${fb.harness}`)
      if (fb.model) lines.push(`    model: ${yamlQuote(fb.model)}`)
      if (fb.effort) lines.push(`    effort: ${fb.effort}`)
    }
  }
  if (input.skills.length > 0) {
    lines.push('skills:')
    for (const skill of input.skills) {
      lines.push(`  - ${skill}`)
    }
  }
  const mcpEntries = Object.entries(input.mcp)
  if (mcpEntries.length > 0) {
    lines.push('mcp:')
    for (const [name, spec] of mcpEntries) {
      lines.push(`  ${name}:`)
      if (spec.command) lines.push(`    command: ${yamlQuote(spec.command)}`)
      if (spec.args && spec.args.length > 0) {
        lines.push(`    args: ${JSON.stringify(spec.args)}`)
      }
      if (spec.env && Object.keys(spec.env).length > 0) {
        lines.push('    env:')
        for (const [k, v] of Object.entries(spec.env)) {
          lines.push(`      ${k}: ${yamlQuote(v)}`)
        }
      }
      if (spec.url) lines.push(`    url: ${yamlQuote(spec.url)}`)
      if (spec.headers && Object.keys(spec.headers).length > 0) {
        lines.push('    headers:')
        for (const [k, v] of Object.entries(spec.headers)) {
          lines.push(`      ${k}: ${yamlQuote(v)}`)
        }
      }
    }
  }
  if (input.args && input.args.length > 0) {
    lines.push(`args: ${JSON.stringify(input.args)}`)
  }
  lines.push('---', '')
  const body = input.instructions.trim()
  if (body) {
    lines.push(body, '')
  }
  return lines.join('\n')
}

export interface BotDraftInput {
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

export function serializeBotMarkdown(input: BotDraftInput): string {
  const lines: string[] = ['---']
  lines.push(`name: ${yamlQuote(input.name.trim() || input.slug)}`)
  if (input.description.trim()) {
    lines.push(`description: ${yamlQuote(input.description.trim())}`)
  }
  lines.push(`harness: ${input.harness.trim() || 'claude'}`)
  if (input.model?.trim()) {
    lines.push(`model: ${yamlQuote(input.model.trim())}`)
  }
  if (input.effort?.trim()) {
    lines.push(`effort: ${input.effort.trim()}`)
  }
  if (typeof input.maxParallelWorkers === 'number' && input.maxParallelWorkers > 0) {
    lines.push(`maxParallelWorkers: ${Math.floor(input.maxParallelWorkers)}`)
  }
  if (input.skills.length > 0) {
    lines.push('skills:')
    for (const skill of input.skills) {
      lines.push(`  - ${skill}`)
    }
  }
  if (input.automations.length > 0) {
    lines.push('automations:')
    for (const auto of input.automations) {
      lines.push(`  - name: ${yamlQuote(auto.name)}`)
      lines.push(`    schedule: ${yamlQuote(auto.schedule)}`)
      lines.push(`    prompt: ${yamlQuote(auto.prompt)}`)
      if (typeof auto.enabled === 'boolean') {
        lines.push(`    enabled: ${auto.enabled}`)
      }
    }
  }
  lines.push('---', '')
  const body = input.soul.trim()
  if (body) {
    lines.push(body, '')
  }
  return lines.join('\n')
}

export interface SkillDraftInput {
  slug: string
  name?: string
  description?: string
  content: string
}

export function serializeSkillMarkdown(input: SkillDraftInput): string {
  const trimmed = input.content.trim()
  if (trimmed.startsWith('---')) {
    return `${trimmed}\n`
  }
  const lines: string[] = ['---', `name: ${input.slug}`]
  if (input.description?.trim()) {
    lines.push(`description: ${yamlQuote(input.description.trim())}`)
  }
  lines.push('---', '')
  if (trimmed) {
    lines.push(trimmed, '')
  }
  return lines.join('\n')
}

export function overridesPackRoot(packSlug: string, home = homedir()): string {
  return join(localPacksBaseDir(home), '.overrides', packSlug)
}

export function overridesPackAgentsDir(packSlug: string, home = homedir()): string {
  return join(overridesPackRoot(packSlug, home), 'agents')
}

export function overridesPackBotsDir(packSlug: string, home = homedir()): string {
  return join(overridesPackRoot(packSlug, home), 'bots')
}

export function overridesPackSkillsDir(packSlug: string, home = homedir()): string {
  return join(overridesPackRoot(packSlug, home), 'skills')
}

export function overrideAgentFilePath(packSlug: string, agentSlug: string, home = homedir()): string {
  return join(overridesPackAgentsDir(packSlug, home), agentSlug, 'agent.md')
}

export function overrideBotFilePath(packSlug: string, botSlug: string, home = homedir()): string {
  return join(overridesPackBotsDir(packSlug, home), botSlug, 'bot.md')
}

export function overrideSkillFilePath(packSlug: string, skillSlug: string, home = homedir()): string {
  return join(overridesPackSkillsDir(packSlug, home), skillSlug, 'SKILL.md')
}

export function writeLocalAgentOverride(
  packSlug: string,
  agentSlug: string,
  markdown: string,
  home = homedir()
): string {
  const filePath = overrideAgentFilePath(packSlug, agentSlug, home)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, markdown, 'utf8')
  return filePath
}

export function writeLocalBotOverride(
  packSlug: string,
  botSlug: string,
  markdown: string,
  home = homedir()
): string {
  const filePath = overrideBotFilePath(packSlug, botSlug, home)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, markdown, 'utf8')
  return filePath
}

export function writeLocalSkillOverride(
  packSlug: string,
  skillSlug: string,
  markdown: string,
  home = homedir()
): string {
  const filePath = overrideSkillFilePath(packSlug, skillSlug, home)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, markdown, 'utf8')
  return filePath
}

export function removeLocalAgentOverride(
  packSlug: string,
  agentSlug: string,
  home = homedir()
): boolean {
  const dir = join(overridesPackAgentsDir(packSlug, home), agentSlug)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  return true
}

export function removeLocalBotOverride(
  packSlug: string,
  botSlug: string,
  home = homedir()
): boolean {
  const dir = join(overridesPackBotsDir(packSlug, home), botSlug)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  return true
}

export function removeLocalSkillOverride(
  packSlug: string,
  skillSlug: string,
  home = homedir()
): boolean {
  const dir = join(overridesPackSkillsDir(packSlug, home), skillSlug)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  return true
}

export interface PendingOverrideFile {
  kind: 'agent' | 'bot' | 'skill'
  slug: string
  relPath: string
  absOverridePath: string
  label: string
}

export function listPendingOverrides(packSlug: string, home = homedir()): PendingOverrideFile[] {
  const items: PendingOverrideFile[] = []
  const agentsDir = overridesPackAgentsDir(packSlug, home)
  if (existsSync(agentsDir)) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const p = join(agentsDir, entry.name, 'agent.md')
      if (existsSync(p)) {
        items.push({
          kind: 'agent',
          slug: entry.name,
          relPath: `agents/${entry.name}/agent.md`,
          absOverridePath: p,
          label: `agent:${entry.name}`
        })
      }
    }
  }
  const botsDir = overridesPackBotsDir(packSlug, home)
  if (existsSync(botsDir)) {
    for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const p = join(botsDir, entry.name, 'bot.md')
      if (existsSync(p)) {
        items.push({
          kind: 'bot',
          slug: entry.name,
          relPath: `bots/${entry.name}/bot.md`,
          absOverridePath: p,
          label: `bot:${entry.name}`
        })
      }
    }
  }
  const skillsDir = overridesPackSkillsDir(packSlug, home)
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const p = join(skillsDir, entry.name, 'SKILL.md')
      if (existsSync(p)) {
        items.push({
          kind: 'skill',
          slug: entry.name,
          relPath: `skills/${entry.name}/SKILL.md`,
          absOverridePath: p,
          label: `skill:${entry.name}`
        })
      }
    }
  }
  return items.sort((a, b) => a.label.localeCompare(b.label))
}

export function loadPackWithOverrides(
  packDir: string,
  packSlug: string,
  packUrl: string,
  home = homedir()
): LoadedPack {
  const base = loadPackFromDir(packDir, packSlug, packUrl)
  const overridesDir = overridesPackAgentsDir(packSlug, home)
  const botOverridesDir = overridesPackBotsDir(packSlug, home)
  const skillOverridesDir = overridesPackSkillsDir(packSlug, home)
  const bySlug = new Map<string, PackAgent>(base.agents.map((a) => [a.slug, a]))
  const botsBySlug = new Map<string, PackBot>(base.bots.map((b) => [b.slug, b]))
  const skillsSet = new Set<string>(base.skills)
  let packHasLocalChanges = false

  if (existsSync(overridesDir)) {
    for (const entry of readdirSync(overridesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const filePath = join(overridesDir, entry.name, 'agent.md')
      if (!existsSync(filePath)) continue
      try {
        const parsed = parseAgentMarkdown(readFileSync(filePath, 'utf8'), entry.name, packSlug, packUrl)
        if (parsed) {
          bySlug.set(parsed.slug, { ...parsed, hasLocalChanges: true })
          packHasLocalChanges = true
        }
      } catch {
        // Ignore unreadable override.
      }
    }
  }

  if (existsSync(botOverridesDir)) {
    for (const entry of readdirSync(botOverridesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const filePath = join(botOverridesDir, entry.name, 'bot.md')
      if (!existsSync(filePath)) continue
      try {
        const parsed = parseBotMarkdown(readFileSync(filePath, 'utf8'), entry.name, packSlug, packUrl)
        if (parsed) {
          botsBySlug.set(parsed.slug, { ...parsed, hasLocalChanges: true })
          packHasLocalChanges = true
        }
      } catch {
        // Ignore unreadable override.
      }
    }
  }

  if (existsSync(skillOverridesDir)) {
    for (const entry of readdirSync(skillOverridesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const filePath = join(skillOverridesDir, entry.name, 'SKILL.md')
      if (existsSync(filePath)) {
        skillsSet.add(entry.name)
        packHasLocalChanges = true
      }
    }
  }

  const agents = [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  const bots = [...botsBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  const skills = [...skillsSet].sort((a, b) => a.localeCompare(b))
  return {
    ...base,
    agents,
    bots,
    skills,
    hasLocalChanges: packHasLocalChanges
  }
}

async function gitIn(
  dir: string,
  args: string[],
  timeout = 20_000
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', dir, ...args], {
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })
}

async function getCurrentBranch(dir: string): Promise<string> {
  try {
    const { stdout } = await gitIn(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const cur = stdout.trim()
    if (cur && cur !== 'HEAD' && !cur.startsWith('pack-edit/')) return cur
  } catch {
    // Fallback below.
  }
  return 'main'
}

async function ensureGitAuthorArgs(dir: string): Promise<string[]> {
  try {
    const [nameRes, emailRes] = await Promise.all([
      gitIn(dir, ['config', 'user.name']).catch(() => ({ stdout: '' })),
      gitIn(dir, ['config', 'user.email']).catch(() => ({ stdout: '' }))
    ])
    const args: string[] = []
    if (!nameRes.stdout.trim()) args.push('-c', 'user.name=Orca Agent Packs')
    if (!emailRes.stdout.trim()) args.push('-c', 'user.email=agent-packs@local')
    return args
  } catch {
    return ['-c', 'user.name=Orca Agent Packs', '-c', 'user.email=agent-packs@local']
  }
}

async function resetCloneCleanly(dir: string, defaultBranch: string): Promise<void> {
  try {
    await gitIn(dir, ['checkout', '-f', defaultBranch])
    await gitIn(dir, ['reset', '--hard', `origin/${defaultBranch}`]).catch(() =>
      gitIn(dir, ['reset', '--hard', 'HEAD~1']).catch(() => undefined)
    )
    await gitIn(dir, ['clean', '-fd', 'agents', 'bots', 'skills'])
  } catch {
    // Best-effort cleanup.
  }
}

function looksLikeProtectedBranchRejection(errorText: string): boolean {
  return /GH013|protected branch|rule violations|pull request|Changes must be made through/i.test(
    errorText
  )
}

export interface CommitAndPushResult {
  pushed: boolean
  noChanges?: boolean
  viaPr?: boolean
  prUrl?: string
  commitSha?: string
  error?: string
}

/**
 * Unified commit + push helper for pack repos:
 * writes/deletes files, commits, attempts direct push, falls back to PR + squash-merge
 * (via `gh` or GitHub REST API with git credentials) on protected branches, and resets the
 * clone cleanly if pushing fails so sync never gets stranded.
 */
export async function commitAndPushPackChanges(args: {
  packDir: string
  packUrl: string
  writes: { relPath: string; content: string }[]
  deletes?: string[]
  commitMsg: string
  prBranchPrefix: string
  prBody: string
}): Promise<CommitAndPushResult> {
  const { packDir, packUrl, writes, deletes = [], commitMsg, prBranchPrefix, prBody } = args
  if (isStarterPackUrl(packUrl)) {
    return { pushed: false, error: 'bundled starter pack is read-only' }
  }
  const isLocalFolder = detectPackSourceKind(packUrl) === 'local'
  const hasGit = existsSync(join(packDir, '.git'))

  if (!hasGit) {
    if (!isLocalFolder) {
      return { pushed: false, error: 'pack directory is not a git clone' }
    }
    for (const w of writes) {
      const abs = join(packDir, w.relPath)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, w.content, 'utf8')
    }
    for (const d of deletes) {
      const abs = join(packDir, d)
      if (existsSync(abs)) rmSync(abs, { force: true })
    }
    return { pushed: true }
  }

  let hasOriginRemote = false
  try {
    const { stdout } = await gitIn(packDir, ['remote', 'get-url', 'origin'])
    hasOriginRemote = stdout.trim().length > 0
  } catch {
    hasOriginRemote = false
  }

  const defaultBranch = await getCurrentBranch(packDir)
  if (hasOriginRemote) {
    await gitIn(packDir, ['pull', '--ff-only', '-q']).catch(() => undefined)
  }

  for (const w of writes) {
    const abs = join(packDir, w.relPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, w.content, 'utf8')
    await gitIn(packDir, ['add', w.relPath])
  }

  for (const d of deletes) {
    const abs = join(packDir, d)
    if (existsSync(abs)) {
      await gitIn(packDir, ['rm', '-f', d]).catch(() => {
        rmSync(abs, { force: true })
      })
    }
  }

  let hasStagedChanges = true
  try {
    await gitIn(packDir, ['diff', '--cached', '--quiet'])
    hasStagedChanges = false
  } catch {
    hasStagedChanges = true
  }

  if (!hasStagedChanges) {
    const { stdout } = await gitIn(packDir, ['rev-parse', '--short', 'HEAD']).catch(() => ({
      stdout: ''
    }))
    return {
      pushed: true,
      noChanges: true,
      commitSha: stdout.trim() || undefined
    }
  }

  const authorArgs = await ensureGitAuthorArgs(packDir)
  await gitIn(packDir, [...authorArgs, 'commit', '-m', commitMsg])
  const commitSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()

  if (!hasOriginRemote && isLocalFolder) {
    return { pushed: true, commitSha }
  }

  try {
    await gitIn(packDir, ['push', 'origin', defaultBranch], 25_000)
    return { pushed: true, commitSha }
  } catch (pushError) {
    const errText =
      pushError instanceof Error
        ? `${pushError.message}\n${(pushError as { stderr?: string }).stderr ?? ''}`
        : String(pushError)

    if (looksLikeProtectedBranchRejection(errText)) {
      const prBranch = `pack-edit/${prBranchPrefix}-${Date.now().toString(36)}`
      try {
        await gitIn(packDir, ['checkout', '-b', prBranch])
        await gitIn(packDir, ['push', '-u', 'origin', prBranch], 25_000)
        const { prUrl } = await openAndMergeProtectedBranchPr({
          packDir,
          packUrl,
          defaultBranch,
          prBranch,
          commitSha,
          title: commitMsg,
          body: prBody
        })
        await gitIn(packDir, ['fetch', 'origin', defaultBranch, '-q'])
        await gitIn(packDir, ['checkout', '-B', defaultBranch, `origin/${defaultBranch}`])
        await gitIn(packDir, ['branch', '-D', prBranch]).catch(() => undefined)
        const mergedSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()
        return { pushed: true, viaPr: true, prUrl, commitSha: mergedSha }
      } catch (prError) {
        await gitIn(packDir, ['checkout', '-f', defaultBranch]).catch(() => undefined)
        await gitIn(packDir, ['branch', '-D', prBranch]).catch(() => undefined)
        await resetCloneCleanly(packDir, defaultBranch)
        const reason = prError instanceof Error ? prError.message.split('\n')[0] : String(prError)
        return { pushed: false, error: `PR merge unavailable: ${reason}` }
      }
    }

    await resetCloneCleanly(packDir, defaultBranch)
    const firstLine = errText.trim().split(/\r?\n/)[0] || 'push failed'
    return { pushed: false, error: `push unavailable: ${firstLine}` }
  }
}

export async function saveAgentToPack(args: {
  packDir: string
  packSlug: string
  packUrl: string
  input: AgentDraftInput
  originalSlug?: string
  home?: string
}): Promise<SaveAgentResult> {
  const { packDir, packSlug, packUrl, input, originalSlug } = args
  const home = args.home ?? homedir()
  const slug = slugify(input.slug || input.name)
  if (!slug) throw new Error('Agent slug or name is required.')
  if (!input.harness.trim()) throw new Error('Agent harness is required.')

  const markdown = serializeAgentMarkdown({ ...input, slug })
  const relPath = `agents/${slug}/agent.md`
  const deletes =
    originalSlug && slugify(originalSlug) !== slug ? [`agents/${slugify(originalSlug)}/agent.md`] : []
  const verb = originalSlug ? 'Update' : 'Add'
  const commitMsg = `${verb} agent ${slug}`

  const res = await commitAndPushPackChanges({
    packDir,
    packUrl,
    writes: [{ relPath, content: markdown }],
    deletes,
    commitMsg,
    prBranchPrefix: slug,
    prBody: `Updated \`${relPath}\` from the Orca Agent Packs panel.`
  })

  if (res.pushed) {
    removeLocalAgentOverride(packSlug, slug, home)
    const shortSha = res.commitSha?.slice(0, 7) ?? ''
    if (res.noChanges) {
      return {
        slug,
        pushed: true,
        commitSha: res.commitSha,
        hasLocalChanges: false,
        message: `No changes needed for "${slug}" (already matches ${packSlug}).`
      }
    }
    return {
      slug,
      pushed: true,
      viaPr: res.viaPr,
      prUrl: res.prUrl,
      commitSha: res.commitSha,
      hasLocalChanges: false,
      message: res.viaPr
        ? `Saved & merged "${slug}" (${shortSha}) via PR into ${packSlug}.`
        : `Saved & pushed "${slug}" (${shortSha}) to ${packSlug}.`
    }
  }

  writeLocalAgentOverride(packSlug, slug, markdown, home)
  return {
    slug,
    pushed: false,
    hasLocalChanges: true,
    message: `Saved "${slug}" pending sync (${res.error ?? 'offline'}). Will retry automatically on next sync.`
  }
}

export async function saveBotToPack(args: {
  packDir: string
  packSlug: string
  packUrl: string
  input: BotDraftInput
  originalSlug?: string
  home?: string
}): Promise<SaveAgentResult> {
  const { packDir, packSlug, packUrl, input, originalSlug } = args
  const home = args.home ?? homedir()
  const slug = slugify(input.slug || input.name)
  if (!slug) throw new Error('Bot slug or name is required.')

  const markdown = serializeBotMarkdown({ ...input, slug })
  const relPath = `bots/${slug}/bot.md`
  const deletes =
    originalSlug && slugify(originalSlug) !== slug ? [`bots/${slugify(originalSlug)}/bot.md`] : []
  const verb = originalSlug ? 'Update' : 'Add'
  const commitMsg = `${verb} bot ${slug}`

  const res = await commitAndPushPackChanges({
    packDir,
    packUrl,
    writes: [{ relPath, content: markdown }],
    deletes,
    commitMsg,
    prBranchPrefix: `bot-${slug}`,
    prBody: `Updated \`${relPath}\` from the Orca Agent Packs panel.`
  })

  if (res.pushed) {
    removeLocalBotOverride(packSlug, slug, home)
    const shortSha = res.commitSha?.slice(0, 7) ?? ''
    if (res.noChanges) {
      return {
        slug,
        pushed: true,
        commitSha: res.commitSha,
        hasLocalChanges: false,
        message: `No changes needed for bot "${slug}" (already matches ${packSlug}).`
      }
    }
    return {
      slug,
      pushed: true,
      viaPr: res.viaPr,
      prUrl: res.prUrl,
      commitSha: res.commitSha,
      hasLocalChanges: false,
      message: res.viaPr
        ? `Saved & merged bot "${slug}" (${shortSha}) via PR into ${packSlug}.`
        : `Saved & pushed bot "${slug}" (${shortSha}) to ${packSlug}.`
    }
  }

  writeLocalBotOverride(packSlug, slug, markdown, home)
  return {
    slug,
    pushed: false,
    hasLocalChanges: true,
    message: `Saved bot "${slug}" pending sync (${res.error ?? 'offline'}). Will retry automatically on next sync.`
  }
}

export async function saveSkillToPack(args: {
  packDir: string
  packSlug: string
  packUrl: string
  input: SkillDraftInput
  home?: string
}): Promise<SaveAgentResult> {
  const { packDir, packSlug, packUrl, input } = args
  const home = args.home ?? homedir()
  const slug = slugify(input.slug || input.name || '')
  if (!slug) throw new Error('Skill slug or name is required.')

  const markdown = serializeSkillMarkdown({ ...input, slug })
  const relPath = `skills/${slug}/SKILL.md`
  const commitMsg = `Add/update skill ${slug}`

  const res = await commitAndPushPackChanges({
    packDir,
    packUrl,
    writes: [{ relPath, content: markdown }],
    commitMsg,
    prBranchPrefix: `skill-${slug}`,
    prBody: `Updated \`${relPath}\` from the Orca Agent Packs panel.`
  })

  if (res.pushed) {
    removeLocalSkillOverride(packSlug, slug, home)
    const shortSha = res.commitSha?.slice(0, 7) ?? ''
    return {
      slug,
      pushed: true,
      viaPr: res.viaPr,
      prUrl: res.prUrl,
      commitSha: res.commitSha,
      hasLocalChanges: false,
      message: res.noChanges
        ? `No changes needed for skill "${slug}" (already matches ${packSlug}).`
        : res.viaPr
          ? `Saved & merged skill "${slug}" (${shortSha}) via PR into ${packSlug}.`
          : `Saved & pushed skill "${slug}" (${shortSha}) to ${packSlug}.`
    }
  }

  writeLocalSkillOverride(packSlug, slug, markdown, home)
  return {
    slug,
    pushed: false,
    hasLocalChanges: true,
    message: `Saved skill "${slug}" pending sync (${res.error ?? 'offline'}). Will retry automatically on next sync.`
  }
}

export interface RetryPendingResult {
  retried: boolean
  pushed: boolean
  items: string[]
  commitSha?: string
  message: string
}

/**
 * Retries pushing any offline/failed local overrides for a pack back to its Git repo.
 */
export async function retryPendingOverrides(args: {
  packDir: string
  packSlug: string
  packUrl: string
  home?: string
}): Promise<RetryPendingResult> {
  const { packDir, packSlug, packUrl } = args
  const home = args.home ?? homedir()
  const pending = listPendingOverrides(packSlug, home)
  if (pending.length === 0) {
    return { retried: false, pushed: true, items: [], message: 'No pending edits to sync.' }
  }

  const writes = pending.map((item) => ({
    relPath: item.relPath,
    content: readFileSync(item.absOverridePath, 'utf8')
  }))
  const labels = pending.map((i) => i.label)
  const commitMsg =
    labels.length === 1
      ? `Sync pending ${labels[0]}`
      : `Sync ${labels.length} pending pack edits (${labels.join(', ')})`

  const res = await commitAndPushPackChanges({
    packDir,
    packUrl,
    writes,
    commitMsg,
    prBranchPrefix: 'pending-sync',
    prBody: `Automatically synced pending edits from Orca Agent Packs: ${labels.join(', ')}.`
  })

  if (res.pushed) {
    for (const item of pending) {
      if (item.kind === 'agent') removeLocalAgentOverride(packSlug, item.slug, home)
      else if (item.kind === 'bot') removeLocalBotOverride(packSlug, item.slug, home)
      else if (item.kind === 'skill') removeLocalSkillOverride(packSlug, item.slug, home)
    }
    const shortSha = res.commitSha?.slice(0, 7) ?? ''
    return {
      retried: true,
      pushed: true,
      items: labels,
      commitSha: res.commitSha,
      message: `Synced ${labels.length} pending edit(s) (${labels.join(', ')}) to ${packSlug}${shortSha ? ` (${shortSha})` : ''}.`
    }
  }

  return {
    retried: true,
    pushed: false,
    items: labels,
    message: `Pending sync still queued (${labels.join(', ')}): ${res.error ?? 'push unavailable'}`
  }
}
