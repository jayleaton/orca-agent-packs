import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { UpstreamFileUpdate, UpstreamUpdatePolicy } from '../src/protocol'
import {
  createPrivateGitHubRepo,
  getGitHubRepoAccess,
  parseGitHubOwnerRepo,
  type CreatedGitHubRepo
} from './github-api'
import { slugify } from './pack-parser'
import {
  detectPackSourceKind,
  localPackDir,
  localPacksBaseDir,
  normalizePackGitUrl,
  packSlugFromUrl
} from './pack-sync'
import { isStarterPackUrl } from './starter-pack'
import { commitAndPushPackChanges } from './pack-writer'

const execFileAsync = promisify(execFile)

export const PACK_META_FILENAME = '.orca-pack.json'

export interface BotProjectLinkRecord {
  projectName: string
  repoPath?: string
  host?: string
  botName?: string
  templateSlug?: string
}

export interface PackMeta {
  upstreamUrl?: string
  updatePolicy: UpstreamUpdatePolicy
  pinnedAgents: string[]
  pinnedBots: string[]
  lastUpstreamSha?: string
  skippedUpstreamSha?: string
  botProjectLinks?: Record<string, BotProjectLinkRecord>
}

const DEFAULT_PACK_META: PackMeta = {
  updatePolicy: 'notify',
  pinnedAgents: [],
  pinnedBots: []
}

function localMetaStorePath(home = homedir()): string {
  return join(localPacksBaseDir(home), '.pack-meta.json')
}

function pendingBotLinksStorePath(home = homedir()): string {
  return join(localPacksBaseDir(home), '.pending-bot-links.json')
}

function readPendingBotLinksStore(
  home = homedir()
): Record<string, Record<string, BotProjectLinkRecord>> {
  const p = pendingBotLinksStorePath(home)
  if (!existsSync(p)) return {}
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, Record<string, BotProjectLinkRecord>>
    }
  } catch {
    // Ignore corrupt pending links cache.
  }
  return {}
}

function writePendingBotLinksStore(
  store: Record<string, Record<string, BotProjectLinkRecord>>,
  home = homedir()
): void {
  mkdirSync(localPacksBaseDir(home), { recursive: true })
  writeFileSync(pendingBotLinksStorePath(home), `${JSON.stringify(store, null, 2)}\n`, 'utf8')
}

export function queuePendingBotProjectLink(
  packSlug: string,
  botFolder: string,
  link: BotProjectLinkRecord,
  home = homedir()
): void {
  const store = readPendingBotLinksStore(home)
  store[packSlug] = { ...(store[packSlug] ?? {}), [botFolder]: link }
  writePendingBotLinksStore(store, home)
}

export function clearPendingBotProjectLinks(
  packSlug: string,
  botFolders?: readonly string[],
  home = homedir()
): void {
  const store = readPendingBotLinksStore(home)
  const existing = store[packSlug]
  if (!existing) return
  if (!botFolders) {
    delete store[packSlug]
  } else {
    for (const folder of botFolders) delete existing[folder]
    if (Object.keys(existing).length === 0) delete store[packSlug]
  }
  writePendingBotLinksStore(store, home)
}

export function readPendingBotProjectLinks(
  packSlug: string,
  home = homedir()
): Record<string, BotProjectLinkRecord> {
  return { ...(readPendingBotLinksStore(home)[packSlug] ?? {}) }
}

function readLocalMetaStore(home = homedir()): Record<string, Partial<PackMeta>> {
  const p = localMetaStorePath(home)
  if (!existsSync(p)) return {}
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, Partial<PackMeta>>
    }
  } catch {
    // Ignore corrupt local meta cache.
  }
  return {}
}

function writeLocalMetaEntry(packSlug: string, meta: PackMeta, home = homedir()): void {
  const store = readLocalMetaStore(home)
  store[packSlug] = meta
  mkdirSync(localPacksBaseDir(home), { recursive: true })
  writeFileSync(localMetaStorePath(home), `${JSON.stringify(store, null, 2)}\n`, 'utf8')
}

function normalizePolicy(raw: unknown): UpstreamUpdatePolicy {
  return raw === 'auto' || raw === 'notify' || raw === 'off' ? raw : 'notify'
}

function normalizeSlugList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return Array.from(
    new Set(raw.filter((v): v is string => typeof v === 'string').map((v) => slugify(v)).filter(Boolean))
  ).sort()
}

export function readPackMeta(packDir: string, packSlug: string, home = homedir()): PackMeta {
  const localCached = readLocalMetaStore(home)[packSlug] ?? {}
  let repoMeta: Partial<PackMeta> = {}
  const repoFile = join(packDir, PACK_META_FILENAME)
  if (existsSync(repoFile)) {
    try {
      const parsed = JSON.parse(readFileSync(repoFile, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        repoMeta = parsed as Partial<PackMeta>
      }
    } catch {
      // Ignore malformed .orca-pack.json.
    }
  }
  // Repo .orca-pack.json is the portable cross-device source of truth; local cache fills defaults.
  const merged = { ...localCached, ...repoMeta }
  const upstreamUrl =
    typeof merged.upstreamUrl === 'string' && merged.upstreamUrl.trim()
      ? normalizePackGitUrl(merged.upstreamUrl)
      : undefined
  const baseBotProjectLinks =
    merged.botProjectLinks && typeof merged.botProjectLinks === 'object' && !Array.isArray(merged.botProjectLinks)
      ? merged.botProjectLinks
      : undefined
  const pendingBotLinks = readPendingBotProjectLinks(packSlug, home)
  const mergedBotProjectLinks =
    baseBotProjectLinks || Object.keys(pendingBotLinks).length > 0
      ? { ...(baseBotProjectLinks ?? {}), ...pendingBotLinks }
      : undefined
  return {
    ...(upstreamUrl ? { upstreamUrl } : {}),
    updatePolicy: normalizePolicy(merged.updatePolicy ?? DEFAULT_PACK_META.updatePolicy),
    pinnedAgents: normalizeSlugList(merged.pinnedAgents),
    pinnedBots: normalizeSlugList(merged.pinnedBots),
    ...(typeof merged.lastUpstreamSha === 'string' && merged.lastUpstreamSha.trim()
      ? { lastUpstreamSha: merged.lastUpstreamSha.trim() }
      : {}),
    ...(typeof merged.skippedUpstreamSha === 'string' && merged.skippedUpstreamSha.trim()
      ? { skippedUpstreamSha: merged.skippedUpstreamSha.trim() }
      : {}),
    ...(mergedBotProjectLinks && Object.keys(mergedBotProjectLinks).length > 0
      ? { botProjectLinks: mergedBotProjectLinks }
      : {})
  }
}

export function serializePackMeta(meta: PackMeta): string {
  const clean: Record<string, unknown> = {}
  if (meta.upstreamUrl) clean.upstreamUrl = meta.upstreamUrl
  clean.updatePolicy = normalizePolicy(meta.updatePolicy)
  clean.pinnedAgents = normalizeSlugList(meta.pinnedAgents)
  clean.pinnedBots = normalizeSlugList(meta.pinnedBots)
  if (meta.lastUpstreamSha) clean.lastUpstreamSha = meta.lastUpstreamSha
  if (meta.skippedUpstreamSha) clean.skippedUpstreamSha = meta.skippedUpstreamSha
  if (meta.botProjectLinks && Object.keys(meta.botProjectLinks).length > 0) {
    clean.botProjectLinks = meta.botProjectLinks
  }
  return `${JSON.stringify(clean, null, 2)}\n`
}

export async function savePackMeta(args: {
  packDir: string
  packSlug: string
  packUrl: string
  patch: Partial<PackMeta>
  commitMsg?: string
  home?: string
}): Promise<{ meta: PackMeta; pushed: boolean; error?: string }> {
  const home = args.home ?? homedir()
  const current = readPackMeta(args.packDir, args.packSlug, home)
  const next: PackMeta = {
    ...current,
    ...args.patch,
    updatePolicy: normalizePolicy(args.patch.updatePolicy ?? current.updatePolicy),
    pinnedAgents: normalizeSlugList(args.patch.pinnedAgents ?? current.pinnedAgents),
    pinnedBots: normalizeSlugList(args.patch.pinnedBots ?? current.pinnedBots)
  }
  if (!next.upstreamUrl) delete next.upstreamUrl
  if (!next.lastUpstreamSha) delete next.lastUpstreamSha
  if (!next.skippedUpstreamSha) delete next.skippedUpstreamSha

  writeLocalMetaEntry(args.packSlug, next, home)
  if (isStarterPackUrl(args.packUrl)) {
    return { meta: next, pushed: false }
  }
  const res = await commitAndPushPackChanges({
    packDir: args.packDir,
    packUrl: args.packUrl,
    writes: [{ relPath: PACK_META_FILENAME, content: serializePackMeta(next) }],
    commitMsg: args.commitMsg ?? 'Update pack sync settings (.orca-pack.json)',
    prBranchPrefix: 'pack-meta',
    prBody: 'Updated `.orca-pack.json` settings from the Orca Agent Packs panel.'
  })
  return { meta: next, pushed: res.pushed, ...(res.error ? { error: res.error } : {}) }
}

export async function retryPendingBotProjectLinks(args: {
  packDir: string
  packSlug: string
  packUrl: string
  home?: string
}): Promise<{ retried: boolean; pushed: boolean; folders: string[]; error?: string }> {
  const home = args.home ?? homedir()
  const pending = readPendingBotProjectLinks(args.packSlug, home)
  const folders = Object.keys(pending)
  if (folders.length === 0 || isStarterPackUrl(args.packUrl)) {
    return { retried: false, pushed: true, folders: [] }
  }
  const current = readPackMeta(args.packDir, args.packSlug, home)
  const nextLinks = { ...(current.botProjectLinks ?? {}), ...pending }
  const label = folders.length === 1 ? folders[0] : `${folders.length} bots`
  const saved = await savePackMeta({
    packDir: args.packDir,
    packSlug: args.packSlug,
    packUrl: args.packUrl,
    patch: { botProjectLinks: nextLinks },
    commitMsg: `Sync pending bot project link (${label})`,
    home
  })
  if (saved.pushed) {
    clearPendingBotProjectLinks(args.packSlug, folders, home)
    return { retried: true, pushed: true, folders }
  }
  return {
    retried: true,
    pushed: false,
    folders,
    ...(saved.error ? { error: saved.error } : {})
  }
}

async function gitIn(
  dir: string,
  args: string[],
  timeout = 25_000
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', dir, ...args], {
    timeout,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
  })
}

async function resolveRemoteDefaultBranch(
  dir: string,
  remoteName: string
): Promise<string> {
  try {
    const { stdout } = await gitIn(dir, ['symbolic-ref', '--short', `refs/remotes/${remoteName}/HEAD`])
    const trimmed = stdout.trim()
    if (trimmed.startsWith(`${remoteName}/`)) return trimmed.slice(`${remoteName}/`.length)
  } catch {
    // Try common defaults below.
  }
  for (const candidate of ['main', 'master']) {
    try {
      await gitIn(dir, ['rev-parse', '--verify', `refs/remotes/${remoteName}/${candidate}`])
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  try {
    const { stdout } = await gitIn(dir, ['ls-remote', '--symref', remoteName, 'HEAD'])
    const m = /ref:\s+refs\/heads\/(\S+)\s+HEAD/.exec(stdout)
    if (m?.[1]) return m[1]
  } catch {
    // Fallback.
  }
  return 'main'
}

export async function detectPackWriteAccess(
  packUrl: string,
  packDir: string
): Promise<{ canPush: boolean; isGitHub: boolean }> {
  if (isStarterPackUrl(packUrl)) {
    return { canPush: false, isGitHub: false }
  }
  if (detectPackSourceKind(packUrl) === 'local') {
    return { canPush: true, isGitHub: false }
  }
  const gh = parseGitHubOwnerRepo(packUrl)
  if (gh) {
    const access = await getGitHubRepoAccess(packUrl, packDir)
    if (access) {
      return { canPush: access.canPush, isGitHub: true }
    }
    return { canPush: false, isGitHub: true }
  }
  // Local bare/file path remotes (e.g. unit tests) or non-GitHub hosts rely on git credentials at push time.
  if (existsSync(packUrl) || packUrl.startsWith('file://')) {
    return { canPush: true, isGitHub: false }
  }
  return { canPush: true, isGitHub: false }
}

function classifyPackPath(relPath: string): {
  itemKind: 'agent' | 'bot' | 'skill' | 'other'
  itemSlug?: string
} {
  const norm = relPath.replace(/\\/g, '/')
  const agentMatch = /^agents\/([^/]+)\//i.exec(norm)
  if (agentMatch) return { itemKind: 'agent', itemSlug: slugify(agentMatch[1]) }
  const botMatch = /^bots\/([^/]+)\//i.exec(norm)
  if (botMatch) return { itemKind: 'bot', itemSlug: slugify(botMatch[1]) }
  const skillMatch = /^skills\/([^/]+)\//i.exec(norm)
  if (skillMatch) return { itemKind: 'skill', itemSlug: slugify(skillMatch[1]) }
  return { itemKind: 'other' }
}

async function gitShowFile(dir: string, rev: string, relPath: string): Promise<string | null> {
  try {
    const { stdout } = await gitIn(dir, ['show', `${rev}:${relPath}`])
    return stdout
  } catch {
    return null
  }
}

async function threeWayMergeText(
  ours: string,
  base: string,
  theirs: string
): Promise<{ merged: string; hasConflict: boolean }> {
  const tmp = mkdtempSync(join(tmpdir(), 'orca-pack-merge-'))
  try {
    const oursPath = join(tmp, 'ours')
    const basePath = join(tmp, 'base')
    const theirsPath = join(tmp, 'theirs')
    writeFileSync(oursPath, ours, 'utf8')
    writeFileSync(basePath, base, 'utf8')
    writeFileSync(theirsPath, theirs, 'utf8')
    try {
      const { stdout } = await execFileAsync('git', ['merge-file', '-p', oursPath, basePath, theirsPath], {
        timeout: 10_000
      })
      return { merged: stdout, hasConflict: false }
    } catch (err) {
      const e = err as { code?: number; stdout?: string }
      if (typeof e.code === 'number' && e.code > 0) {
        return { merged: e.stdout ?? ours, hasConflict: true }
      }
      return { merged: ours, hasConflict: true }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

interface AnalyzedUpstreamFile extends UpstreamFileUpdate {
  resolvedContent?: string | null // null => delete file
  theirsContent?: string | null
}

async function analyzeUpstreamDiff(args: {
  packDir: string
  meta: PackMeta
}): Promise<{
  upstreamBranch: string
  upstreamHeadSha: string
  baseSha: string
  files: AnalyzedUpstreamFile[]
}> {
  const { packDir, meta } = args
  if (!meta.upstreamUrl) {
    throw new Error('Pack has no upstream URL configured.')
  }

  // Ensure `upstream` remote points to meta.upstreamUrl.
  try {
    const { stdout } = await gitIn(packDir, ['remote', 'get-url', 'upstream'])
    if (stdout.trim() !== meta.upstreamUrl) {
      await gitIn(packDir, ['remote', 'set-url', 'upstream', meta.upstreamUrl])
    }
  } catch {
    await gitIn(packDir, ['remote', 'add', 'upstream', meta.upstreamUrl])
  }

  await gitIn(packDir, ['fetch', 'upstream', '--prune', '-q'], 30_000)
  const upstreamBranch = await resolveRemoteDefaultBranch(packDir, 'upstream')
  const upstreamRef = `upstream/${upstreamBranch}`
  const upstreamHeadSha = (await gitIn(packDir, ['rev-parse', upstreamRef])).stdout.trim()

  let baseSha = ''
  if (meta.lastUpstreamSha) {
    try {
      await gitIn(packDir, ['cat-file', '-e', `${meta.lastUpstreamSha}^{commit}`])
      baseSha = meta.lastUpstreamSha
    } catch {
      baseSha = ''
    }
  }
  if (!baseSha) {
    try {
      baseSha = (await gitIn(packDir, ['merge-base', 'HEAD', upstreamRef])).stdout.trim()
    } catch {
      baseSha = (await gitIn(packDir, ['rev-parse', 'HEAD'])).stdout.trim()
    }
  }

  if (baseSha === upstreamHeadSha) {
    return { upstreamBranch, upstreamHeadSha, baseSha, files: [] }
  }

  const { stdout: statusLines } = await gitIn(packDir, [
    'diff',
    '--name-status',
    `${baseSha}..${upstreamRef}`
  ])

  const files: AnalyzedUpstreamFile[] = []
  for (const rawLine of statusLines.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    const rawCode = parts[0] ?? ''
    const code = rawCode[0] as 'A' | 'M' | 'D' | 'R'
    const relPath = code === 'R' ? parts[2] : parts[1]
    if (!relPath || relPath === PACK_META_FILENAME) continue

    const status: 'A' | 'M' | 'D' = code === 'D' ? 'D' : code === 'A' ? 'A' : 'M'
    const { itemKind, itemSlug } = classifyPackPath(relPath)
    const pinned = Boolean(
      (itemKind === 'agent' && itemSlug && meta.pinnedAgents.includes(itemSlug)) ||
        (itemKind === 'bot' && itemSlug && meta.pinnedBots.includes(itemSlug))
    )

    const [baseContent, oursContent, theirsContent] = await Promise.all([
      gitShowFile(packDir, baseSha, relPath),
      gitShowFile(packDir, 'HEAD', relPath),
      gitShowFile(packDir, upstreamRef, relPath)
    ])

    // Already identical to HEAD -> nothing to update.
    if (oursContent === theirsContent) continue

    let hasConflict = false
    let resolvedContent: string | null | undefined = theirsContent

    const userModified = oursContent !== baseContent
    if (userModified) {
      if (theirsContent === null) {
        // Upstream deleted a file the user edited -> conflict, never overwrite.
        hasConflict = true
        resolvedContent = undefined
      } else if (oursContent === null) {
        // User deleted a file upstream modified -> conflict, never overwrite.
        hasConflict = true
        resolvedContent = undefined
      } else {
        const merged = await threeWayMergeText(oursContent, baseContent ?? '', theirsContent)
        hasConflict = merged.hasConflict
        resolvedContent = merged.hasConflict ? undefined : merged.merged
      }
    }

    let diff = ''
    try {
      const { stdout } = await gitIn(packDir, ['diff', '--no-color', 'HEAD', upstreamRef, '--', relPath])
      diff = stdout.length > 4000 ? `${stdout.slice(0, 3980)}\n… (diff truncated)` : stdout
    } catch {
      diff = ''
    }

    files.push({
      path: relPath,
      status,
      itemKind,
      ...(itemSlug ? { itemSlug } : {}),
      pinned,
      hasConflict,
      diff,
      resolvedContent,
      theirsContent
    })
  }

  return { upstreamBranch, upstreamHeadSha, baseSha, files }
}

export interface UpstreamCheckResult {
  meta: PackMeta
  upstreamHeadSha?: string
  updates: UpstreamFileUpdate[]
  skipped: boolean
  autoAppliedPaths?: string[]
  error?: string
}

export async function checkUpstreamUpdates(args: {
  packDir: string
  packSlug: string
  packUrl: string
  home?: string
}): Promise<UpstreamCheckResult> {
  const home = args.home ?? homedir()
  const meta = readPackMeta(args.packDir, args.packSlug, home)
  if (!meta.upstreamUrl || meta.updatePolicy === 'off') {
    return { meta, updates: [], skipped: false }
  }
  if (!existsSync(join(args.packDir, '.git'))) {
    return { meta, updates: [], skipped: false }
  }

  try {
    const analyzed = await analyzeUpstreamDiff({ packDir: args.packDir, meta })
    if (analyzed.files.length === 0) {
      return { meta, upstreamHeadSha: analyzed.upstreamHeadSha, updates: [], skipped: false }
    }

    if (meta.updatePolicy === 'auto') {
      const autoEligible = analyzed.files.filter((f) => !f.pinned && !f.hasConflict)
      if (autoEligible.length > 0) {
        const applied = await applyUpstreamUpdates({
          packDir: args.packDir,
          packSlug: args.packSlug,
          packUrl: args.packUrl,
          home
        })
        const refreshed = await analyzeUpstreamDiff({
          packDir: args.packDir,
          meta: readPackMeta(args.packDir, args.packSlug, home)
        })
        return {
          meta: readPackMeta(args.packDir, args.packSlug, home),
          upstreamHeadSha: refreshed.upstreamHeadSha,
          updates: refreshed.files.map(stripInternalFields),
          skipped: false,
          autoAppliedPaths: applied.appliedPaths
        }
      }
    }

    const skipped = Boolean(
      meta.skippedUpstreamSha && meta.skippedUpstreamSha === analyzed.upstreamHeadSha
    )
    return {
      meta,
      upstreamHeadSha: analyzed.upstreamHeadSha,
      updates: analyzed.files.map(stripInternalFields),
      skipped
    }
  } catch (error) {
    return {
      meta,
      updates: [],
      skipped: false,
      error: error instanceof Error ? error.message.split('\n')[0] : String(error)
    }
  }
}

function stripInternalFields(file: AnalyzedUpstreamFile): UpstreamFileUpdate {
  return {
    path: file.path,
    status: file.status,
    itemKind: file.itemKind,
    ...(file.itemSlug ? { itemSlug: file.itemSlug } : {}),
    pinned: file.pinned,
    hasConflict: file.hasConflict,
    diff: file.diff
  }
}

export interface ApplyUpstreamResult {
  appliedPaths: string[]
  skippedPinned: string[]
  conflictsRemaining: string[]
  pushed: boolean
  commitSha?: string
  message: string
}

export async function applyUpstreamUpdates(args: {
  packDir: string
  packSlug: string
  packUrl: string
  paths?: string[]
  conflictResolution?: 'keep-mine' | 'use-upstream'
  home?: string
}): Promise<ApplyUpstreamResult> {
  const home = args.home ?? homedir()
  const meta = readPackMeta(args.packDir, args.packSlug, home)
  const analyzed = await analyzeUpstreamDiff({ packDir: args.packDir, meta })

  const filterSet = args.paths && args.paths.length > 0 ? new Set(args.paths) : null
  const targets = filterSet ? analyzed.files.filter((f) => filterSet.has(f.path)) : analyzed.files

  const writes: { relPath: string; content: string }[] = []
  const deletes: string[] = []
  const appliedPaths: string[] = []
  const skippedPinned: string[] = []
  const conflictsRemaining: string[] = []

  for (const file of targets) {
    if (file.pinned) {
      skippedPinned.push(file.path)
      continue
    }
    if (file.hasConflict) {
      if (args.conflictResolution === 'use-upstream') {
        if (file.theirsContent === null || file.theirsContent === undefined) {
          deletes.push(file.path)
        } else {
          writes.push({ relPath: file.path, content: file.theirsContent })
        }
        appliedPaths.push(file.path)
      } else if (args.conflictResolution === 'keep-mine') {
        appliedPaths.push(file.path)
      } else {
        conflictsRemaining.push(file.path)
      }
      continue
    }
    if (file.resolvedContent === null) {
      deletes.push(file.path)
      appliedPaths.push(file.path)
    } else if (typeof file.resolvedContent === 'string') {
      writes.push({ relPath: file.path, content: file.resolvedContent })
      appliedPaths.push(file.path)
    }
  }

  // Any non-pinned conflicts outside the filter still count as unresolved.
  for (const file of analyzed.files) {
    if (!file.pinned && file.hasConflict && (!filterSet || !filterSet.has(file.path))) {
      if (!conflictsRemaining.includes(file.path)) {
        conflictsRemaining.push(file.path)
      }
    }
  }

  const nextMeta: PackMeta = { ...meta }
  if (conflictsRemaining.length === 0 && !filterSet) {
    nextMeta.lastUpstreamSha = analyzed.upstreamHeadSha
    delete nextMeta.skippedUpstreamSha
  } else if (conflictsRemaining.length === 0 && targets.length === analyzed.files.length) {
    nextMeta.lastUpstreamSha = analyzed.upstreamHeadSha
    delete nextMeta.skippedUpstreamSha
  }

  if (writes.length === 0 && deletes.length === 0 && nextMeta.lastUpstreamSha === meta.lastUpstreamSha) {
    if (conflictsRemaining.length > 0) {
      return {
        appliedPaths: [],
        skippedPinned,
        conflictsRemaining,
        pushed: false,
        message: `${conflictsRemaining.length} conflicting file(s) need your choice (Keep mine or Use upstream).`
      }
    }
    return {
      appliedPaths: [],
      skippedPinned,
      conflictsRemaining: [],
      pushed: true,
      message:
        skippedPinned.length > 0
          ? `Skipped ${skippedPinned.length} pinned item(s); nothing else to merge.`
          : 'Already up to date with upstream.'
    }
  }

  writes.push({ relPath: PACK_META_FILENAME, content: serializePackMeta(nextMeta) })
  writeLocalMetaEntry(args.packSlug, nextMeta, home)

  const shortUp = analyzed.upstreamHeadSha.slice(0, 7)
  const commitMsg = `Merge upstream updates (${shortUp}): ${appliedPaths.length} file(s)`
  const res = await commitAndPushPackChanges({
    packDir: args.packDir,
    packUrl: args.packUrl,
    writes,
    deletes,
    commitMsg,
    prBranchPrefix: 'upstream-merge',
    prBody: `Merged ${appliedPaths.length} file(s) from upstream \`${meta.upstreamUrl}\` (${shortUp}).`
  })

  const parts: string[] = []
  if (appliedPaths.length > 0) parts.push(`Merged ${appliedPaths.length} file(s)`)
  if (skippedPinned.length > 0) parts.push(`skipped ${skippedPinned.length} pinned`)
  if (conflictsRemaining.length > 0) parts.push(`${conflictsRemaining.length} conflict(s) kept untouched`)

  return {
    appliedPaths,
    skippedPinned,
    conflictsRemaining,
    pushed: res.pushed,
    commitSha: res.commitSha,
    message: res.pushed
      ? `${parts.join('; ')} and pushed to ${args.packSlug}.`
      : `${parts.join('; ')} locally, but push failed (${res.error ?? 'offline'}).`
  }
}

export async function skipUpstreamUpdates(args: {
  packDir: string
  packSlug: string
  packUrl: string
  home?: string
}): Promise<{ meta: PackMeta; skippedSha?: string; pushed: boolean }> {
  const home = args.home ?? homedir()
  const meta = readPackMeta(args.packDir, args.packSlug, home)
  const analyzed = await analyzeUpstreamDiff({ packDir: args.packDir, meta })
  const saved = await savePackMeta({
    packDir: args.packDir,
    packSlug: args.packSlug,
    packUrl: args.packUrl,
    patch: { skippedUpstreamSha: analyzed.upstreamHeadSha },
    commitMsg: `Skip upstream update ${analyzed.upstreamHeadSha.slice(0, 7)}`,
    home
  })
  return { meta: saved.meta, skippedSha: analyzed.upstreamHeadSha, pushed: saved.pushed }
}

export interface MakePackMineResult {
  newUrl: string
  newPackSlug: string
  newPackDir: string
  upstreamUrl: string
  commitSha?: string
  message: string
}

export async function makePackMine(args: {
  packDir: string
  packSlug: string
  upstreamUrl: string
  repoName?: string
  targetUrl?: string
  home?: string
  createRepoFn?: (opts: { name: string; description: string; cwd: string }) => Promise<CreatedGitHubRepo>
}): Promise<MakePackMineResult> {
  const home = args.home ?? homedir()
  const upstreamUrl = normalizePackGitUrl(args.upstreamUrl)
  if (!existsSync(join(args.packDir, '.git'))) {
    throw new Error(`Pack "${args.packSlug}" is not cloned yet. Sync packs first.`)
  }

  let created: CreatedGitHubRepo
  if (args.targetUrl?.trim()) {
    const cleanTarget = normalizePackGitUrl(args.targetUrl)
    const targetSlug = packSlugFromUrl(cleanTarget)
    created = {
      owner: 'custom',
      repo: targetSlug,
      cloneUrl: cleanTarget,
      htmlUrl: cleanTarget
    }
  } else {
    const parsed = parseGitHubOwnerRepo(upstreamUrl)
    const baseName = slugify(args.repoName || (parsed ? `${parsed.repo}-mine` : `${args.packSlug}-mine`))
    const desiredName = baseName || 'my-agent-pack'

    const createFn = args.createRepoFn ?? createPrivateGitHubRepo
    try {
      created = await createFn({
        name: desiredName,
        description: `Personal Orca Agent Pack based on ${upstreamUrl}`,
        cwd: args.packDir
      })
    } catch (err) {
      // If default name already exists (422), retry once with a short timestamp suffix unless user specified repoName.
      const msg = err instanceof Error ? err.message : String(err)
      if (!args.repoName && /422|already exists/i.test(msg)) {
        created = await createFn({
          name: `${desiredName}-${Date.now().toString(36).slice(-4)}`,
          description: `Personal Orca Agent Pack based on ${upstreamUrl}`,
          cwd: args.packDir
        })
      } else {
        throw err
      }
    }
  }

  const defaultBranch = await resolveRemoteDefaultBranch(args.packDir, 'origin')
  const upstreamHeadSha = (await gitIn(args.packDir, ['rev-parse', 'HEAD'])).stdout.trim()

  // Push full template history to the new private repo.
  await gitIn(args.packDir, ['push', created.cloneUrl, `HEAD:refs/heads/${defaultBranch}`], 30_000)

  const newUrl = created.cloneUrl
  const newPackSlug = packSlugFromUrl(newUrl)
  const newPackDir = localPackDir(newPackSlug, home)
  if (existsSync(newPackDir)) {
    rmSync(newPackDir, { recursive: true, force: true })
  }
  mkdirSync(localPacksBaseDir(home), { recursive: true })
  await execFileAsync('git', ['clone', '-q', newUrl, newPackDir], {
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })
  await gitIn(newPackDir, ['remote', 'add', 'upstream', upstreamUrl]).catch(() => undefined)

  const initialMeta: PackMeta = {
    upstreamUrl,
    updatePolicy: 'notify',
    pinnedAgents: [],
    pinnedBots: [],
    lastUpstreamSha: upstreamHeadSha
  }
  const metaSave = await savePackMeta({
    packDir: newPackDir,
    packSlug: newPackSlug,
    packUrl: newUrl,
    patch: initialMeta,
    commitMsg: `Initialize personal pack from upstream (${upstreamHeadSha.slice(0, 7)})`,
    home
  })
  const finalSha = (await gitIn(newPackDir, ['rev-parse', '--short', 'HEAD'])).stdout.trim()

  return {
    newUrl,
    newPackSlug,
    newPackDir,
    upstreamUrl,
    commitSha: finalSha || undefined,
    message: metaSave.pushed
      ? `Created private pack "${created.owner}/${created.repo}" (${finalSha}) tracking upstream ${upstreamUrl}.`
      : `Created private pack "${created.owner}/${created.repo}", but failed to push .orca-pack.json (${metaSave.error ?? 'unknown'}).`
  }
}
