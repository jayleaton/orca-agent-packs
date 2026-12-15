import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { BotAutomationSpec, InstalledOrcaBotSummary } from '../src/protocol'

export const BOT_BACKUP_SCHEMA = 1
export const BOT_LINEAGE_FILE = '.orca-pack-backup.json'
export const RELAY_PREFIX = '#orca-agent-packs-relay:v1:'
export const RELAY_REPLY_PREFIX = 'agent-packs-relay:'
export const RELAY_EXPORT_LOG_PREFIX = 'agent-packs-export'
const RELAY_REPLY_MAX_CHARS = 480
const MAX_BACKUP_FILE_BYTES = 1024 * 1024
const STANDBY_BANNER_START = '<!-- orca-bot-standby -->'
const STANDBY_BANNER_END = '<!-- /orca-bot-standby -->'

const ORCA_GENERATED_FILES = new Set(['bot.json', 'AGENTS.md', 'CLAUDE.md', '.orca-pack-sync.json', BOT_LINEAGE_FILE])
const HARNESS_DIRS = new Set(['.agents', '.claude', '.codex', '.opencode', '.git', 'node_modules'])
const SECRET_NAME_RE =
  /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|.*(secret|credential|password|token).*)$/i

export interface HostIdentity {
  runtimeId: string
  name: string
}

export interface BackupFileEntry {
  enc: 'utf8' | 'base64'
  data: string
}

export interface BackupOpenItem {
  number?: number
  title: string
  status: string
  doneMeans?: string
  description?: string
  links: string[]
}

export interface BackupChatDigest {
  title: string
  lastActivityAt?: number
  lastAsked?: string
  lastSaid?: string
  home?: boolean
}

export interface BackupToolSpec {
  name: string
  url?: string
  command?: string
  args?: string[]
  envKeys?: string[]
}

export interface BotBackupSnapshot {
  schema: number
  botKey: string
  epoch: number
  owner: HostIdentity
  botId: string
  botName: string
  agent: string
  templateSlug?: string
  packSlug?: string
  project?: string
  repoPath?: string
  takenAt: number
  fingerprint: string
  files: Record<string, BackupFileEntry>
  skipped: string[]
  automations: BotAutomationSpec[]
  tools: BackupToolSpec[]
  openItems: BackupOpenItem[]
  chats: BackupChatDigest[]
}

export interface OwnershipRecord {
  epoch: number
  owner: HostIdentity
  botName: string
  updatedAt: number
  pausedAutomationIds?: string[]
}

export type OwnershipMap = Record<string, OwnershipRecord>

export interface BotLineage {
  botKey: string
  epoch: number
}

export function botBackupsRoot(home = homedir()): string {
  return join(home, '.orca-packs', 'bot-backups')
}

function readJsonFile<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function safeKeyDir(botKey: string): string {
  return botKey.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export function shortBotKey(botKey: string): string {
  return botKey.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)
}

export function readOwnership(home = homedir()): OwnershipMap {
  const parsed = readJsonFile<OwnershipMap>(join(botBackupsRoot(home), 'ownership.json'), {})
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

export function writeOwnership(map: OwnershipMap, home = homedir()): void {
  writeJsonFile(join(botBackupsRoot(home), 'ownership.json'), map)
}

export function readStoredSnapshot(botKey: string, home = homedir()): BotBackupSnapshot | null {
  const snap = readJsonFile<BotBackupSnapshot | null>(
    join(botBackupsRoot(home), safeKeyDir(botKey), 'snapshot.json'),
    null
  )
  return snap && snap.schema === BOT_BACKUP_SCHEMA && typeof snap.botKey === 'string' ? snap : null
}

export function listStoredSnapshots(home = homedir()): BotBackupSnapshot[] {
  const root = botBackupsRoot(home)
  if (!existsSync(root)) return []
  const out: BotBackupSnapshot[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const snap = readJsonFile<BotBackupSnapshot | null>(join(root, entry.name, 'snapshot.json'), null)
    if (snap && snap.schema === BOT_BACKUP_SCHEMA && typeof snap.botKey === 'string') out.push(snap)
  }
  return out.sort((a, b) => a.botName.localeCompare(b.botName))
}

export function writeStoredSnapshot(snapshot: BotBackupSnapshot, home = homedir()): void {
  writeJsonFile(join(botBackupsRoot(home), safeKeyDir(snapshot.botKey), 'snapshot.json'), snapshot)
}

export function resolveStoredBotKey(key: string, home = homedir()): string | null {
  const ownership = readOwnership(home)
  const candidates = new Set<string>([...Object.keys(ownership), ...listStoredSnapshots(home).map((s) => s.botKey)])
  if (candidates.has(key)) return key
  const lower = key.trim().toLowerCase()
  for (const candidate of candidates) {
    if (shortBotKey(candidate) === key) return candidate
  }
  for (const snap of listStoredSnapshots(home)) {
    if (snap.botName.trim().toLowerCase() === lower) return snap.botKey
  }
  return null
}

export function readBotLineage(botHomeDir: string): BotLineage | null {
  const parsed = readJsonFile<Partial<BotLineage> | null>(join(botHomeDir, BOT_LINEAGE_FILE), null)
  if (!parsed || typeof parsed.botKey !== 'string' || typeof parsed.epoch !== 'number') return null
  return { botKey: parsed.botKey, epoch: parsed.epoch }
}

export function writeBotLineage(botHomeDir: string, lineage: BotLineage): void {
  writeJsonFile(join(botHomeDir, BOT_LINEAGE_FILE), lineage)
}

export function botKeyForInstalledBot(bot: InstalledOrcaBotSummary): string {
  return readBotLineage(bot.folderPath)?.botKey ?? bot.id
}

export function isPackManagedBot(bot: InstalledOrcaBotSummary): boolean {
  return Boolean(bot.syncedBotSlug)
}

export function stripStandbyBanner(soul: string): string {
  const start = soul.indexOf(STANDBY_BANNER_START)
  if (start === -1) return soul
  const end = soul.indexOf(STANDBY_BANNER_END, start)
  if (end === -1) return soul
  return `${soul.slice(0, start)}${soul.slice(end + STANDBY_BANNER_END.length)}`.replace(/^\s+/, '')
}

export function hasStandbyBanner(botHomeDir: string): boolean {
  const soulPath = join(botHomeDir, 'SOUL.md')
  return existsSync(soulPath) && readFileSync(soulPath, 'utf8').includes(STANDBY_BANNER_START)
}

export function writeStandbyBanner(botHomeDir: string, args: { ownerName: string; epoch: number; at: number }): void {
  const soulPath = join(botHomeDir, 'SOUL.md')
  const soul = existsSync(soulPath) ? stripStandbyBanner(readFileSync(soulPath, 'utf8')) : ''
  const banner = [
    STANDBY_BANNER_START,
    `> **STANDBY — this copy was taken over by \`${args.ownerName}\` (epoch ${args.epoch}, ${new Date(args.at).toISOString()}).**`,
    '> Do not run sweeps, dispatch workers, update items, or act on project work from this machine.',
    `> Tell your owner the active copy now runs on \`${args.ownerName}\`. To move it back here, pick this machine under **Take over on** in Agent Packs → Bots → Bot backups & takeover (or \`orca-pack-bot takeover --bot "<name>"\`).`,
    STANDBY_BANNER_END,
    ''
  ].join('\n')
  writeFileSync(soulPath, `${banner}\n${soul}`, 'utf8')
}

export function clearStandbyBanner(botHomeDir: string): boolean {
  const soulPath = join(botHomeDir, 'SOUL.md')
  if (!existsSync(soulPath)) return false
  const soul = readFileSync(soulPath, 'utf8')
  const stripped = stripStandbyBanner(soul)
  if (stripped === soul) return false
  writeFileSync(soulPath, stripped, 'utf8')
  return true
}

/** Orca Run ids only exist on the machine that created them, so backups drop those lines. */
export function stripHostLocalRunIds(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/\brun_id\s*=\s*run_[A-Za-z0-9]+/.test(line))
    .join('\n')
}

function isLikelySecretPath(relPath: string): boolean {
  return relPath.split('/').some((segment) => SECRET_NAME_RE.test(segment))
}

export function collectBotHomeFiles(botHomeDir: string): { files: Record<string, BackupFileEntry>; skipped: string[] } {
  const files: Record<string, BackupFileEntry> = {}
  const skipped: string[] = []
  const walk = (rel: string): void => {
    const abs = rel ? join(botHomeDir, rel) : botHomeDir
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (!rel && (ORCA_GENERATED_FILES.has(entry.name) || HARNESS_DIRS.has(entry.name))) continue
      if (isLikelySecretPath(childRel)) {
        skipped.push(`${childRel} (looks like a secret)`)
        continue
      }
      const childAbs = join(botHomeDir, childRel)
      if (entry.isSymbolicLink()) {
        skipped.push(`${childRel} (symlink)`)
        continue
      }
      const isDir = entry.isDirectory()
      const isFile = entry.isFile()
      if (isDir) {
        walk(childRel)
        continue
      }
      if (!isFile) continue
      const size = statSync(childAbs).size
      if (size > MAX_BACKUP_FILE_BYTES) {
        skipped.push(`${childRel} (${size} bytes)`)
        continue
      }
      const buf = readFileSync(childAbs)
      if (childRel === 'SOUL.md') {
        files[childRel] = { enc: 'utf8', data: stripStandbyBanner(buf.toString('utf8')) }
      } else if (/\.md$/i.test(childRel) && !buf.includes(0)) {
        files[childRel] = { enc: 'utf8', data: stripHostLocalRunIds(buf.toString('utf8')) }
      } else if (buf.includes(0)) {
        files[childRel] = { enc: 'base64', data: buf.toString('base64') }
      } else {
        files[childRel] = { enc: 'utf8', data: buf.toString('utf8') }
      }
    }
  }
  if (existsSync(botHomeDir)) walk('')
  return { files, skipped }
}

export function snapshotFingerprint(
  snap: Omit<BotBackupSnapshot, 'fingerprint' | 'takenAt' | 'epoch' | 'owner'>
): string {
  const hash = createHash('sha256')
  hash.update(
    JSON.stringify([
      snap.botKey,
      snap.botName,
      snap.agent,
      snap.templateSlug ?? '',
      snap.packSlug ?? '',
      snap.project ?? '',
      snap.repoPath ?? '',
      Object.keys(snap.files).sort().map((k) => [k, snap.files[k].data]),
      snap.automations,
      snap.tools,
      snap.openItems,
      snap.chats
    ])
  )
  return hash.digest('hex')
}

export function buildBotSnapshot(args: {
  bot: InstalledOrcaBotSummary
  botKey: string
  epoch: number
  owner: HostIdentity
  repoPath?: string
  automations?: BotAutomationSpec[]
  tools?: BackupToolSpec[]
  openItems?: BackupOpenItem[]
  chats?: BackupChatDigest[]
  now?: number
}): BotBackupSnapshot {
  const { files, skipped } = collectBotHomeFiles(args.bot.folderPath)
  const base = {
    schema: BOT_BACKUP_SCHEMA,
    botKey: args.botKey,
    botId: args.bot.id,
    botName: args.bot.name,
    agent: args.bot.agent,
    ...(args.bot.syncedBotSlug ? { templateSlug: args.bot.syncedBotSlug } : {}),
    ...(args.bot.syncedPackSlug ? { packSlug: args.bot.syncedPackSlug } : {}),
    ...(args.bot.syncedProject ? { project: args.bot.syncedProject } : {}),
    ...(args.repoPath ? { repoPath: args.repoPath } : {}),
    files,
    skipped,
    automations: args.automations ?? [],
    tools: args.tools ?? [],
    openItems: args.openItems ?? [],
    chats: args.chats ?? []
  }
  return {
    ...base,
    epoch: args.epoch,
    owner: args.owner,
    takenAt: args.now ?? Date.now(),
    fingerprint: snapshotFingerprint(base)
  }
}

interface RawAutomation {
  id?: string
  name?: string
  prompt?: string
  rrule?: string
  trigger?: string
  schedule?: string
  enabled?: boolean
  bot?: { botId?: string } | null
  botId?: string
}

export function parseBotAutomations(raw: string, botId: string): (BotAutomationSpec & { id?: string })[] {
  try {
    const parsed = JSON.parse(raw) as { result?: { automations?: RawAutomation[] }; automations?: RawAutomation[] }
    const list = parsed.result?.automations ?? parsed.automations ?? []
    return list
      .filter((a) => (a.bot?.botId ?? a.botId) === botId && a.name && a.prompt)
      .map((a) => ({
        ...(a.id ? { id: a.id } : {}),
        name: a.name as string,
        schedule: (a.rrule ?? a.trigger ?? a.schedule ?? '').trim(),
        prompt: a.prompt as string,
        enabled: a.enabled !== false
      }))
      .filter((a) => a.schedule.length > 0)
  } catch {
    return []
  }
}

export function parseBotTools(raw: string): BackupToolSpec[] {
  try {
    const parsed = JSON.parse(raw) as { result?: { own?: Record<string, unknown>[] } }
    return (parsed.result?.own ?? [])
      .filter((t) => typeof t.name === 'string')
      .map((t) => {
        const env = t.env && typeof t.env === 'object' ? Object.keys(t.env as Record<string, unknown>) : []
        return {
          name: t.name as string,
          ...(typeof t.url === 'string' ? { url: t.url } : {}),
          ...(typeof t.command === 'string' ? { command: t.command } : {}),
          ...(Array.isArray(t.args) ? { args: (t.args as unknown[]).map(String) } : {}),
          ...(env.length > 0 ? { envKeys: env } : {})
        }
      })
  } catch {
    return []
  }
}

export function parseOpenItems(raw: string): BackupOpenItem[] {
  try {
    const parsed = JSON.parse(raw) as { result?: { items?: Record<string, unknown>[] } }
    return (parsed.result?.items ?? [])
      .filter((it) => typeof it.title === 'string' && !['done', 'cancelled', 'canceled'].includes(String(it.status)))
      .map((it) => ({
        ...(typeof it.number === 'number' ? { number: it.number } : {}),
        title: it.title as string,
        status: String(it.status ?? 'planned'),
        ...(typeof it.doneMeans === 'string' ? { doneMeans: it.doneMeans } : {}),
        ...(typeof it.description === 'string' ? { description: it.description } : {}),
        links: Array.isArray(it.links)
          ? (it.links as { kind?: string; ref?: string; host?: string }[])
              .filter((l) => l && l.kind !== 'dispatch' && typeof l.ref === 'string')
              .map((l) => l.ref as string)
          : []
      }))
  } catch {
    return []
  }
}

export function parseChatDigest(raw: string, limit = 10): BackupChatDigest[] {
  try {
    const parsed = JSON.parse(raw) as { result?: { chats?: Record<string, unknown>[] } }
    return (parsed.result?.chats ?? [])
      .filter((c) => typeof c.title === 'string' && c.closed !== true)
      .slice(0, limit)
      .map((c) => ({
        title: c.title as string,
        ...(typeof c.lastActivityAt === 'number' ? { lastActivityAt: c.lastActivityAt } : {}),
        ...(typeof c.lastAsked === 'string' ? { lastAsked: c.lastAsked } : {}),
        ...(typeof c.lastSaid === 'string' ? { lastSaid: c.lastSaid } : {}),
        ...(c.home === true ? { home: true } : {})
      }))
  } catch {
    return []
  }
}

/** Orca issues a new runtime id on every app restart, so a claim recorded under this machine's name stays this machine's. */
export function isSameHost(a: HostIdentity, b: HostIdentity): boolean {
  if (a.runtimeId && a.runtimeId === b.runtimeId) return true
  return Boolean(a.name) && a.name === b.name
}

/** Rewrites claims this machine recorded under an earlier runtime id to its current one. Returns how many changed. */
export function adoptOwnRecords(me: HostIdentity, home = homedir()): number {
  if (!me.runtimeId) return 0
  const ownership = readOwnership(home)
  let changed = 0
  for (const record of Object.values(ownership)) {
    if (record.owner.runtimeId === me.runtimeId || !isSameHost(record.owner, me)) continue
    record.owner = { ...me }
    changed++
  }
  if (changed > 0) writeOwnership(ownership, home)
  return changed
}

/** Same-epoch claims from two machines (concurrent takeovers) resolve to the larger runtime id everywhere. */
export function claimBeats(
  a: { epoch: number; owner: HostIdentity },
  b: { epoch: number; owner: HostIdentity } | undefined
): boolean {
  if (!b) return true
  if (a.epoch !== b.epoch) return a.epoch > b.epoch
  return a.owner.runtimeId > b.owner.runtimeId
}

/** Stores an incoming snapshot unless this machine already knows a newer epoch for the bot. */
export function acceptIncomingSnapshot(
  snapshot: BotBackupSnapshot,
  home = homedir()
): { stored: boolean; reason?: string } {
  if (snapshot.schema !== BOT_BACKUP_SCHEMA || !snapshot.botKey) return { stored: false, reason: 'bad-schema' }
  const ownership = readOwnership(home)
  const known = ownership[snapshot.botKey]
  if (known && !isSameHost(known.owner, snapshot.owner) && !claimBeats(snapshot, known)) {
    return { stored: false, reason: 'stale-epoch' }
  }
  const existing = readStoredSnapshot(snapshot.botKey, home)
  if (existing && !isSameHost(existing.owner, snapshot.owner) && !claimBeats(snapshot, existing)) {
    return { stored: false, reason: 'stale-epoch' }
  }
  if (existing && existing.epoch === snapshot.epoch && isSameHost(existing.owner, snapshot.owner) && existing.takenAt > snapshot.takenAt) {
    return { stored: false, reason: 'older' }
  }
  writeStoredSnapshot(snapshot, home)
  if (
    !known ||
    known.epoch < snapshot.epoch ||
    (known.owner.runtimeId !== snapshot.owner.runtimeId && (isSameHost(known.owner, snapshot.owner) || claimBeats(snapshot, known)))
  ) {
    ownership[snapshot.botKey] = {
      epoch: snapshot.epoch,
      owner: snapshot.owner,
      botName: snapshot.botName,
      updatedAt: Date.now()
    }
    writeOwnership(ownership, home)
  }
  return { stored: true }
}

/** Records a takeover claim. Returns true when the claim advanced this machine's view of the owner. */
export function applyOwnershipClaim(
  claim: { botKey: string; epoch: number; owner: HostIdentity; botName: string },
  home = homedir()
): boolean {
  const ownership = readOwnership(home)
  const known = ownership[claim.botKey]
  if (known && (isSameHost(known.owner, claim.owner) ? known.epoch >= claim.epoch : !claimBeats(claim, known))) {
    return false
  }
  ownership[claim.botKey] = {
    epoch: claim.epoch,
    owner: claim.owner,
    botName: claim.botName,
    updatedAt: Date.now(),
    ...(known?.pausedAutomationIds ? { pausedAutomationIds: known.pausedAutomationIds } : {})
  }
  writeOwnership(ownership, home)
  return true
}

export function claimOwnership(
  botKey: string,
  me: HostIdentity,
  botName: string,
  home = homedir()
): OwnershipRecord {
  const ownership = readOwnership(home)
  const snapshot = readStoredSnapshot(botKey, home)
  const known = ownership[botKey]
  const nextEpoch = Math.max(known?.epoch ?? 0, snapshot?.epoch ?? 0) + 1
  const record: OwnershipRecord = { epoch: nextEpoch, owner: me, botName, updatedAt: Date.now() }
  ownership[botKey] = record
  writeOwnership(ownership, home)
  return record
}

function linkSkillsIntoHarnessDirs(botHomeDir: string, agent: string): void {
  const skillsDir = join(botHomeDir, 'skills')
  if (!existsSync(skillsDir)) return
  const targets = ['.agents/skills']
  if (agent === 'claude' || agent === 'claude-agent-teams') targets.push('.claude/skills')
  else if (agent === 'opencode' || agent === 'opencode2') targets.push('.opencode/skills')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  for (const rel of targets) {
    const abs = join(botHomeDir, rel)
    rmSync(abs, { recursive: true, force: true })
    mkdirSync(abs, { recursive: true })
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        symlinkSync(join(skillsDir, entry.name), join(abs, entry.name), linkType)
      } catch {
        // Harness picks skills up from the canonical folder on the next template sync.
      }
    }
  }
}

export function formatTakeoverBrief(snapshot: BotBackupSnapshot, previousHost: string): string {
  const lines = [
    `# Takeover resume brief — ${snapshot.botName}`,
    '',
    `Restored from the backup taken on \`${previousHost}\` at ${new Date(snapshot.takenAt).toISOString()} (epoch ${snapshot.epoch}).`,
    'Host-local worker/run ids from the old machine are not valid here; re-dispatch any work that was in flight.',
    ''
  ]
  if (snapshot.project) {
    lines.push(`- Project: \`${snapshot.project}\`${snapshot.repoPath ? ` (old path \`${snapshot.repoPath}\`; confirm the repo exists on this machine)` : ''}`, '')
  }
  lines.push('## Open items to re-create with `orca bot item add`')
  if (snapshot.openItems.length === 0) lines.push('- _None._')
  for (const item of snapshot.openItems) {
    lines.push(
      `- #${item.number ?? '?'} [${item.status}] ${item.title}` +
        (item.doneMeans ? ` — done means: ${item.doneMeans}` : '') +
        (item.links.length > 0 ? ` — links: ${item.links.join(', ')}` : '')
    )
  }
  lines.push('', '## Recent chats')
  if (snapshot.chats.length === 0) lines.push('- _None._')
  for (const chat of snapshot.chats) {
    const when = chat.lastActivityAt ? new Date(chat.lastActivityAt).toISOString() : 'unknown'
    lines.push(`- ${chat.home ? '(Home) ' : ''}${chat.title} — ${when}`)
    if (chat.lastAsked) lines.push(`  - last asked: ${chat.lastAsked.replace(/\s+/g, ' ').slice(0, 300)}`)
    if (chat.lastSaid) lines.push(`  - last said: ${chat.lastSaid.replace(/\s+/g, ' ').slice(0, 300)}`)
  }
  if (snapshot.tools.length > 0) {
    lines.push('', '## Own MCP tools (re-add with `orca bot tools add`; secrets were not backed up)')
    for (const tool of snapshot.tools) {
      const target = tool.url ?? [tool.command, ...(tool.args ?? [])].filter(Boolean).join(' ')
      lines.push(`- \`${tool.name}\`: \`${target}\`${tool.envKeys?.length ? ` (needs env: ${tool.envKeys.join(', ')})` : ''}`)
    }
  }
  if (snapshot.skipped.length > 0) {
    lines.push('', '## Not backed up', ...snapshot.skipped.map((s) => `- ${s}`))
  }
  return `${lines.join('\n')}\n`
}

/**
 * Writes a snapshot's portable state into an Orca bot home folder (SOUL.md, MEMORY.md, memory/,
 * skills/, custom notes) plus a dated takeover brief. Never touches Orca's bot.json/AGENTS.md/CLAUDE.md.
 */
export function restoreSnapshotToHome(args: {
  snapshot: BotBackupSnapshot
  botHomeDir: string
  epoch: number
  previousHost: string
  agent: string
  now?: number
}): { writtenPaths: string[]; briefPath: string } {
  const { snapshot, botHomeDir } = args
  if (!existsSync(botHomeDir)) throw new Error(`Orca bot folder does not exist: ${botHomeDir}`)
  const writtenPaths: string[] = []
  if (Object.keys(snapshot.files).some((p) => p.startsWith('skills/'))) {
    rmSync(join(botHomeDir, 'skills'), { recursive: true, force: true })
  }
  for (const [rel, entry] of Object.entries(snapshot.files)) {
    if (
      rel.split(/[\\/]/).some((seg) => seg === '..' || seg === '.' || seg === '') ||
      /^[a-zA-Z]:/.test(rel) ||
      ORCA_GENERATED_FILES.has(rel) ||
      HARNESS_DIRS.has(rel.split(/[\\/]/)[0])
    ) {
      continue
    }
    const abs = join(botHomeDir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, entry.enc === 'base64' ? Buffer.from(entry.data, 'base64') : entry.data)
    writtenPaths.push(rel)
  }
  linkSkillsIntoHarnessDirs(botHomeDir, args.agent)
  rmSync(join(botHomeDir, '.orca-pack-sync.json'), { force: true })
  const day = new Date(args.now ?? Date.now()).toISOString().slice(0, 10)
  const briefRel = `memory/takeover-${day}.md`
  mkdirSync(join(botHomeDir, 'memory'), { recursive: true })
  writeFileSync(join(botHomeDir, briefRel), formatTakeoverBrief(snapshot, args.previousHost), 'utf8')
  writtenPaths.push(briefRel)
  writeBotLineage(botHomeDir, { botKey: snapshot.botKey, epoch: args.epoch })
  return { writtenPaths, briefPath: join(botHomeDir, briefRel) }
}

// ---------------------------------------------------------------------------------------------
// Peer relay protocol: messages ride `orca terminal send --environment <peer>` and are consumed
// by the peer's agent-packs `terminal.send` hook (never typed into the shell); the hook answers
// through its deny reason, which Orca caps at ~500 characters.

export type RelayMessage =
  | { op: 'hello'; from: HostIdentity; offset?: number }
  | { op: 'put'; from: HostIdentity; xfer: string; index: number; total: number; data: string }
  | { op: 'claim'; from: HostIdentity; botKey: string; epoch: number; owner: HostIdentity; botName: string }
  | { op: 'export'; from: HostIdentity; botKey: string; nonce: string }
  | { op: 'who'; from: HostIdentity; botKey: string }
  | { op: 'takeover'; from: HostIdentity; botKey: string }

/** [shortKey, epoch, snapshotFingerprint8, ownerRuntime8] */
export type RelayClaimEntry = [string, number, string, string]

export interface RelayReply {
  ok: boolean
  rt?: string
  name?: string
  claims?: RelayClaimEntry[]
  next?: number
  stored?: boolean
  advanced?: boolean
  chunks?: number
  needsUi?: boolean
  claim?: { botKey: string; epoch: number; owner: HostIdentity; botName: string }
  error?: string
}

export function encodeRelayEnvelope(msg: RelayMessage): string {
  return `${RELAY_PREFIX}${Buffer.from(JSON.stringify(msg), 'utf8').toString('base64')}`
}

export function decodeRelayEnvelope(text: string): RelayMessage | null {
  if (typeof text !== 'string' || !text.startsWith(RELAY_PREFIX)) return null
  try {
    const parsed = JSON.parse(Buffer.from(text.slice(RELAY_PREFIX.length).trim(), 'base64').toString('utf8')) as RelayMessage
    return parsed && typeof parsed === 'object' && typeof parsed.op === 'string' ? parsed : null
  } catch {
    return null
  }
}

export function encodeRelayReply(reply: RelayReply): string {
  return `${RELAY_REPLY_PREFIX}${JSON.stringify(reply)}`
}

export function decodeRelayReply(reason: string | undefined): RelayReply | null {
  if (!reason || !reason.startsWith(RELAY_REPLY_PREFIX)) return null
  try {
    return JSON.parse(reason.slice(RELAY_REPLY_PREFIX.length)) as RelayReply
  } catch {
    return null
  }
}

export function chunkSnapshot(snapshot: BotBackupSnapshot, chunkChars = 120_000): string[] {
  const text = JSON.stringify(snapshot)
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += chunkChars) chunks.push(text.slice(i, i + chunkChars))
  return chunks.length > 0 ? chunks : ['']
}

export function buildClaimEntries(home = homedir()): RelayClaimEntry[] {
  const ownership = readOwnership(home)
  const keys = new Set<string>([...Object.keys(ownership), ...listStoredSnapshots(home).map((s) => s.botKey)])
  return [...keys].sort().map((key) => {
    const record = ownership[key]
    const snap = readStoredSnapshot(key, home)
    const epoch = record?.epoch ?? snap?.epoch ?? 0
    const ownerRt = (record?.owner ?? snap?.owner)?.runtimeId ?? ''
    return [shortBotKey(key), epoch, snap ? snap.fingerprint.slice(0, 8) : '', ownerRt.slice(0, 8)]
  })
}

function fitReply(base: RelayReply, entries: RelayClaimEntry[], offset: number): RelayReply {
  const start = Math.max(0, offset)
  for (let take = Math.max(0, entries.length - start); take > 0; take--) {
    const end = start + take
    const reply: RelayReply = { ...base, claims: entries.slice(start, end), ...(end < entries.length ? { next: end } : {}) }
    if (encodeRelayReply(reply).length <= RELAY_REPLY_MAX_CHARS) return reply
  }
  return { ...base, claims: [] }
}

export interface RelayHandlerContext {
  me: HostIdentity
  home?: string
  log: (line: string) => void
  onClaimApplied?: (botKey: string) => void
  onSnapshotStored?: (botKey: string) => void
  onTakeoverRequested?: (botKey: string, from: HostIdentity) => { needsUi: boolean }
}

/** Handles one relay message on the receiving machine. Pure filesystem work so it fits the hook budget. */
export function handleRelayMessage(msg: RelayMessage, ctx: RelayHandlerContext): RelayReply {
  const home = ctx.home ?? homedir()
  const base: RelayReply = { ok: true, rt: ctx.me.runtimeId, name: ctx.me.name }
  try {
    if (msg.op === 'hello') {
      return fitReply(base, buildClaimEntries(home), msg.offset ?? 0)
    }
    if (msg.op === 'claim') {
      const advanced = applyOwnershipClaim(
        { botKey: msg.botKey, epoch: msg.epoch, owner: msg.owner, botName: msg.botName },
        home
      )
      if (advanced) ctx.onClaimApplied?.(msg.botKey)
      return { ok: true, advanced }
    }
    if (msg.op === 'put') {
      const xferDir = join(botBackupsRoot(home), '.incoming', msg.xfer.replace(/[^a-zA-Z0-9_-]/g, '_'))
      mkdirSync(xferDir, { recursive: true })
      writeFileSync(join(xferDir, `${msg.index}.part`), msg.data, 'utf8')
      const parts = readdirSync(xferDir).filter((f) => f.endsWith('.part'))
      if (parts.length < msg.total) return { ok: true, stored: false }
      let text = ''
      for (let i = 0; i < msg.total; i++) text += readFileSync(join(xferDir, `${i}.part`), 'utf8')
      rmSync(xferDir, { recursive: true, force: true })
      const snapshot = JSON.parse(text) as BotBackupSnapshot
      const res = acceptIncomingSnapshot(snapshot, home)
      if (res.stored) {
        ctx.log(`Stored backup of "${snapshot.botName}" (epoch ${snapshot.epoch}) from ${msg.from.name}.`)
        ctx.onSnapshotStored?.(snapshot.botKey)
      }
      return { ok: true, stored: res.stored, ...(res.reason ? { error: res.reason } : {}) }
    }
    if (msg.op === 'who') {
      const key = resolveStoredBotKey(msg.botKey, home)
      const record = key ? readOwnership(home)[key] : undefined
      const snap = key ? readStoredSnapshot(key, home) : null
      if (!key || (!record && !snap)) return { ok: false, error: 'unknown-bot' }
      return {
        ok: true,
        claim: {
          botKey: key,
          epoch: record?.epoch ?? snap?.epoch ?? 0,
          owner: record?.owner ?? (snap as BotBackupSnapshot).owner,
          botName: (record?.botName ?? snap?.botName ?? '').slice(0, 80)
        }
      }
    }
    if (msg.op === 'takeover') {
      const key = resolveStoredBotKey(msg.botKey, home)
      if (!key || !readStoredSnapshot(key, home)) return { ok: false, error: 'no-backup' }
      if (!ctx.onTakeoverRequested) return { ok: false, error: 'unknown-op' }
      return { ok: true, needsUi: ctx.onTakeoverRequested(key, msg.from).needsUi }
    }
    if (msg.op === 'export') {
      const key = resolveStoredBotKey(msg.botKey, home)
      const snap = key ? readStoredSnapshot(key, home) : null
      if (!snap) return { ok: false, error: 'no-backup' }
      const encoded = Buffer.from(JSON.stringify(snap), 'utf8').toString('base64')
      const chunkSize = 7600
      const total = Math.max(1, Math.ceil(encoded.length / chunkSize))
      for (let i = 0; i < total; i++) {
        ctx.log(`${RELAY_EXPORT_LOG_PREFIX} ${msg.nonce} ${i}/${total} ${encoded.slice(i * chunkSize, (i + 1) * chunkSize)}`)
      }
      return { ok: true, chunks: total }
    }
    return { ok: false, error: 'unknown-op' }
  } catch (error) {
    return { ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 200) }
  }
}

/** Reassembles an exported snapshot from `orca plugin logs --json` output. */
export function parseExportedSnapshotFromLogs(raw: string, nonce: string): BotBackupSnapshot | null {
  try {
    const parsed = JSON.parse(raw) as { result?: { lines?: { line?: string }[] } }
    const parts = new Map<number, string>()
    let total = 0
    for (const entry of parsed.result?.lines ?? []) {
      const line = entry.line ?? ''
      const prefix = `${RELAY_EXPORT_LOG_PREFIX} ${nonce} `
      if (!line.startsWith(prefix)) continue
      const rest = line.slice(prefix.length)
      const match = /^(\d+)\/(\d+) (.*)$/s.exec(rest)
      if (!match) continue
      parts.set(Number(match[1]), match[3])
      total = Number(match[2])
    }
    if (total === 0 || parts.size < total) return null
    let encoded = ''
    for (let i = 0; i < total; i++) encoded += parts.get(i) ?? ''
    const snap = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as BotBackupSnapshot
    return snap.schema === BOT_BACKUP_SCHEMA ? snap : null
  } catch {
    return null
  }
}

export function newTransferId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 16)
}
