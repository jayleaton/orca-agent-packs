import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { slugify } from './pack-parser'
import {
  isStarterPackUrl,
  resolveStarterPackDir,
  STARTER_PACK_SLUG,
  STARTER_PACK_URL
} from './starter-pack'

const execFileAsync = promisify(execFile)

export const PACKS_ROOT_NAME = '.orca-packs'

export type PackSourceKind = 'starter' | 'local' | 'git'

export function parsePackUrls(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const seen = new Set<string>()
  const urls: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      urls.push(trimmed)
    }
  }
  return urls
}

export function expandLocalPackPath(raw: string, home = homedir()): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return trimmed.slice('file://'.length)
    }
  }
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2))
  }
  return resolve(trimmed)
}

export function isBareGitRepoDir(dir: string): boolean {
  return (
    existsSync(join(dir, 'HEAD')) &&
    existsSync(join(dir, 'objects')) &&
    !existsSync(join(dir, '.git'))
  )
}

export function looksLikeRemoteGitUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (/^(?:https?:\/\/|ssh:\/\/|git:\/\/|git@|[^@\s]+@[^:\s]+:)/i.test(trimmed)) return true
  // GitHub owner/repo shorthand (avoid matching local paths like ./foo or C:\foo or /foo)
  if (
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) &&
    !trimmed.startsWith('.') &&
    !trimmed.startsWith('~')
  ) {
    return true
  }
  return false
}

export function detectPackSourceKind(raw: string, home = homedir()): PackSourceKind {
  const trimmed = raw.trim()
  if (isStarterPackUrl(trimmed)) return 'starter'
  if (looksLikeRemoteGitUrl(trimmed)) return 'git'
  const looksLocal =
    trimmed.startsWith('file://') ||
    trimmed.startsWith('~') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    isAbsolute(trimmed)
  if (looksLocal) {
    const expanded = expandLocalPackPath(trimmed, home)
    if (trimmed.toLowerCase().endsWith('.git') || isBareGitRepoDir(expanded)) {
      return 'git'
    }
    return 'local'
  }
  return 'git'
}

export function packSlugFromUrl(url: string, home = homedir()): string {
  if (isStarterPackUrl(url)) return STARTER_PACK_SLUG
  const kind = detectPackSourceKind(url, home)
  if (kind === 'local') {
    const expanded = expandLocalPackPath(url, home).replace(/[\\/]+$/, '')
    const parts = expanded.split(/[\\/]/).filter(Boolean)
    const leaf = parts[parts.length - 1]
    const slug = slugify(leaf || 'local-pack')
    return slug || 'local-pack'
  }
  const cleaned = url.trim().replace(/\/+$/, '').replace(/\.git$/i, '')
  const sshMatch = /^[^@]+@([^:]+):(.+)$/.exec(cleaned)
  if (sshMatch) {
    const parts = sshMatch[2].split('/').filter(Boolean)
    const slug = slugify(parts.slice(-2).join('-'))
    if (slug) return slug
  }
  try {
    const parsed = new URL(cleaned)
    const parts = parsed.pathname.split('/').filter(Boolean)
    const slug = slugify(parts.slice(-2).join('-'))
    if (slug) return slug
  } catch {
    // Local path or shorthand owner/repo
  }
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return slugify(parts.slice(-2).join('-')) || 'pack'
}

export function normalizePackGitUrl(url: string, home = homedir()): string {
  const trimmed = url.trim()
  if (isStarterPackUrl(trimmed)) return STARTER_PACK_URL
  if (detectPackSourceKind(trimmed, home) === 'local') {
    return expandLocalPackPath(trimmed, home)
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) && !trimmed.startsWith('.') && !trimmed.startsWith('~')) {
    return `https://github.com/${trimmed}.git`
  }
  return trimmed
}

export function localPacksBaseDir(home = homedir()): string {
  return join(home, PACKS_ROOT_NAME)
}

export function localPackDir(packSlug: string, home = homedir()): string {
  return join(localPacksBaseDir(home), packSlug)
}

async function gitRun(
  dir: string,
  args: string[],
  timeout: number
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', dir, ...args], {
    timeout,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
  })
}

async function resolveDefaultBranch(dir: string, timeout: number): Promise<string> {
  try {
    const { stdout } = await gitRun(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], timeout)
    const trimmed = stdout.trim()
    if (trimmed.startsWith('origin/')) return trimmed.slice('origin/'.length)
  } catch {
    // Fall back to checking origin/main and origin/master.
  }
  for (const candidate of ['main', 'master']) {
    try {
      await gitRun(dir, ['rev-parse', '--verify', `refs/remotes/origin/${candidate}`], timeout)
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  try {
    const { stdout } = await gitRun(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], timeout)
    const cur = stdout.trim()
    if (cur && cur !== 'HEAD' && !cur.startsWith('pack-edit/')) return cur
  } catch {
    // Fallback below.
  }
  return 'main'
}

function rescuePackOverrideFiles(
  dir: string,
  packSlug: string,
  relPaths: readonly string[],
  home: string
): string[] {
  const rescued: string[] = []
  const baseOverrides = join(localPacksBaseDir(home), '.overrides', packSlug)
  for (const rel of relPaths) {
    const normalized = rel.replace(/\\/g, '/').trim()
    const agentMatch = /^agents\/([^/]+)\/agent\.md$/i.exec(normalized)
    const botMatch = /^bots\/([^/]+)\/bot\.md$/i.exec(normalized)
    const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/i.exec(normalized)
    if (!agentMatch && !botMatch && !skillMatch) continue
    const absSrc = join(dir, normalized)
    if (!existsSync(absSrc)) continue
    try {
      const content = readFileSync(absSrc, 'utf8')
      const dest = agentMatch
        ? join(baseOverrides, 'agents', slugify(agentMatch[1]), 'agent.md')
        : botMatch
          ? join(baseOverrides, 'bots', slugify(botMatch[1]), 'bot.md')
          : join(baseOverrides, 'skills', slugify(skillMatch![1]), 'SKILL.md')
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, content, 'utf8')
      rescued.push(
        agentMatch
          ? `agent:${slugify(agentMatch[1])}`
          : botMatch
            ? `bot:${slugify(botMatch[1])}`
            : `skill:${slugify(skillMatch![1])}`
      )
    } catch {
      // Best-effort rescue.
    }
  }
  return rescued
}

export async function readPackHeadInfo(
  dir: string,
  timeout = 10_000
): Promise<{ commitSha?: string; commitSubject?: string }> {
  if (!existsSync(join(dir, '.git'))) return {}
  try {
    const { stdout } = await gitRun(dir, ['log', '-1', '--format=%h%n%s'], timeout)
    const lines = stdout.trim().split(/\r?\n/)
    return {
      ...(lines[0]?.trim() ? { commitSha: lines[0].trim() } : {}),
      ...(lines[1]?.trim() ? { commitSubject: lines[1].trim() } : {})
    }
  } catch {
    return {}
  }
}

export interface SyncPackRepoResult {
  slug: string
  url: string
  dir: string
  sourceKind?: PackSourceKind
  commitSha?: string
  commitSubject?: string
  recoveryNote?: string
}

export async function syncPackSource(
  rawSource: string,
  options: { home?: string; timeoutMs?: number; starterDir?: string } = {}
): Promise<SyncPackRepoResult> {
  const home = options.home ?? homedir()
  const kind = detectPackSourceKind(rawSource, home)
  if (kind === 'starter') {
    const dir = options.starterDir ?? resolveStarterPackDir()
    if (!existsSync(dir)) {
      throw new Error(`Bundled starter pack directory not found at ${dir}`)
    }
    return {
      slug: STARTER_PACK_SLUG,
      url: STARTER_PACK_URL,
      dir,
      sourceKind: 'starter'
    }
  }
  if (kind === 'local') {
    const dir = expandLocalPackPath(rawSource, home)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new Error(`Local pack folder does not exist: ${dir}`)
    }
    const slug = packSlugFromUrl(dir, home)
    const head = await readPackHeadInfo(dir, options.timeoutMs ?? 10_000)
    return {
      slug,
      url: dir,
      dir,
      sourceKind: 'local',
      ...head
    }
  }
  const res = await syncPackGitRepo(rawSource, options)
  return { ...res, sourceKind: 'git' }
}

export async function syncPackGitRepo(
  rawUrl: string,
  options: { home?: string; timeoutMs?: number } = {}
): Promise<SyncPackRepoResult> {
  const url = normalizePackGitUrl(rawUrl)
  const slug = packSlugFromUrl(url)
  const home = options.home ?? homedir()
  const baseDir = localPacksBaseDir(home)
  const dir = join(baseDir, slug)
  const timeout = options.timeoutMs ?? 30_000

  mkdirSync(baseDir, { recursive: true })
  if (existsSync(join(dir, '.git'))) {
    // Fetch first so origin/<defaultBranch> is fresh before checking for stranded state.
    await gitRun(dir, ['fetch', 'origin', '--prune', '-q'], timeout)
    const defaultBranch = await resolveDefaultBranch(dir, timeout)
    const currentBranch = (
      await gitRun(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], timeout).catch(() => ({ stdout: '' }))
    ).stdout.trim()
    const statusOut = (
      await gitRun(dir, ['status', '--porcelain'], timeout).catch(() => ({ stdout: '' }))
    ).stdout.trim()
    const aheadCountRaw = (
      await gitRun(dir, ['rev-list', '--count', `origin/${defaultBranch}..HEAD`], timeout).catch(() => ({
        stdout: '0'
      }))
    ).stdout.trim()
    const aheadCount = Number.parseInt(aheadCountRaw, 10) || 0

    const isStrandedBranch = Boolean(currentBranch && currentBranch !== defaultBranch)
    const isDirtyOrDiverged = statusOut.length > 0 || aheadCount > 0 || isStrandedBranch
    let recoveryNote: string | undefined

    if (isDirtyOrDiverged) {
      const changedFiles = new Set<string>()
      if (aheadCount > 0) {
        const diffOut = (
          await gitRun(dir, ['diff', '--name-only', `origin/${defaultBranch}..HEAD`], timeout).catch(() => ({
            stdout: ''
          }))
        ).stdout
        for (const line of diffOut.split(/\r?\n/)) {
          if (line.trim()) changedFiles.add(line.trim())
        }
      }
      if (statusOut.length > 0) {
        for (const line of statusOut.split(/\r?\n/)) {
          const filePart = line.slice(3).trim()
          if (filePart) changedFiles.add(filePart)
        }
      }

      const rescued = rescuePackOverrideFiles(dir, slug, [...changedFiles], home)

      // Return cleanly to origin/<defaultBranch> so sync never gets stuck on non-FF pulls.
      await gitRun(dir, ['checkout', '-f', '-B', defaultBranch, `origin/${defaultBranch}`], timeout)
      await gitRun(dir, ['reset', '--hard', `origin/${defaultBranch}`], timeout)
      await gitRun(dir, ['clean', '-fd', '-q'], timeout).catch(() => undefined)

      // Clean up any stranded local pack-edit/* branches.
      const branchesOut = (
        await gitRun(dir, ['branch', '--list', 'pack-edit/*'], timeout).catch(() => ({ stdout: '' }))
      ).stdout
      for (const rawBranch of branchesOut.split(/\r?\n/)) {
        const b = rawBranch.replace(/^\*?\s*/, '').trim()
        if (b && b !== defaultBranch) {
          await gitRun(dir, ['branch', '-D', b], timeout).catch(() => undefined)
        }
      }

      if (rescued.length > 0) {
        recoveryNote = `Recovered stranded edits from ${isStrandedBranch ? `branch "${currentBranch}"` : 'local clone'} into local override(s) (${rescued.join(', ')}) and synced "${defaultBranch}".`
      } else if (isStrandedBranch) {
        recoveryNote = `Recovered clone from stranded branch "${currentBranch}" back to "${defaultBranch}".`
      } else if (aheadCount > 0) {
        recoveryNote = `Reset ${aheadCount} diverged local commit(s) to origin/${defaultBranch}.`
      }
    } else {
      await gitRun(dir, ['pull', '--ff-only', '-q'], timeout)
    }

    const head = await readPackHeadInfo(dir, timeout)
    return { slug, url, dir, ...head, ...(recoveryNote ? { recoveryNote } : {}) }
  }

  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true })
  }
  await execFileAsync('git', ['clone', '-q', url, dir], {
    timeout,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
  })
  const head = await readPackHeadInfo(dir, timeout)
  return { slug, url, dir, ...head }
}
