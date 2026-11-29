import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentFallbackSpec, McpServerSpec } from '../src/protocol'
import { loadPackFromDir, parseAgentMarkdown, slugify, type LoadedPack, type PackAgent } from './pack-parser'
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

export function overridesPackAgentsDir(packSlug: string, home = homedir()): string {
  return join(localPacksBaseDir(home), '.overrides', packSlug, 'agents')
}

export function overrideAgentFilePath(packSlug: string, agentSlug: string, home = homedir()): string {
  return join(overridesPackAgentsDir(packSlug, home), agentSlug, 'agent.md')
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

export function loadPackWithOverrides(
  packDir: string,
  packSlug: string,
  packUrl: string,
  home = homedir()
): LoadedPack {
  const base = loadPackFromDir(packDir, packSlug, packUrl)
  const overridesDir = overridesPackAgentsDir(packSlug, home)
  if (!existsSync(overridesDir)) {
    return base
  }
  const bySlug = new Map<string, PackAgent>(base.agents.map((a) => [a.slug, a]))
  let packHasLocalChanges = false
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
  const agents = [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  return {
    ...base,
    agents,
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
    await gitIn(dir, ['clean', '-fd', 'agents'])
  } catch {
    // Best-effort cleanup.
  }
}

function looksLikeProtectedBranchRejection(errorText: string): boolean {
  return /GH013|protected branch|rule violations|pull request|Changes must be made through/i.test(
    errorText
  )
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

    // If direct push was rejected by a default-branch PR ruleset, try PR + squash merge via `gh`.
    if (looksLikeProtectedBranchRejection(errText)) {
      const prBranch = `pack-edit/${slug}-${Date.now().toString(36)}`
      try {
        await gitIn(packDir, ['checkout', '-b', prBranch])
        await gitIn(packDir, ['push', '-u', 'origin', prBranch], 25_000)
        const createRes = await execFileAsync(
          'gh',
          [
            'pr',
            'create',
            '--base',
            defaultBranch,
            '--head',
            prBranch,
            '--title',
            commitMsg,
            '--body',
            `Updated \`${relPath}\` from the Orca Agent Packs panel.`
          ],
          { cwd: packDir, timeout: 25_000 }
        )
        const prUrl = createRes.stdout.trim().split(/\r?\n/).pop()?.trim() || ''
        await execFileAsync(
          'gh',
          ['pr', 'merge', prUrl || prBranch, '--squash', '--delete-branch', '--match-head-commit', commitSha],
          { cwd: packDir, timeout: 25_000 }
        )
        await gitIn(packDir, ['fetch', 'origin', defaultBranch, '-q'])
        await gitIn(packDir, ['checkout', '-B', defaultBranch, `origin/${defaultBranch}`])
        await gitIn(packDir, ['branch', '-D', prBranch]).catch(() => undefined)
        const mergedSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()
        removeLocalAgentOverride(packSlug, slug, home)
        return {
          slug,
          pushed: true,
          viaPr: true,
          prUrl: prUrl || undefined,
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
          message: `Saved "${slug}" as local override (could not merge PR: ${reason.split('\n')[0]}).`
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
