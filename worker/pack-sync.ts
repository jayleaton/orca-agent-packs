import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { slugify } from './pack-parser'

const execFileAsync = promisify(execFile)

export const PACKS_ROOT_NAME = '.orca-packs'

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

export function packSlugFromUrl(url: string): string {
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

export function normalizePackGitUrl(url: string): string {
  const trimmed = url.trim()
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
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

export async function syncPackGitRepo(
  rawUrl: string,
  options: { home?: string; timeoutMs?: number } = {}
): Promise<{ slug: string; url: string; dir: string }> {
  const url = normalizePackGitUrl(rawUrl)
  const slug = packSlugFromUrl(url)
  const baseDir = localPacksBaseDir(options.home)
  const dir = join(baseDir, slug)
  const timeout = options.timeoutMs ?? 30_000

  mkdirSync(baseDir, { recursive: true })
  if (existsSync(join(dir, '.git'))) {
    await execFileAsync('git', ['-C', dir, 'pull', '--ff-only', '-q'], { timeout })
  } else {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
    await execFileAsync('git', ['clone', '--depth', '1', '-q', url, dir], { timeout })
  }
  return { slug, url, dir }
}
