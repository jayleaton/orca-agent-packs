import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BotAutomationSpec, InstalledOrcaBotSummary } from '../src/protocol'
import { harnessesCompatible, slugify, type PackAgent, type PackBot } from './pack-parser'

const execFileAsync = promisify(execFile)

export function orcaBotsRoot(home = homedir()): string {
  return join(home, '.orca', 'bots')
}

export function orcaBotsRoots(home = homedir()): string[] {
  const roots = new Set<string>([join(home, '.orca', 'bots')])
  if (home === homedir()) {
    const envUserData = process.env.ORCA_USER_DATA || process.env.ORCA_USER_DATA_PATH
    if (envUserData?.trim()) {
      roots.add(join(envUserData.trim(), 'bots'))
    }
  }
  if (process.platform === 'darwin') {
    roots.add(join(home, 'Library', 'Application Support', 'orca', 'bots'))
    roots.add(join(home, 'Library', 'Application Support', 'Orca', 'bots'))
  } else if (process.platform === 'win32') {
    const appData = home === homedir() && process.env.APPDATA ? process.env.APPDATA : join(home, 'AppData', 'Roaming')
    roots.add(join(appData, 'orca', 'bots'))
  } else {
    roots.add(join(home, '.config', 'orca', 'bots'))
  }
  return [...roots]
}

export interface ParsedSoulSyncTag {
  botSlug?: string
  packSlug?: string
  project?: string
}

export function parseSoulSyncTag(soulText: string): ParsedSoulSyncTag {
  const match = /<!--\s*orca-agent-packs:(?=[^>]*\bbot=)([^>]+?)-->/i.exec(soulText)
  if (!match) return {}
  const body = match[1].trim()
  const botMatch = /\bbot=([^\s]+)/i.exec(body)
  const packMatch = /\bpack=([^\s]+)/i.exec(body)
  const projectMatch = /\bproject=(.+)$/i.exec(body)
  return {
    ...(botMatch?.[1] ? { botSlug: slugify(botMatch[1]) } : {}),
    ...(packMatch?.[1] ? { packSlug: packMatch[1].trim() } : {}),
    ...(projectMatch?.[1]?.trim() ? { project: projectMatch[1].trim() } : {})
  }
}

export function listInstalledOrcaBots(home = homedir()): InstalledOrcaBotSummary[] {
  const bots: InstalledOrcaBotSummary[] = []
  const seenIds = new Set<string>()
  for (const root of orcaBotsRoots(home)) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const folderPath = join(root, entry.name)
      const botJsonPath = join(folderPath, 'bot.json')
      if (!existsSync(botJsonPath)) continue
      try {
        const parsed = JSON.parse(readFileSync(botJsonPath, 'utf8')) as {
          id?: string
          name?: string
          agent?: string
        }
        if (!parsed.id || !parsed.name || seenIds.has(parsed.id)) continue
        seenIds.add(parsed.id)
        const soulPath = join(folderPath, 'SOUL.md')
        const soulText = existsSync(soulPath) ? readFileSync(soulPath, 'utf8').trim() : ''
        const tag = parseSoulSyncTag(soulText)
        const firstLine =
          soulText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('<!--')) ?? ''
        bots.push({
          id: parsed.id,
          name: parsed.name,
          folder: entry.name,
          folderPath,
          agent: parsed.agent || 'claude',
          soulPreview: firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine,
          ...(tag.botSlug ? { syncedBotSlug: tag.botSlug } : {}),
          ...(tag.packSlug ? { syncedPackSlug: tag.packSlug } : {}),
          ...(tag.project ? { syncedProject: tag.project } : {})
        })
      } catch {
        // Skip malformed bot folder.
      }
    }
  }
  return bots.sort((a, b) => a.name.localeCompare(b.name))
}

export function formatAgentRosterMarkdown(agents: readonly PackAgent[]): string {
  if (agents.length === 0) {
    return '- _No pack agents currently loaded._'
  }
  const sorted = [...agents].sort((a, b) => a.slug.localeCompare(b.slug))
  return sorted
    .map((agent) => {
      const specs = [`harness \`${agent.harness}\``]
      if (agent.model) specs.push(`model \`${agent.model}\``)
      if (agent.effort) specs.push(`effort \`${agent.effort}\``)
      const desc = agent.description.trim() ? ` — ${agent.description.trim()}` : ''
      return `- \`${agent.slug}\` (**${agent.name}**): ${specs.join(', ')} (worktree prefix \`${agent.slug}-*\`)${desc}`
    })
    .join('\n')
}

export function interpolateProjectTemplate(
  text: string,
  project?: { name: string; path?: string }
): string {
  let out = text
  if (project) {
    out = out.replace(/\{\{\s*project\s*\}\}/gi, project.name)
    if (project.path) {
      out = out.replace(/\{\{\s*repoPath\s*\}\}/gi, project.path)
    } else {
      out = out.replace(/\s*\(`?\{\{\s*repoPath\s*\}\}`?\)/gi, '')
      out = out.replace(/\{\{\s*repoPath\s*\}\}/gi, '')
    }
  } else {
    out = out.replace(/\{\{\s*project\s*\}\}/gi, 'this project')
    out = out.replace(/\s*\(`?\{\{\s*repoPath\s*\}\}`?\)/gi, '')
    out = out.replace(/\{\{\s*repoPath\s*\}\}/gi, '')
  }
  return out
}

export function renderBotSoulForProject(
  bot: PackBot,
  project?: { name: string; path?: string },
  agents?: readonly PackAgent[]
): string {
  const maxWorkers = bot.maxParallelWorkers && bot.maxParallelWorkers > 0 ? bot.maxParallelWorkers : 15
  let body = interpolateProjectTemplate(bot.soul.trim(), project).replace(
    /\{\{\s*maxParallelWorkers\s*\}\}/gi,
    String(maxWorkers)
  )
  const hasRosterPlaceholder = /\{\{\s*agentRoster\s*\}\}/i.test(body)
  if (agents) {
    const rosterMd = formatAgentRosterMarkdown(agents)
    if (hasRosterPlaceholder) {
      body = body.replace(/\{\{\s*agentRoster\s*\}\}/gi, rosterMd)
    } else if (agents.length > 0 && !/^##\s+Agent Roster\b/im.test(body)) {
      body = `${body}\n\n## Agent Roster\n${rosterMd}`
    }
  } else if (hasRosterPlaceholder) {
    body = body.replace(/\{\{\s*agentRoster\s*\}\}/gi, '- _No pack agents currently loaded._')
  }

  const footer = project
    ? `\n\n<!-- orca-agent-packs:bot=${bot.slug} pack=${bot.packSlug} project=${project.name} -->`
    : `\n\n<!-- orca-agent-packs:bot=${bot.slug} pack=${bot.packSlug} -->`
  const projectNote =
    project && !body.includes(project.name)
      ? `\n\n## Project Scope\n- Project: \`${project.name}\`${project.path ? `\n- Repository path: \`${project.path}\`` : ''}`
      : ''
  return `${body}${projectNote}${footer}\n`
}

const BOT_SYNC_MARKER = '.orca-pack-sync.json'

function hashDirInto(hash: ReturnType<typeof createHash>, dir: string, rel = ''): void {
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      hashDirInto(hash, dir, childRel)
    } else if (entry.isFile()) {
      hash.update(`\0${childRel}\0`)
      hash.update(readFileSync(join(dir, childRel)))
    }
  }
}

export function botTemplateFingerprint(args: {
  bot: PackBot
  packDir: string
  project?: { name: string; path?: string }
  agents?: readonly PackAgent[]
}): string {
  const { bot, packDir, project, agents } = args
  const hash = createHash('sha256')
  hash.update(renderBotSoulForProject(bot, project, agents))
  hash.update(JSON.stringify([bot.harness, bot.model ?? '', bot.effort ?? '', bot.skills]))
  for (const skill of bot.skills) {
    const src = join(packDir, 'skills', skill)
    hash.update(`\0skill:${skill}\0`)
    if (existsSync(src)) hashDirInto(hash, src)
  }
  return hash.digest('hex')
}

export function readBotSyncFingerprint(botHomeDir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(botHomeDir, BOT_SYNC_MARKER), 'utf8')) as {
      fingerprint?: unknown
    }
    return typeof parsed.fingerprint === 'string' ? parsed.fingerprint : null
  } catch {
    return null
  }
}

export interface SyncBotResult {
  synced: boolean
  botFolder: string
  botName: string
  writtenPaths: string[]
  automations: BotAutomationSpec[]
  message: string
}

/**
 * Fits a template to the agent the bot actually runs in Orca. The template's model and effort carry over
 * only within the same harness family; an explicit model or effort always wins.
 */
export function botForAgent(bot: PackBot, agent: string | undefined, explicit: { model?: string; effort?: string } = {}): PackBot {
  const harness = agent?.trim() || bot.harness
  const sameFamily = harnessesCompatible(bot.harness, harness)
  const model = explicit.model ?? (sameFamily ? bot.model : undefined)
  const effort = explicit.effort ?? (sameFamily ? bot.effort : undefined)
  const { model: _model, effort: _effort, ...rest } = bot
  return { ...rest, harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

/**
 * Syncs a pack bot's SOUL.md, declared skills, and harness model/effort settings into an existing
 * Orca bot's home folder (`~/.orca/bots/<folder>`). Never overwrites `MEMORY.md` or Orca's
 * generated `bot.json` / `AGENTS.md` / `CLAUDE.md` (and never changes the bot's display name).
 */
export function syncPackBotToHome(args: {
  bot: PackBot
  botHomeDir: string
  botName: string
  packDir: string
  project?: { name: string; path?: string }
  agents?: readonly PackAgent[]
}): SyncBotResult {
  const { bot, botHomeDir, botName, packDir, project, agents } = args
  if (!existsSync(botHomeDir)) {
    throw new Error(`Orca bot folder does not exist: ${botHomeDir}`)
  }

  const writtenPaths: string[] = []

  // 1. Write SOUL.md (Orca reads SOUL.md live on every turn and roster check).
  const soulContent = renderBotSoulForProject(bot, project, agents)
  writeFileSync(join(botHomeDir, 'SOUL.md'), soulContent, 'utf8')
  writtenPaths.push('SOUL.md')

  // 2. Provision only this bot's declared skills into Orca's canonical `skills/` folder
  //    and symlink them into harness skill directories so Orca's bot UI (`realpath` check)
  //    and the live harness both see the exact same skill set without `agentOnly` drift.
  const canonicalSkillsDir = join(botHomeDir, 'skills')
  rmSync(canonicalSkillsDir, { recursive: true, force: true })
  mkdirSync(canonicalSkillsDir, { recursive: true })
  writtenPaths.push('skills')

  const skillTargets = ['.agents/skills']
  if (bot.harness === 'claude' || bot.harness === 'claude-agent-teams') {
    skillTargets.push('.claude/skills')
  } else if (bot.harness === 'opencode' || bot.harness === 'opencode2') {
    skillTargets.push('.opencode/skills')
  }
  for (const relTarget of skillTargets) {
    const absTarget = join(botHomeDir, relTarget)
    rmSync(absTarget, { recursive: true, force: true })
    mkdirSync(absTarget, { recursive: true })
    writtenPaths.push(relTarget)
  }
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir'
  for (const skill of bot.skills) {
    const src = join(packDir, 'skills', skill)
    if (!existsSync(src)) continue
    const canonicalDest = join(canonicalSkillsDir, skill)
    cpSync(src, canonicalDest, { recursive: true })
    for (const relTarget of skillTargets) {
      const linkDest = join(botHomeDir, relTarget, skill)
      try {
        symlinkSync(canonicalDest, linkDest, symlinkType)
      } catch {
        cpSync(canonicalDest, linkDest, { recursive: true })
      }
    }
  }

  // 3. Write harness-native model/effort config in the bot home folder.
  if (bot.harness === 'claude' || bot.harness === 'claude-agent-teams') {
    if (bot.model || bot.effort) {
      const rel = '.claude/settings.local.json'
      const abs = join(botHomeDir, rel)
      mkdirSync(join(botHomeDir, '.claude'), { recursive: true })
      let current: Record<string, unknown> = {}
      if (existsSync(abs)) {
        try {
          const parsed = JSON.parse(readFileSync(abs, 'utf8'))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            current = parsed as Record<string, unknown>
          }
        } catch {
          current = {}
        }
      }
      if (bot.model) current.model = bot.model
      if (bot.effort) current.effortLevel = bot.effort
      writeFileSync(abs, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
      writtenPaths.push(rel)
    }
  } else if (bot.harness === 'codex') {
    if (bot.model || bot.effort) {
      const rel = '.codex/config.toml'
      mkdirSync(join(botHomeDir, '.codex'), { recursive: true })
      const lines = ['# Generated by orca-agent-packs']
      if (bot.model) lines.push(`model = ${JSON.stringify(bot.model)}`)
      if (bot.effort) lines.push(`model_reasoning_effort = ${JSON.stringify(bot.effort)}`)
      writeFileSync(join(botHomeDir, rel), `${lines.join('\n')}\n`, 'utf8')
      writtenPaths.push(rel)
    }
  } else if (bot.harness === 'opencode' || bot.harness === 'opencode2') {
    if (bot.model) {
      const rel = '.opencode/opencode.json'
      mkdirSync(join(botHomeDir, '.opencode'), { recursive: true })
      writeFileSync(
        join(botHomeDir, rel),
        `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: bot.model }, null, 2)}\n`,
        'utf8'
      )
      writtenPaths.push(rel)
    }
  }

  writeFileSync(
    join(botHomeDir, BOT_SYNC_MARKER),
    `${JSON.stringify({ fingerprint: botTemplateFingerprint({ bot, packDir, project, agents }) }, null, 2)}\n`,
    'utf8'
  )

  return {
    synced: true,
    botFolder: botHomeDir,
    botName,
    writtenPaths,
    automations: bot.automations,
    message: `Synced bot "${botName}" from pack "${bot.packSlug}" (${writtenPaths.join(', ')}).`
  }
}

export type OrcaCliRunner = (args: string[]) => Promise<string>

export async function runOrcaCli(args: string[]): Promise<string> {
  const candidates =
    process.platform === 'win32'
      ? ['orca', 'orca.cmd', 'orca.exe']
      : [
          'orca',
          '/Applications/Orca.app/Contents/Resources/bin/orca',
          join(homedir(), '.local', 'bin', 'orca')
        ]
  let lastError: unknown = null
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      })
      return stdout
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      lastError = error
      if (code === 'ENOENT') continue
      throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Orca CLI not found.')
}

interface ExistingOrcaAutomation {
  id?: string
  name?: string
  botId?: string
  botName?: string
  bot?: string | { botId?: string; botName?: string; name?: string }
  enabled?: boolean
  status?: string
  schedule?: string
  trigger?: string
  rrule?: string
  cron?: string
  prompt?: string
}

function parseAutomationsListJson(raw: string): ExistingOrcaAutomation[] {
  const parsed = JSON.parse(raw) as
    | ExistingOrcaAutomation[]
    | {
        automations?: ExistingOrcaAutomation[]
        result?: { automations?: ExistingOrcaAutomation[] }
      }
  if (Array.isArray(parsed)) return parsed
  if (parsed && Array.isArray(parsed.result?.automations)) return parsed.result.automations
  if (parsed && Array.isArray(parsed.automations)) return parsed.automations
  return []
}

function automationBelongsToBot(
  item: ExistingOrcaAutomation,
  botName: string,
  botId?: string
): boolean {
  const nestedBot = typeof item.bot === 'object' && item.bot !== null ? item.bot : null
  const itemBotId = item.botId ?? nestedBot?.botId
  if (botId && itemBotId && itemBotId === botId) return true
  const targetLower = botName.trim().toLowerCase()
  const itemBotName =
    item.botName ??
    nestedBot?.botName ??
    nestedBot?.name ??
    (typeof item.bot === 'string' ? item.bot : undefined)
  if (itemBotName && itemBotName.trim().toLowerCase() === targetLower) return true
  return false
}

export interface SyncBotAutomationsResult {
  created: string[]
  updated: string[]
  existing: string[]
  warnings: string[]
}

/**
 * Registers or updates a pack bot's declared automations in Orca via `orca automations`.
 * Idempotent by automation name + bot; never duplicates existing automations.
 */
export async function syncBotAutomations(args: {
  bot: PackBot
  botName: string
  botId?: string
  botAgent?: string
  project?: { name: string; path?: string }
  runOrca?: OrcaCliRunner
}): Promise<SyncBotAutomationsResult> {
  const { bot, botName, botId, botAgent, project, runOrca = runOrcaCli } = args
  const result: SyncBotAutomationsResult = {
    created: [],
    updated: [],
    existing: [],
    warnings: []
  }
  if (bot.automations.length === 0) return result

  let existingList: ExistingOrcaAutomation[] = []
  try {
    const raw = await runOrca(['automations', 'list', '--json'])
    existingList = parseAutomationsListJson(raw)
  } catch (error) {
    result.warnings.push(
      `Could not list Orca automations: ${error instanceof Error ? error.message : String(error)}`
    )
    return result
  }

  for (const auto of bot.automations) {
    const name = auto.name.trim()
    const schedule = auto.schedule.trim()
    const prompt = interpolateProjectTemplate(auto.prompt.trim(), project)
    if (!name || !schedule || !prompt) continue
    const wantEnabled = auto.enabled !== false

    const match = existingList.find(
      (item) =>
        item.name &&
        item.name.trim().toLowerCase() === name.toLowerCase() &&
        automationBelongsToBot(item, botName, botId)
    )

    if (!match) {
      const cliArgs = [
        'automations',
        'create',
        '--name',
        name,
        '--bot',
        botName,
        '--trigger',
        schedule,
        '--prompt',
        prompt
      ]
      if (bot.harness && botAgent && !harnessesCompatible(bot.harness, botAgent)) {
        cliArgs.push('--agent', bot.harness)
      }
      if (bot.model) {
        cliArgs.push('--model', bot.model)
      }
      if (bot.effort) {
        cliArgs.push('--effort', bot.effort)
      }
      cliArgs.push(wantEnabled ? '--enabled' : '--disabled', '--json')
      try {
        await runOrca(cliArgs)
        result.created.push(name)
      } catch (error) {
        result.warnings.push(
          `Failed to register automation "${name}": ${error instanceof Error ? error.message : String(error)}`
        )
      }
      continue
    }

    const currentEnabled =
      typeof match.enabled === 'boolean'
        ? match.enabled
        : match.status
          ? match.status.toLowerCase() !== 'disabled' && match.status.toLowerCase() !== 'paused'
          : undefined
    const currentSchedule = (match.trigger ?? match.rrule ?? match.schedule ?? match.cron ?? '').trim()
    const currentPrompt = (match.prompt ?? '').trim()
    const needsUpdate =
      Boolean(match.id) &&
      ((currentEnabled !== undefined && currentEnabled !== wantEnabled) ||
        (currentSchedule.length > 0 && currentSchedule !== schedule) ||
        (currentPrompt.length > 0 && currentPrompt !== prompt))

    if (needsUpdate && match.id) {
      const editArgs = [
        'automations',
        'edit',
        match.id,
        '--trigger',
        schedule,
        '--prompt',
        prompt,
        wantEnabled ? '--enabled' : '--disabled',
        '--json'
      ]
      try {
        await runOrca(editArgs)
        result.updated.push(name)
      } catch (error) {
        result.warnings.push(
          `Failed to update automation "${name}": ${error instanceof Error ? error.message : String(error)}`
        )
      }
    } else {
      result.existing.push(name)
    }
  }

  return result
}

export function suggestedProjectBotName(bot: PackBot, projectName?: string): string {
  const cleanProject = projectName?.trim()
  if (!cleanProject || cleanProject === '~') return bot.name
  return `${bot.name} (${cleanProject})`
}

export const PACK_BOT_SLUG = 'pack-bot'
const PACK_BOT_ALIASES = new Set(['pack-bot', 'shipwright'])

export interface ReachableOrcaBot {
  id: string
  name: string
  agent?: string
  paused?: boolean
  specialty?: string | null
  server?: {
    name?: string | null
    on?: string | null
  } | null
}

function specialtyLooksLikePackBot(specialty: string | null | undefined): boolean {
  if (!specialty) return false
  return (
    /\byou are\s+\*{0,2}(?:pack\s*bot|shipwright)\*{0,2}\b/i.test(specialty) ||
    /orca-agent-packs:bot=(?:pack-bot|shipwright)\b/i.test(specialty)
  )
}

export function isPackBotReachableEntry(bot: ReachableOrcaBot): boolean {
  const nameSlug = slugify(bot.name)
  if (PACK_BOT_ALIASES.has(nameSlug)) return true
  if (specialtyLooksLikePackBot(bot.specialty)) return true
  return false
}

export function findInstalledPackBot(
  installed: readonly InstalledOrcaBotSummary[]
): InstalledOrcaBotSummary | null {
  return (
    installed.find((b) => b.syncedBotSlug && PACK_BOT_ALIASES.has(b.syncedBotSlug.toLowerCase())) ??
    installed.find((b) => PACK_BOT_ALIASES.has(slugify(b.folder))) ??
    installed.find((b) => PACK_BOT_ALIASES.has(slugify(b.name))) ??
    installed.find((b) => specialtyLooksLikePackBot(b.soulPreview)) ??
    null
  )
}

export function findReachablePackBot(
  installed: readonly InstalledOrcaBotSummary[],
  reachable: readonly ReachableOrcaBot[]
): InstalledOrcaBotSummary | null {
  const localMatch = findInstalledPackBot(installed)
  if (localMatch) return localMatch
  const remoteMatch = reachable.find((b) => isPackBotReachableEntry(b))
  if (!remoteMatch) return null
  const serverName = (remoteMatch.server?.name || remoteMatch.server?.on || '').trim() || undefined
  const preview = (remoteMatch.specialty ?? '').replace(/\s+/g, ' ').trim()
  return {
    id: remoteMatch.id,
    name: remoteMatch.name,
    folder: slugify(remoteMatch.name) || PACK_BOT_SLUG,
    folderPath: serverName ? `${serverName} (paired)` : '',
    agent: remoteMatch.agent || 'claude',
    soulPreview: preview.length > 140 ? `${preview.slice(0, 137)}...` : preview,
    syncedBotSlug: PACK_BOT_SLUG,
    ...(serverName ? { linkedHost: serverName } : {})
  }
}

export function findMatchingInstalledBot(
  installed: readonly InstalledOrcaBotSummary[],
  bot: PackBot,
  projectName?: string
): InstalledOrcaBotSummary | null {
  if (bot.slug === PACK_BOT_SLUG && !projectName?.trim()) {
    const existingPackBot = findInstalledPackBot(installed)
    if (existingPackBot) return existingPackBot
  }
  const wantedName = suggestedProjectBotName(bot, projectName).toLowerCase()
  const wantedSlug = slugify(wantedName)
  const cleanProjectLower = projectName?.trim().toLowerCase()
  return (
    installed.find(
      (b) =>
        b.name.toLowerCase() === wantedName ||
        slugify(b.name) === wantedSlug ||
        slugify(b.folder) === wantedSlug
    ) ??
    (cleanProjectLower
      ? installed.find(
          (b) =>
            b.syncedBotSlug === bot.slug &&
            b.syncedProject?.trim().toLowerCase() === cleanProjectLower
        )
      : undefined) ??
    installed.find(
      (b) =>
        b.syncedBotSlug === bot.slug ||
        slugify(b.folder) === bot.slug ||
        slugify(b.folder).startsWith(`${bot.slug}-`)
    ) ??
    installed.find((b) => b.name.toLowerCase() === bot.name.toLowerCase()) ??
    null
  )
}
