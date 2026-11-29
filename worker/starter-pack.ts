import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { slugify, validatePackDir, type PackValidationResult } from './pack-parser'

const execFileAsync = promisify(execFile)

export const STARTER_PACK_URL = 'builtin:starter-pack'
export const STARTER_PACK_SLUG = 'starter-pack'

export function isStarterPackUrl(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase()
  return trimmed === STARTER_PACK_URL || trimmed === STARTER_PACK_SLUG
}

function resolveWorkerDir(): string {
  if (typeof __dirname === 'string' && __dirname) {
    return __dirname
  }
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    return process.cwd()
  }
}

export function resolveStarterPackDir(): string {
  const workerDir = resolveWorkerDir()
  const candidates = [
    resolve(workerDir, '..', 'starter-pack'),
    resolve(workerDir, 'starter-pack'),
    resolve(process.cwd(), 'plugin', 'starter-pack'),
    resolve(process.cwd(), 'starter-pack')
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, '.orca-pack.json'))) {
      return candidate
    }
  }
  return candidates[0]
}

export function defaultNewPackDir(name: string, home = homedir()): string {
  const slug = slugify(name) || 'my-agent-pack'
  const docsDir = join(home, 'Documents')
  if (existsSync(docsDir)) {
    return join(docsDir, 'agent-packs', slug)
  }
  return join(home, 'agent-packs', slug)
}

export interface ScaffoldPackResult {
  dir: string
  slug: string
  name: string
  gitInitialized: boolean
  commitSha?: string
  validation: PackValidationResult
}

export async function scaffoldNewPack(opts: {
  name: string
  targetDir?: string
  initGit?: boolean
  home?: string
  starterDir?: string
}): Promise<ScaffoldPackResult> {
  const home = opts.home ?? homedir()
  const cleanName = opts.name.trim()
  const slug = slugify(cleanName)
  if (!slug) {
    throw new Error('Pack name is required (use letters, numbers, or hyphens).')
  }

  const rawTarget = opts.targetDir?.trim()
  const expandedTarget = rawTarget
    ? rawTarget.startsWith('~/') || rawTarget === '~'
      ? join(home, rawTarget.slice(2))
      : resolve(rawTarget)
    : defaultNewPackDir(slug, home)

  if (existsSync(expandedTarget)) {
    const entries = readdirSync(expandedTarget).filter((e) => e !== '.DS_Store')
    if (entries.length > 0) {
      throw new Error(`Target folder already exists and is not empty: ${expandedTarget}`)
    }
  }

  const templateDir = opts.starterDir ?? resolveStarterPackDir()
  if (!existsSync(templateDir)) {
    throw new Error(`Bundled starter pack template not found at ${templateDir}`)
  }

  mkdirSync(expandedTarget, { recursive: true })
  cpSync(templateDir, expandedTarget, { recursive: true })

  // Personalize .orca-pack.json and README.md for the new pack.
  const metaPath = join(expandedTarget, '.orca-pack.json')
  let meta: Record<string, unknown> = {}
  if (existsSync(metaPath)) {
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    } catch {
      meta = {}
    }
  }
  meta.name = cleanName
  meta.version = '0.1.0'
  meta.updatePolicy = 'notify'
  meta.pinnedAgents = []
  meta.pinnedBots = []
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')

  const readmeContent = [
    `# ${cleanName}`,
    '',
    'An Orca Agent Pack containing reusable agents, bot templates, and skills.',
    '',
    '## Structure',
    '',
    '```text',
    'agents/<slug>/agent.md   # Named agent definitions',
    'bots/<slug>/bot.md       # Bot templates (pack-bot, captain, ...)',
    'skills/<slug>/SKILL.md   # Shared skills referenced by agents and bots',
    '.orca-pack.json          # Pack metadata and sync settings',
    '```',
    '',
    'Edit files here or directly from the **Agent Packs** panel in Orca. Push this folder to any Git host to share or sync across machines.',
    ''
  ].join('\n')
  writeFileSync(join(expandedTarget, 'README.md'), readmeContent, 'utf8')

  let gitInitialized = false
  let commitSha: string | undefined
  if (opts.initGit !== false) {
    try {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: expandedTarget, timeout: 10_000, env }).catch(() =>
        execFileAsync('git', ['init'], { cwd: expandedTarget, timeout: 10_000, env })
      )
      await execFileAsync('git', ['add', '-A'], { cwd: expandedTarget, timeout: 10_000, env })
      const nameCheck = await execFileAsync('git', ['config', 'user.name'], {
        cwd: expandedTarget,
        timeout: 5_000,
        env
      }).catch(() => ({ stdout: '' }))
      const emailCheck = await execFileAsync('git', ['config', 'user.email'], {
        cwd: expandedTarget,
        timeout: 5_000,
        env
      }).catch(() => ({ stdout: '' }))
      const commitArgs: string[] = []
      if (!nameCheck.stdout.trim()) commitArgs.push('-c', 'user.name=Orca Agent Packs')
      if (!emailCheck.stdout.trim()) commitArgs.push('-c', 'user.email=agent-packs@local')
      commitArgs.push('commit', '-m', `Initialize ${cleanName} agent pack`)
      await execFileAsync('git', commitArgs, { cwd: expandedTarget, timeout: 10_000, env })
      const headRes = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: expandedTarget,
        timeout: 5_000,
        env
      }).catch(() => ({ stdout: '' }))
      commitSha = headRes.stdout.trim() || undefined
      gitInitialized = true
    } catch {
      gitInitialized = false
    }
  }

  const validation = validatePackDir(expandedTarget)
  if (!validation.valid) {
    throw new Error(`Scaffolded pack failed validation: ${validation.errors.join('; ')}`)
  }

  return {
    dir: expandedTarget,
    slug,
    name: cleanName,
    gitInitialized,
    ...(commitSha ? { commitSha } : {}),
    validation
  }
}
