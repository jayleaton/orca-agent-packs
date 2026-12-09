import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import type { BotAutomationSpec, PendingCaptainSetup } from '../src/protocol'
import { agyShimDir } from './agy-shim'
import { listInstalledOrcaBots } from './bot-sync'
import { slugify } from './pack-parser'

export interface PendingBotIntent {
  id: string
  botName: string
  templateSlug: string
  projectName?: string
  repoPath?: string
  host: string
  harness?: string
  model?: string
  effort?: string
  maxParallelWorkers?: number
  skills?: string[]
  automations?: BotAutomationSpec[]
  soul?: string
  notifyBot?: string
  acceptAnyNewBot?: boolean
  greetOnSync?: boolean
  existingBotIds?: string[]
  restoreBackupKey?: string
  createdAt: number
}

export interface PackStatusIndexEntry {
  slug: string
  url: string
  dir: string
  sourceKind: 'starter' | 'local' | 'git'
  isPrimary: boolean
  commitSha?: string
}

export function packStatusIndexFile(home = homedir()): string {
  return join(home, '.orca-packs', '.pack-status.json')
}

export function writePackStatusIndex(
  packs: readonly PackStatusIndexEntry[],
  home = homedir()
): void {
  const file = packStatusIndexFile(home)
  mkdirSync(join(home, '.orca-packs'), { recursive: true })
  const primaryPack = packs.find((p) => p.isPrimary) ?? packs[0] ?? null
  writeFileSync(
    file,
    `${JSON.stringify({ updatedAt: Date.now(), primaryPack, packs }, null, 2)}\n`,
    'utf8'
  )
}

export interface BotIntentResult {
  intentId: string
  botName: string
  botFolder: string
  botFolderPath?: string
  botId: string
  templateSlug: string
  projectName?: string
  repoPath?: string
  host?: string
  writtenPaths: string[]
  automationsCreated: string[]
  automationsUpdated: string[]
  linkRecorded: boolean
  packSlug?: string
  packCommitSha?: string
  syncedAt: number
  error?: string
}

export function pendingBotIntentsFile(home = homedir()): string {
  return join(home, '.orca-packs', 'pending-bot-intents.json')
}

export function botIntentResultsFile(home = homedir()): string {
  return join(home, '.orca-packs', 'bot-intent-results.json')
}

export function readPendingBotIntents(home = homedir()): PendingBotIntent[] {
  const file = pendingBotIntentsFile(home)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is PendingBotIntent =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as PendingBotIntent).botName === 'string' &&
        typeof (item as PendingBotIntent).templateSlug === 'string'
    )
  } catch {
    return []
  }
}

export function writePendingBotIntents(intents: PendingBotIntent[], home = homedir()): void {
  const file = pendingBotIntentsFile(home)
  mkdirSync(join(home, '.orca-packs'), { recursive: true })
  writeFileSync(file, `${JSON.stringify(intents, null, 2)}\n`, 'utf8')
}

export function readBotIntentResults(home = homedir()): BotIntentResult[] {
  const file = botIntentResultsFile(home)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return Array.isArray(parsed) ? (parsed as BotIntentResult[]) : []
  } catch {
    return []
  }
}

export function appendBotIntentResult(result: BotIntentResult, home = homedir()): void {
  const existing = readBotIntentResults(home).filter((r) => r.intentId !== result.intentId)
  existing.unshift(result)
  const trimmed = existing.slice(0, 50)
  const file = botIntentResultsFile(home)
  mkdirSync(join(home, '.orca-packs'), { recursive: true })
  writeFileSync(file, `${JSON.stringify(trimmed, null, 2)}\n`, 'utf8')
}

export function registerPendingBotIntent(
  input: Omit<PendingBotIntent, 'id' | 'createdAt' | 'existingBotIds'> & {
    id?: string
    createdAt?: number
    existingBotIds?: string[]
  },
  home = homedir()
): PendingBotIntent {
  const cleanBotName = input.botName.trim()
  if (!cleanBotName) throw new Error('botName is required.')
  const cleanTemplate = slugify(input.templateSlug || 'captain') || 'captain'
  const cleanProject = input.projectName?.trim() || undefined
  const existingBots = listInstalledOrcaBots(home)
  const intent: PendingBotIntent = {
    id: input.id || randomUUID(),
    botName: cleanBotName,
    templateSlug: cleanTemplate,
    ...(cleanProject ? { projectName: cleanProject } : {}),
    ...(input.repoPath?.trim() ? { repoPath: input.repoPath.trim() } : {}),
    host: input.host?.trim() || hostname(),
    ...(input.harness ? { harness: input.harness } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.maxParallelWorkers ? { maxParallelWorkers: input.maxParallelWorkers } : {}),
    ...(input.skills ? { skills: input.skills } : {}),
    ...(input.automations ? { automations: input.automations } : {}),
    ...(input.soul ? { soul: input.soul } : {}),
    ...(input.notifyBot?.trim() ? { notifyBot: input.notifyBot.trim() } : {}),
    ...(input.acceptAnyNewBot ? { acceptAnyNewBot: true } : {}),
    ...(input.greetOnSync ? { greetOnSync: true } : {}),
    ...(input.restoreBackupKey ? { restoreBackupKey: input.restoreBackupKey } : {}),
    existingBotIds: input.existingBotIds ?? existingBots.map((b) => b.id),
    createdAt: input.createdAt ?? Date.now()
  }

  const current = readPendingBotIntents(home).filter(
    (item) =>
      item.botName.toLowerCase() !== cleanBotName.toLowerCase() &&
      (!cleanProject || item.projectName?.toLowerCase() !== cleanProject.toLowerCase())
  )
  current.push(intent)
  writePendingBotIntents(current, home)
  return intent
}

export function removePendingBotIntent(intentId: string, home = homedir()): void {
  const current = readPendingBotIntents(home)
  const next = current.filter((item) => item.id !== intentId)
  if (next.length !== current.length) {
    writePendingBotIntents(next, home)
  }
}

export function clearAllPendingBotIntents(home = homedir()): void {
  writePendingBotIntents([], home)
}

export function toPendingCaptainSetup(intent: PendingBotIntent | null): PendingCaptainSetup | null {
  if (!intent) return null
  return {
    botName: intent.botName,
    templateSlug: intent.templateSlug,
    projectName: intent.projectName ?? '',
    ...(intent.repoPath ? { repoPath: intent.repoPath } : {}),
    host: intent.host,
    harness: intent.harness || 'claude',
    ...(intent.model ? { model: intent.model } : {}),
    ...(intent.effort ? { effort: intent.effort } : {}),
    ...(intent.maxParallelWorkers ? { maxParallelWorkers: intent.maxParallelWorkers } : {}),
    skills: intent.skills ?? [],
    automations: intent.automations ?? [],
    soul: intent.soul ?? '',
    createdAt: intent.createdAt
  }
}

export function matchInstalledBotForIntent(
  intent: PendingBotIntent,
  installed: ReturnType<typeof listInstalledOrcaBots>,
  existingLinkedFolders?: ReadonlySet<string>
) {
  const targetName = intent.botName.trim().toLowerCase()
  const exactName = installed.find((b) => b.name.trim().toLowerCase() === targetName)
  if (exactName) return exactName

  const expectedSlug = slugify(intent.botName)
  const exactFolder = installed.find((b) => b.folder.toLowerCase() === expectedSlug)
  if (exactFolder) return exactFolder

  const knownIds = new Set(intent.existingBotIds ?? [])
  const newBots = installed.filter((b) => !knownIds.has(b.id))
  if (intent.projectName) {
    const projSlug = slugify(intent.projectName)
    const matchingNew = newBots.find(
      (b) =>
        b.folder.toLowerCase() === projSlug ||
        b.folder.toLowerCase() === `captain-${projSlug}` ||
        b.folder.toLowerCase().includes(projSlug)
    )
    if (matchingNew) return matchingNew

    const unlinkedExactProj = installed.find(
      (b) =>
        !existingLinkedFolders?.has(b.folder.toLowerCase()) &&
        (b.folder.toLowerCase() === projSlug || b.folder.toLowerCase() === `captain-${projSlug}`)
    )
    if (unlinkedExactProj) return unlinkedExactProj
  } else if (newBots.length >= 1) {
    if (intent.acceptAnyNewBot) {
      return newBots[0]
    }
    if (newBots.length === 1) {
      const tplSlug = slugify(intent.templateSlug)
      if (newBots[0].folder.toLowerCase().includes(tplSlug)) {
        return newBots[0]
      }
    }
  }
  return undefined
}

export function buildBotCliScript(): string {
  return `#!/usr/bin/env node
'use strict'
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const home = process.env.ORCA_PACKS_HOME || os.homedir()
const packsRoot = path.join(home, '.orca-packs')
const intentsFile = path.join(packsRoot, 'pending-bot-intents.json')
const resultsFile = path.join(packsRoot, 'bot-intent-results.json')
const botsRoots = [
  path.join(home, '.orca', 'bots'),
  ...(process.env.ORCA_USER_DATA ? [path.join(process.env.ORCA_USER_DATA, 'bots')] : []),
  ...(process.env.ORCA_USER_DATA_PATH ? [path.join(process.env.ORCA_USER_DATA_PATH, 'bots')] : []),
  ...(process.platform === 'darwin'
    ? [
        path.join(home, 'Library', 'Application Support', 'orca', 'bots'),
        path.join(home, 'Library', 'Application Support', 'Orca', 'bots')
      ]
    : process.platform === 'win32'
      ? [path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca', 'bots')]
      : [path.join(home, '.config', 'orca', 'bots')])
]

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\\n', 'utf8')
}

function listInstalledBots() {
  const out = []
  const seen = new Set()
  for (const botsRoot of botsRoots) {
    if (!fs.existsSync(botsRoot)) continue
    for (const entry of fs.readdirSync(botsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const folderPath = path.join(botsRoot, entry.name)
      const botJsonPath = path.join(folderPath, 'bot.json')
      if (!fs.existsSync(botJsonPath)) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(botJsonPath, 'utf8'))
        if (!parsed.id || !parsed.name || seen.has(parsed.id)) continue
        seen.add(parsed.id)
        const soulPath = path.join(folderPath, 'SOUL.md')
        const soul = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf8') : ''
        const tagMatch = /<!--\\s*orca-agent-packs:(?=[^>]*\\bbot=)([^>]+?)-->/i.exec(soul)
        const tagBody = tagMatch ? tagMatch[1] : ''
        const botTag = /\\bbot=([^\\s]+)/i.exec(tagBody)?.[1]
        const packTag = /\\bpack=([^\\s]+)/i.exec(tagBody)?.[1]
        const projectTag = /\\bproject=(.+)$/i.exec(tagBody)?.[1]?.trim()
        out.push({
          id: parsed.id,
          name: parsed.name,
          agent: parsed.agent || 'claude',
          folder: entry.name,
          folderPath,
          ...(botTag ? { syncedBotSlug: slugify(botTag) } : {}),
          ...(packTag ? { syncedPackSlug: packTag } : {}),
          ...(projectTag ? { syncedProject: projectTag } : {})
        })
      } catch {}
    }
  }
  return out
}

function readPackStatusIndex() {
  return readJson(path.join(packsRoot, '.pack-status.json'), { primaryPack: null, packs: [] })
}

function readAllProjectLinks() {
  const links = {}
  if (!fs.existsSync(packsRoot)) return links
  // 1. Local meta store (covers bundled starter pack and any offline/local links)
  const localMeta = readJson(path.join(packsRoot, '.pack-meta.json'), {})
  if (localMeta && typeof localMeta === 'object') {
    for (const [packSlug, meta] of Object.entries(localMeta)) {
      if (meta && meta.botProjectLinks && typeof meta.botProjectLinks === 'object') {
        for (const [folder, link] of Object.entries(meta.botProjectLinks)) {
          links[folder] = { ...link, packSlug }
        }
      }
    }
  }
  // 2. Cloned pack dirs under ~/.orca-packs/<slug>
  for (const entry of fs.readdirSync(packsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'bin') continue
    const metaPath = path.join(packsRoot, entry.name, '.orca-pack.json')
    const meta = readJson(metaPath, null)
    if (meta && meta.botProjectLinks && typeof meta.botProjectLinks === 'object') {
      for (const [folder, link] of Object.entries(meta.botProjectLinks)) {
        links[folder] = { ...link, packSlug: entry.name }
      }
    }
  }
  // 3. Configured local/starter pack dirs recorded in .pack-status.json
  const statusIdx = readPackStatusIndex()
  for (const pack of statusIdx.packs || []) {
    if (!pack || !pack.dir) continue
    const meta = readJson(path.join(pack.dir, '.orca-pack.json'), null)
    if (meta && meta.botProjectLinks && typeof meta.botProjectLinks === 'object') {
      for (const [folder, link] of Object.entries(meta.botProjectLinks)) {
        links[folder] = { ...link, packSlug: pack.slug }
      }
    }
  }
  return links
}

function parseArgs(argv) {
  const cmd = argv[0] || 'help'
  const flags = {}
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) {
      flags[key] = true
    } else {
      flags[key] = next
      i++
    }
  }
  return { cmd, flags }
}

const { cmd, flags } = parseArgs(process.argv.slice(2))

if (cmd === 'register') {
  const botName = String(flags['bot-name'] || flags.name || '').trim()
  if (!botName) {
    console.error(JSON.stringify({ ok: false, error: '--bot-name is required' }))
    process.exit(1)
  }
  const templateSlug = slugify(flags.template || 'captain') || 'captain'
  const projectName = flags.project ? String(flags.project).trim() : undefined
  const repoPath = flags['repo-path'] ? String(flags['repo-path']).trim() : undefined
  const host = String(flags.host || os.hostname()).trim()
  const harness = flags.harness ? String(flags.harness).trim() : undefined
  const model = flags.model ? String(flags.model).trim() : undefined
  const effort = flags.effort ? String(flags.effort).trim() : undefined
  const notifyBot = flags['notify-bot'] ? String(flags['notify-bot']).trim() : undefined

  const intent = {
    id: crypto.randomUUID(),
    botName,
    templateSlug,
    ...(projectName ? { projectName } : {}),
    ...(repoPath ? { repoPath } : {}),
    host,
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(notifyBot ? { notifyBot } : {}),
    existingBotIds: listInstalledBots().map((b) => b.id),
    createdAt: Date.now()
  }
  const current = readJson(intentsFile, []).filter(
    (item) =>
      String(item.botName || '').toLowerCase() !== botName.toLowerCase() &&
      (!projectName || String(item.projectName || '').toLowerCase() !== projectName.toLowerCase())
  )
  current.push(intent)
  writeJson(intentsFile, current)
  console.log(JSON.stringify({ ok: true, intent, intentsFile }, null, 2))
  process.exit(0)
}

if (cmd === 'wait') {
  const intentId = flags['intent-id'] ? String(flags['intent-id']).trim() : ''
  const botName = String(flags['bot-name'] || flags.name || '').trim().toLowerCase()
  const projectName = String(flags.project || '').trim().toLowerCase()
  const since = Number(flags.since || 0)
  const timeoutMs = Math.max(1000, Math.min(180000, Number(flags['timeout-ms'] || 30000)))
  const deadline = Date.now() + timeoutMs

  function findResult() {
    const results = readJson(resultsFile, [])
    return results.find((r) => {
      if (since && Number(r.syncedAt || 0) < since) return false
      if (intentId && r.intentId === intentId) return true
      if (botName && String(r.botName || '').toLowerCase() === botName) return true
      if (projectName && String(r.projectName || '').toLowerCase() === projectName) return true
      return false
    })
  }

  const poll = () => {
    const found = findResult()
    if (found) {
      console.log(JSON.stringify({ ok: !found.error, result: found }, null, 2))
      process.exit(found.error ? 1 : 0)
    }
    if (Date.now() >= deadline) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            error: 'Timed out waiting for agent-packs plugin to apply bot template.',
            pendingIntents: readJson(intentsFile, [])
          },
          null,
          2
        )
      )
      process.exit(1)
    }
    setTimeout(poll, 400)
  }
  poll()
  return
}

if (cmd === 'status') {
  const projectQuery = String(flags.project || '').trim().toLowerCase()
  const botQuery = String(flags['bot-name'] || flags.name || '').trim().toLowerCase()
  const installedBots = listInstalledBots()
  const botProjectLinks = readAllProjectLinks()
  const pendingIntents = readJson(intentsFile, [])
  const recentResults = readJson(resultsFile, []).slice(0, 10)

  const matchingBots = installedBots.filter((b) => {
    const link = botProjectLinks[b.folder]
    const proj = String(link?.projectName || b.syncedProject || '').toLowerCase()
    if (projectQuery && proj === projectQuery) return true
    if (botQuery && (b.name.toLowerCase() === botQuery || b.folder.toLowerCase() === botQuery)) return true
    return !projectQuery && !botQuery
  })

  const matchingLinks = Object.entries(botProjectLinks)
    .filter(([folder, link]) => {
      if (projectQuery && String(link.projectName || '').toLowerCase() === projectQuery) return true
      if (
        botQuery &&
        (folder.toLowerCase() === botQuery || String(link.botName || '').toLowerCase() === botQuery)
      ) {
        return true
      }
      return !projectQuery && !botQuery
    })
    .map(([folder, link]) => ({ folder, ...link }))

  const statusIdx = readPackStatusIndex()
  console.log(
    JSON.stringify(
      {
        ok: true,
        host: os.hostname(),
        primaryPack: statusIdx.primaryPack || null,
        packs: statusIdx.packs || [],
        matchingBots,
        matchingLinks,
        pendingIntents,
        recentResults
      },
      null,
      2
    )
  )
  process.exit(0)
}

if (cmd === 'backups') {
  const backupsRoot = path.join(packsRoot, 'bot-backups')
  const ownership = readJson(path.join(backupsRoot, 'ownership.json'), {})
  const backups = []
  if (fs.existsSync(backupsRoot)) {
    for (const entry of fs.readdirSync(backupsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const snap = readJson(path.join(backupsRoot, entry.name, 'snapshot.json'), null)
      if (!snap || !snap.botKey) continue
      const record = ownership[snap.botKey] || null
      const owner = (record && record.owner) || snap.owner || {}
      backups.push({
        botKey: snap.botKey,
        botName: snap.botName,
        project: snap.project || null,
        runsOn: owner.name || null,
        epoch: record ? record.epoch : snap.epoch,
        backedUpAt: new Date(snap.takenAt).toISOString(),
        openItems: (snap.openItems || []).length
      })
    }
  }
  console.log(JSON.stringify({ ok: true, host: os.hostname(), backups }, null, 2))
  process.exit(0)
}

if (cmd === 'takeover') {
  const bot = String(flags.bot || flags['bot-name'] || flags.name || '').trim()
  if (!bot) {
    console.error(JSON.stringify({ ok: false, error: '--bot <name|botKey> is required' }))
    process.exit(1)
  }
  const requestsFile = path.join(packsRoot, 'bot-backups', 'takeover-requests.json')
  const on = String(flags.on || '').trim()
  const request = { id: crypto.randomUUID(), bot, ...(on ? { on } : {}), requestedAt: Date.now() }
  const current = readJson(requestsFile, [])
  current.push(request)
  writeJson(requestsFile, current)
  console.log(
    JSON.stringify(
      {
        ok: true,
        request,
        next: 'The agent-packs plugin claims the bot now. If no bot with that name exists on this machine, ask your owner to create it in Bots → New bot; then run: orca-pack-bot wait --bot-name "<name>" --since ' + request.requestedAt
      },
      null,
      2
    )
  )
  process.exit(0)
}

if (cmd === 'cancel') {
  const botName = String(flags['bot-name'] || flags.name || '').trim().toLowerCase()
  const intentId = String(flags['intent-id'] || '').trim()
  const current = readJson(intentsFile, [])
  const next = current.filter((item) => {
    if (intentId && item.id === intentId) return false
    if (botName && String(item.botName || '').toLowerCase() === botName) return false
    return !intentId && !botName ? false : true
  })
  writeJson(intentsFile, next)
  console.log(JSON.stringify({ ok: true, removed: current.length - next.length }, null, 2))
  process.exit(0)
}

console.log(
  'Usage: orca-pack-bot <register|wait|status|cancel|backups|takeover> [--bot <name|botKey>] [--on <paired machine>] [--bot-name <name>] [--template <slug>] [--project <name>] [--repo-path <path>] [--host <host>] [--timeout-ms <ms>]'
)
process.exit(cmd === 'help' ? 0 : 1)
`
}

export function ensureBotCli(opts?: {
  home?: string
  platform?: NodeJS.Platform
}): { binDir: string; writtenFiles: string[] } {
  const home = opts?.home ?? homedir()
  const platform = opts?.platform ?? process.platform
  const binDir = agyShimDir(home)
  mkdirSync(binDir, { recursive: true })

  const writtenFiles: string[] = []
  const cliPath = join(binDir, 'orca-pack-bot')
  const script = buildBotCliScript()
  if (!existsSync(cliPath) || readFileSync(cliPath, 'utf8') !== script) {
    writeFileSync(cliPath, script, { encoding: 'utf8', mode: 0o755 })
    writtenFiles.push(cliPath)
  }
  if (platform !== 'win32') {
    try {
      chmodSync(cliPath, 0o755)
    } catch {
      // Ignore chmod failures.
    }
  }
  if (platform === 'win32') {
    const cmdPath = join(binDir, 'orca-pack-bot.cmd')
    const cmdContent = '@echo off\r\nnode "%~dp0orca-pack-bot" %*\r\n'
    if (!existsSync(cmdPath) || readFileSync(cmdPath, 'utf8') !== cmdContent) {
      writeFileSync(cmdPath, cmdContent, 'utf8')
      writtenFiles.push(cmdPath)
    }
  }
  return { binDir, writtenFiles }
}
