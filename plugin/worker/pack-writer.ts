import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentFallbackSpec, BotAutomationSpec, McpServerSpec } from '../src/protocol'
import {
  loadPackFromDir,
  parseAgentMarkdown,
  parseBotMarkdown,
  slugify,
  type LoadedPack,
  type PackAgent,
  type PackBot
} from './pack-parser'
import { localPacksBaseDir } from './pack-sync'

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

export function overridesPackAgentsDir(packSlug: string, home = homedir()): string {
  return join(localPacksBaseDir(home), '.overrides', packSlug, 'agents')
}

export function overridesPackBotsDir(packSlug: string, home = homedir()): string {
  return join(localPacksBaseDir(home), '.overrides', packSlug, 'bots')
}

export function overrideAgentFilePath(packSlug: string, agentSlug: string, home = homedir()): string {
  return join(overridesPackAgentsDir(packSlug, home), agentSlug, 'agent.md')
}

export function overrideBotFilePath(packSlug: string, botSlug: string, home = homedir()): string {
  return join(overridesPackBotsDir(packSlug, home), botSlug, 'bot.md')
}

export function writeLocalAgentOverride(
  packSlug: string,
  agentSlug: string,
  markdown: string,
  home = homedir()
): string {
  const filePath = overrideAgentFilePath(packSlug, agentSlug, home)
  mkdirSync(join(overridesPackAgentsDir(packSlug, home), agentSlug), { recursive: true })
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
  mkdirSync(join(overridesPackBotsDir(packSlug, home), botSlug), { recursive: true })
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

export function loadPackWithOverrides(
  packDir: string,
  packSlug: string,
  packUrl: string,
  home = homedir()
): LoadedPack {
  const base = loadPackFromDir(packDir, packSlug, packUrl)
  const overridesDir = overridesPackAgentsDir(packSlug, home)
  const botOverridesDir = overridesPackBotsDir(packSlug, home)
  const bySlug = new Map<string, PackAgent>(base.agents.map((a) => [a.slug, a]))
  const botsBySlug = new Map<string, PackBot>(base.bots.map((b) => [b.slug, b]))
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

  const agents = [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  const bots = [...botsBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  return {
    ...base,
    agents,
    bots,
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
    return stdout.trim() || 'main'
  } catch {
    return 'main'
  }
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
    await gitIn(dir, ['clean', '-fd', 'agents', 'bots'])
  } catch {
    // Best-effort cleanup.
  }
}

function looksLikeProtectedBranchRejection(errorText: string): boolean {
  return /GH013|protected branch|rule violations|pull request|Changes must be made through/i.test(
    errorText
  )
}

function parseGitHubOwnerRepo(url: string): { owner: string; repo: string } | null {
  const cleaned = url.trim().replace(/\/+$/, '').replace(/\.git$/i, '')
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(cleaned)
  if (sshMatch) return { owner: sshMatch[1], repo: sshMatch[2] }
  const httpsMatch = /^https?:\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/]+)$/i.exec(cleaned)
  if (httpsMatch) return { owner: httpsMatch[1], repo: httpsMatch[2] }
  return null
}

function readGitHubCredentialToken(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const child = spawn('git', ['-C', cwd, 'credential', 'fill'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
      })
      let stdout = ''
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Ignore kill error.
        }
        resolve(null)
      }, 5000)
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.on('error', () => {
        clearTimeout(timer)
        resolve(null)
      })
      child.on('close', () => {
        clearTimeout(timer)
        for (const line of stdout.split(/\r?\n/)) {
          if (line.startsWith('password=')) {
            const token = line.slice('password='.length).trim()
            if (token) return resolve(token)
          }
        }
        resolve(null)
      })
      child.stdin.write('protocol=https\nhost=github.com\n\n')
      child.stdin.end()
    } catch {
      resolve(null)
    }
  })
}

async function openAndMergePrViaGitHubApi(args: {
  packDir: string
  packUrl: string
  defaultBranch: string
  prBranch: string
  commitSha: string
  title: string
  body: string
}): Promise<{ prUrl: string }> {
  const ownerRepo = parseGitHubOwnerRepo(args.packUrl)
  if (!ownerRepo) {
    throw new Error('Pack URL is not a github.com repository.')
  }
  const token = await readGitHubCredentialToken(args.packDir)
  if (!token) {
    throw new Error('gh CLI unavailable and no GitHub git credential found.')
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'orca-agent-packs'
  }
  const createResp = await fetch(
    `https://api.github.com/repos/${ownerRepo.owner}/${ownerRepo.repo}/pulls`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: args.title,
        body: args.body,
        head: args.prBranch,
        base: args.defaultBranch
      })
    }
  )
  if (!createResp.ok) {
    const errBody = await createResp.text().catch(() => '')
    throw new Error(`GitHub PR create failed (${createResp.status}): ${errBody.slice(0, 140)}`)
  }
  const created = (await createResp.json()) as { number: number; html_url: string }
  const mergeResp = await fetch(
    `https://api.github.com/repos/${ownerRepo.owner}/${ownerRepo.repo}/pulls/${created.number}/merge`,
    {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        merge_method: 'squash',
        sha: args.commitSha
      })
    }
  )
  if (!mergeResp.ok) {
    const errBody = await mergeResp.text().catch(() => '')
    throw new Error(`GitHub PR merge failed (${mergeResp.status}): ${errBody.slice(0, 140)}`)
  }
  // Best-effort remote branch cleanup.
  await fetch(
    `https://api.github.com/repos/${ownerRepo.owner}/${ownerRepo.repo}/git/refs/heads/${encodeURIComponent(args.prBranch)}`,
    { method: 'DELETE', headers }
  ).catch(() => undefined)
  return { prUrl: created.html_url }
}

async function openAndMergeProtectedBranchPr(args: {
  packDir: string
  packUrl: string
  defaultBranch: string
  prBranch: string
  commitSha: string
  title: string
  body: string
}): Promise<{ prUrl?: string }> {
  try {
    const createRes = await execFileAsync(
      'gh',
      [
        'pr',
        'create',
        '--base',
        args.defaultBranch,
        '--head',
        args.prBranch,
        '--title',
        args.title,
        '--body',
        args.body
      ],
      { cwd: args.packDir, timeout: 25_000 }
    )
    const prUrl = createRes.stdout.trim().split(/\r?\n/).pop()?.trim() || ''
    await execFileAsync(
      'gh',
      ['pr', 'merge', prUrl || args.prBranch, '--squash', '--delete-branch', '--match-head-commit', args.commitSha],
      { cwd: args.packDir, timeout: 25_000 }
    )
    return { prUrl: prUrl || undefined }
  } catch (ghError) {
    // Fall back to GitHub REST API using git's stored HTTPS credential (e.g. Windows hosts without gh login).
    try {
      return await openAndMergePrViaGitHubApi(args)
    } catch (apiError) {
      const ghMsg = ghError instanceof Error ? ghError.message.split('\n')[0] : String(ghError)
      const apiMsg = apiError instanceof Error ? apiError.message.split('\n')[0] : String(apiError)
      throw new Error(`gh CLI failed (${ghMsg}); GitHub API fallback failed (${apiMsg})`)
    }
  }
}

/**
 * Saves an agent edit to the local pack clone, commits and pushes it to the pack repo when write
 * access is available (falling back to a quick PR + squash merge via `gh` if the default branch
 * has a PR-only ruleset). If pushing fails, resets the clone cleanly and stores a local override
 * under `~/.orca-packs/.overrides/<packSlug>/` with `hasLocalChanges: true`.
 */
export async function saveAgentToPack(args: {
  packDir: string
  packSlug: string
  packUrl: string
  input: AgentDraftInput
  originalSlug?: string
  home?: string
}): Promise<SaveAgentResult> {
  const { packDir, packSlug, input, originalSlug } = args
  const home = args.home ?? homedir()
  const slug = slugify(input.slug || input.name)
  if (!slug) {
    throw new Error('Agent slug or name is required.')
  }
  if (!input.harness.trim()) {
    throw new Error('Agent harness is required.')
  }

  const markdown = serializeAgentMarkdown({ ...input, slug })
  const isGitRepo = existsSync(join(packDir, '.git'))

  if (!isGitRepo) {
    writeLocalAgentOverride(packSlug, slug, markdown, home)
    return {
      slug,
      pushed: false,
      hasLocalChanges: true,
      message: `Saved "${slug}" as a local override (pack directory is not a git clone).`
    }
  }

  const defaultBranch = await getCurrentBranch(packDir)
  // Best-effort pull before editing so we commit on top of latest remote HEAD.
  await gitIn(packDir, ['pull', '--ff-only', '-q']).catch(() => undefined)

  const targetDir = join(packDir, 'agents', slug)
  const targetFile = join(targetDir, 'agent.md')
  mkdirSync(targetDir, { recursive: true })
  writeFileSync(targetFile, markdown, 'utf8')

  const relPath = `agents/${slug}/agent.md`
  await gitIn(packDir, ['add', relPath])

  if (originalSlug && slugify(originalSlug) !== slug) {
    const oldSlug = slugify(originalSlug)
    const oldFile = join(packDir, 'agents', oldSlug, 'agent.md')
    if (existsSync(oldFile)) {
      await gitIn(packDir, ['rm', '-f', `agents/${oldSlug}/agent.md`]).catch(() => undefined)
    }
  }

  // If nothing actually changed in git, clear any stale override and report success.
  let hasStagedChanges = true
  try {
    await gitIn(packDir, ['diff', '--cached', '--quiet'])
    hasStagedChanges = false
  } catch {
    hasStagedChanges = true
  }

  if (!hasStagedChanges) {
    removeLocalAgentOverride(packSlug, slug, home)
    const { stdout } = await gitIn(packDir, ['rev-parse', '--short', 'HEAD']).catch(() => ({
      stdout: ''
    }))
    return {
      slug,
      pushed: true,
      commitSha: stdout.trim() || undefined,
      hasLocalChanges: false,
      message: `No changes needed for "${slug}" (already matches ${packSlug}).`
    }
  }

  const authorArgs = await ensureGitAuthorArgs(packDir)
  const verb = originalSlug ? 'Update' : 'Add'
  const commitMsg = `${verb} agent ${slug}`
  await gitIn(packDir, [...authorArgs, 'commit', '-m', commitMsg])
  const commitSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()
  const shortSha = commitSha.slice(0, 7)

  // Attempt direct push first.
  try {
    await gitIn(packDir, ['push', 'origin', defaultBranch], 25_000)
    removeLocalAgentOverride(packSlug, slug, home)
    return {
      slug,
      pushed: true,
      commitSha,
      hasLocalChanges: false,
      message: `Saved & pushed "${slug}" (${shortSha}) to ${packSlug}.`
    }
  } catch (pushError) {
    const errText =
      pushError instanceof Error
        ? `${pushError.message}\n${(pushError as { stderr?: string }).stderr ?? ''}`
        : String(pushError)

    // If direct push was rejected by a default-branch PR ruleset, try PR + squash merge via `gh` or GitHub REST API.
    if (looksLikeProtectedBranchRejection(errText)) {
      const prBranch = `pack-edit/${slug}-${Date.now().toString(36)}`
      try {
        await gitIn(packDir, ['checkout', '-b', prBranch])
        await gitIn(packDir, ['push', '-u', 'origin', prBranch], 25_000)
        const { prUrl } = await openAndMergeProtectedBranchPr({
          packDir,
          packUrl: args.packUrl,
          defaultBranch,
          prBranch,
          commitSha,
          title: commitMsg,
          body: `Updated \`${relPath}\` from the Orca Agent Packs panel.`
        })
        await gitIn(packDir, ['fetch', 'origin', defaultBranch, '-q'])
        await gitIn(packDir, ['checkout', '-B', defaultBranch, `origin/${defaultBranch}`])
        await gitIn(packDir, ['branch', '-D', prBranch]).catch(() => undefined)
        const mergedSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()
        removeLocalAgentOverride(packSlug, slug, home)
        return {
          slug,
          pushed: true,
          viaPr: true,
          prUrl,
          commitSha: mergedSha,
          hasLocalChanges: false,
          message: `Saved & merged "${slug}" (${mergedSha.slice(0, 7)}) via PR into ${packSlug}.`
        }
      } catch (prError) {
        // Clean up temporary PR branch locally and fall through to local override.
        await gitIn(packDir, ['checkout', '-f', defaultBranch]).catch(() => undefined)
        await gitIn(packDir, ['branch', '-D', prBranch]).catch(() => undefined)
        await resetCloneCleanly(packDir, defaultBranch)
        writeLocalAgentOverride(packSlug, slug, markdown, home)
        const reason = prError instanceof Error ? prError.message : String(prError)
        return {
          slug,
          pushed: false,
          hasLocalChanges: true,
          message: `Saved "${slug}" as local override (PR merge unavailable: ${reason.split('\n')[0]}).`
        }
      }
    }

    // No write access or offline: keep clone clean and save as local override.
    await resetCloneCleanly(packDir, defaultBranch)
    writeLocalAgentOverride(packSlug, slug, markdown, home)
    const firstLine = errText.trim().split(/\r?\n/)[0] || 'push failed'
    return {
      slug,
      pushed: false,
      hasLocalChanges: true,
      message: `Saved "${slug}" as local override (push unavailable: ${firstLine}).`
    }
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
  const { packDir, packSlug, input, originalSlug } = args
  const home = args.home ?? homedir()
  const slug = slugify(input.slug || input.name)
  if (!slug) {
    throw new Error('Bot slug or name is required.')
  }
  const markdown = serializeBotMarkdown({ ...input, slug })
  const isGitRepo = existsSync(join(packDir, '.git'))

  if (!isGitRepo) {
    writeLocalBotOverride(packSlug, slug, markdown, home)
    return {
      slug,
      pushed: false,
      hasLocalChanges: true,
      message: `Saved bot "${slug}" as a local override (pack directory is not a git clone).`
    }
  }

  const defaultBranch = await getCurrentBranch(packDir)
  await gitIn(packDir, ['pull', '--ff-only', '-q']).catch(() => undefined)

  const targetDir = join(packDir, 'bots', slug)
  const targetFile = join(targetDir, 'bot.md')
  mkdirSync(targetDir, { recursive: true })
  writeFileSync(targetFile, markdown, 'utf8')

  const relPath = `bots/${slug}/bot.md`
  await gitIn(packDir, ['add', relPath])

  if (originalSlug && slugify(originalSlug) !== slug) {
    const oldSlug = slugify(originalSlug)
    const oldFile = join(packDir, 'bots', oldSlug, 'bot.md')
    if (existsSync(oldFile)) {
      await gitIn(packDir, ['rm', '-f', `bots/${oldSlug}/bot.md`]).catch(() => undefined)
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
    removeLocalBotOverride(packSlug, slug, home)
    const { stdout } = await gitIn(packDir, ['rev-parse', '--short', 'HEAD']).catch(() => ({
      stdout: ''
    }))
    return {
      slug,
      pushed: true,
      commitSha: stdout.trim() || undefined,
      hasLocalChanges: false,
      message: `No changes needed for bot "${slug}" (already matches ${packSlug}).`
    }
  }

  const authorArgs = await ensureGitAuthorArgs(packDir)
  const verb = originalSlug ? 'Update' : 'Add'
  const commitMsg = `${verb} bot ${slug}`
  await gitIn(packDir, [...authorArgs, 'commit', '-m', commitMsg])
  const commitSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()
  const shortSha = commitSha.slice(0, 7)

  try {
    await gitIn(packDir, ['push', 'origin', defaultBranch], 25_000)
    removeLocalBotOverride(packSlug, slug, home)
    return {
      slug,
      pushed: true,
      commitSha,
      hasLocalChanges: false,
      message: `Saved & pushed bot "${slug}" (${shortSha}) to ${packSlug}.`
    }
  } catch (pushError) {
    const errText =
      pushError instanceof Error
        ? `${pushError.message}\n${(pushError as { stderr?: string }).stderr ?? ''}`
        : String(pushError)

    if (looksLikeProtectedBranchRejection(errText)) {
      const prBranch = `pack-edit/bot-${slug}-${Date.now().toString(36)}`
      try {
        await gitIn(packDir, ['checkout', '-b', prBranch])
        await gitIn(packDir, ['push', '-u', 'origin', prBranch], 25_000)
        const { prUrl } = await openAndMergeProtectedBranchPr({
          packDir,
          packUrl: args.packUrl,
          defaultBranch,
          prBranch,
          commitSha,
          title: commitMsg,
          body: `Updated \`${relPath}\` from the Orca Agent Packs panel.`
        })
        await gitIn(packDir, ['fetch', 'origin', defaultBranch, '-q'])
        await gitIn(packDir, ['checkout', '-B', defaultBranch, `origin/${defaultBranch}`])
        await gitIn(packDir, ['branch', '-D', prBranch]).catch(() => undefined)
        const mergedSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()
        removeLocalBotOverride(packSlug, slug, home)
        return {
          slug,
          pushed: true,
          viaPr: true,
          prUrl,
          commitSha: mergedSha,
          hasLocalChanges: false,
          message: `Saved & merged bot "${slug}" (${mergedSha.slice(0, 7)}) via PR into ${packSlug}.`
        }
      } catch (prError) {
        await gitIn(packDir, ['checkout', '-f', defaultBranch]).catch(() => undefined)
        await gitIn(packDir, ['branch', '-D', prBranch]).catch(() => undefined)
        await resetCloneCleanly(packDir, defaultBranch)
        writeLocalBotOverride(packSlug, slug, markdown, home)
        const reason = prError instanceof Error ? prError.message : String(prError)
        return {
          slug,
          pushed: false,
          hasLocalChanges: true,
          message: `Saved bot "${slug}" as local override (PR merge unavailable: ${reason.split('\n')[0]}).`
        }
      }
    }

    await resetCloneCleanly(packDir, defaultBranch)
    writeLocalBotOverride(packSlug, slug, markdown, home)
    const firstLine = errText.trim().split(/\r?\n/)[0] || 'push failed'
    return {
      slug,
      pushed: false,
      hasLocalChanges: true,
      message: `Saved bot "${slug}" as local override (push unavailable: ${firstLine}).`
    }
  }
}
