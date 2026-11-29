import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { BotAutomationSpec, InstalledOrcaBotSummary } from '../src/protocol'
import { slugify, type PackBot } from './pack-parser'

export function orcaBotsRoot(home = homedir()): string {
  return join(home, '.orca', 'bots')
}

export function listInstalledOrcaBots(home = homedir()): InstalledOrcaBotSummary[] {
  const root = orcaBotsRoot(home)
  if (!existsSync(root)) return []
  const bots: InstalledOrcaBotSummary[] = []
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
      if (!parsed.id || !parsed.name) continue
      const soulPath = join(folderPath, 'SOUL.md')
      const soulText = existsSync(soulPath) ? readFileSync(soulPath, 'utf8').trim() : ''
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
        soulPreview: firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine
      })
    } catch {
      // Skip malformed bot folder.
    }
  }
  return bots.sort((a, b) => a.name.localeCompare(b.name))
}

export function renderBotSoulForProject(
  bot: PackBot,
  project?: { name: string; path?: string }
): string {
  let body = bot.soul.trim()
  if (project) {
    body = body.replace(/\{\{\s*project\s*\}\}/gi, project.name)
    if (project.path) {
      body = body.replace(/\{\{\s*repoPath\s*\}\}/gi, project.path)
    } else {
      body = body.replace(/\s*\(`?\{\{\s*repoPath\s*\}\}`?\)/gi, '')
      body = body.replace(/\{\{\s*repoPath\s*\}\}/gi, '')
    }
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

export interface SyncBotResult {
  synced: boolean
  botFolder: string
  botName: string
  writtenPaths: string[]
  automations: BotAutomationSpec[]
  message: string
}

/**
 * Syncs a pack bot's SOUL.md, declared skills, and harness model/effort settings into an existing
 * Orca bot's home folder (`~/.orca/bots/<folder>`). Never overwrites `MEMORY.md` or Orca's
 * generated `bot.json` / `AGENTS.md` / `CLAUDE.md`.
 */
export function syncPackBotToHome(args: {
  bot: PackBot
  botHomeDir: string
  botName: string
  packDir: string
  project?: { name: string; path?: string }
}): SyncBotResult {
  const { bot, botHomeDir, botName, packDir, project } = args
  if (!existsSync(botHomeDir)) {
    throw new Error(`Orca bot folder does not exist: ${botHomeDir}`)
  }

  const writtenPaths: string[] = []

  // 1. Write SOUL.md (Orca reads SOUL.md live on every turn and roster check).
  const soulContent = renderBotSoulForProject(bot, project)
  writeFileSync(join(botHomeDir, 'SOUL.md'), soulContent, 'utf8')
  writtenPaths.push('SOUL.md')

  // 2. Provision only this bot's declared skills into the bot home folder.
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
  for (const skill of bot.skills) {
    const src = join(packDir, 'skills', skill)
    if (!existsSync(src)) continue
    for (const relTarget of skillTargets) {
      cpSync(src, join(botHomeDir, relTarget, skill), { recursive: true })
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

  return {
    synced: true,
    botFolder: botHomeDir,
    botName,
    writtenPaths,
    automations: bot.automations,
    message: `Synced bot "${botName}" from pack "${bot.packSlug}" (${writtenPaths.join(', ')}).`
  }
}

export function suggestedProjectBotName(bot: PackBot, projectName?: string): string {
  const cleanProject = projectName?.trim()
  if (!cleanProject || cleanProject === '~') return bot.name
  return `${bot.name} (${cleanProject})`
}

export function findMatchingInstalledBot(
  installed: readonly InstalledOrcaBotSummary[],
  bot: PackBot,
  projectName?: string
): InstalledOrcaBotSummary | null {
  const wantedName = suggestedProjectBotName(bot, projectName).toLowerCase()
  const wantedSlug = slugify(wantedName)
  return (
    installed.find(
      (b) =>
        b.name.toLowerCase() === wantedName ||
        slugify(b.name) === wantedSlug ||
        slugify(b.folder) === wantedSlug
    ) ??
    installed.find(
      (b) =>
        b.name.toLowerCase() === bot.name.toLowerCase() || slugify(b.folder) === bot.slug
    ) ??
    null
  )
}
