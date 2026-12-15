import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentFallbackSpec, BotAutomationSpec, McpServerSpec } from '../src/protocol'

export interface PackAgent {
  slug: string
  name: string
  description: string
  harness: string
  model?: string
  effort?: string
  fallbacks: AgentFallbackSpec[]
  skills: string[]
  mcp: Record<string, McpServerSpec>
  args: string[]
  instructions: string
  packSlug: string
  packUrl: string
  hasLocalChanges?: boolean
}

export interface PackBot {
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
  packSlug: string
  packUrl: string
  hasLocalChanges?: boolean
}

export interface LoadedPack {
  slug: string
  url: string
  dir: string
  agents: PackAgent[]
  bots: PackBot[]
  skills: string[]
  hasLocalChanges?: boolean
}

export interface PackValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
  agentCount: number
  botCount: number
  skillCount: number
  hasMetaFile: boolean
}

export function validatePackDir(packDir: string): PackValidationResult {
  const errors: string[] = []
  const warnings: string[] = []
  let agentCount = 0
  let botCount = 0
  let skillCount = 0
  let hasMetaFile = false

  if (!packDir || !existsSync(packDir)) {
    return {
      valid: false,
      errors: [`Pack directory does not exist: ${packDir || '(empty path)'}`],
      warnings,
      agentCount,
      botCount,
      skillCount,
      hasMetaFile
    }
  }
  try {
    if (!statSync(packDir).isDirectory()) {
      return {
        valid: false,
        errors: [`Pack path is not a directory: ${packDir}`],
        warnings,
        agentCount,
        botCount,
        skillCount,
        hasMetaFile
      }
    }
  } catch (err) {
    return {
      valid: false,
      errors: [`Cannot inspect pack directory: ${err instanceof Error ? err.message : String(err)}`],
      warnings,
      agentCount,
      botCount,
      skillCount,
      hasMetaFile
    }
  }

  const metaPath = join(packDir, '.orca-pack.json')
  if (existsSync(metaPath)) {
    hasMetaFile = true
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push('.orca-pack.json must contain a JSON object.')
      } else {
        const rec = parsed as Record<string, unknown>
        if (
          rec.updatePolicy !== undefined &&
          rec.updatePolicy !== 'auto' &&
          rec.updatePolicy !== 'notify' &&
          rec.updatePolicy !== 'off'
        ) {
          errors.push('.orca-pack.json "updatePolicy" must be "auto", "notify", or "off".')
        }
        if (
          rec.pinnedAgents !== undefined &&
          (!Array.isArray(rec.pinnedAgents) || !rec.pinnedAgents.every((v) => typeof v === 'string'))
        ) {
          errors.push('.orca-pack.json "pinnedAgents" must be an array of strings.')
        }
        if (
          rec.pinnedBots !== undefined &&
          (!Array.isArray(rec.pinnedBots) || !rec.pinnedBots.every((v) => typeof v === 'string'))
        ) {
          errors.push('.orca-pack.json "pinnedBots" must be an array of strings.')
        }
      }
    } catch (err) {
      errors.push(`.orca-pack.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const knownSkills = new Set<string>()
  const skillsDir = join(packDir, 'skills')
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const skillFile = join(skillsDir, entry.name, 'SKILL.md')
      if (!existsSync(skillFile)) {
        warnings.push(`skills/${entry.name}/ is missing SKILL.md and will be ignored.`)
        continue
      }
      try {
        const text = readFileSync(skillFile, 'utf8')
        if (!text.trim()) {
          errors.push(`skills/${entry.name}/SKILL.md is empty.`)
        } else {
          knownSkills.add(entry.name)
          skillCount++
        }
      } catch {
        errors.push(`skills/${entry.name}/SKILL.md is unreadable.`)
      }
    }
  }

  const agentsDir = join(packDir, 'agents')
  if (existsSync(agentsDir) && statSync(agentsDir).isDirectory()) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const agentFile = join(agentsDir, entry.name, 'agent.md')
      if (!existsSync(agentFile)) {
        warnings.push(`agents/${entry.name}/ is missing agent.md and will be ignored.`)
        continue
      }
      try {
        const content = readFileSync(agentFile, 'utf8')
        const { data } = parseFrontmatter(content)
        const harness = typeof data.harness === 'string' ? data.harness.trim() : ''
        if (!harness) {
          errors.push(`agents/${entry.name}/agent.md is missing required frontmatter key "harness".`)
          continue
        }
        if (data.skills !== undefined && !Array.isArray(data.skills)) {
          errors.push(`agents/${entry.name}/agent.md frontmatter "skills" must be a YAML list.`)
          continue
        }
        if (Array.isArray(data.skills)) {
          for (const s of data.skills) {
            const name = String(s ?? '').trim()
            if (name && (name.includes('..') || name.includes('/'))) {
              errors.push(`agents/${entry.name}/agent.md references invalid skill name "${name}".`)
            } else if (name && knownSkills.size > 0 && !knownSkills.has(name)) {
              warnings.push(`agents/${entry.name}/agent.md references skill "${name}" not found in skills/.`)
            }
          }
        }
        agentCount++
      } catch {
        errors.push(`agents/${entry.name}/agent.md is unreadable.`)
      }
    }
  }

  const botsDir = join(packDir, 'bots')
  if (existsSync(botsDir) && statSync(botsDir).isDirectory()) {
    for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const botFile = join(botsDir, entry.name, 'bot.md')
      if (!existsSync(botFile)) {
        warnings.push(`bots/${entry.name}/ is missing bot.md and will be ignored.`)
        continue
      }
      try {
        const content = readFileSync(botFile, 'utf8')
        const { data } = parseFrontmatter(content)
        const rawMax = data.maxParallelWorkers ?? data.max_parallel_workers
        if (rawMax !== undefined) {
          const num = typeof rawMax === 'number' ? rawMax : Number.parseInt(String(rawMax), 10)
          if (!Number.isFinite(num) || num <= 0) {
            errors.push(`bots/${entry.name}/bot.md "maxParallelWorkers" must be a positive integer.`)
            continue
          }
        }
        if (data.automations !== undefined) {
          if (!Array.isArray(data.automations)) {
            errors.push(`bots/${entry.name}/bot.md "automations" must be a YAML list.`)
            continue
          }
          for (const auto of data.automations) {
            const rec = auto && typeof auto === 'object' ? (auto as Record<string, unknown>) : null
            if (
              !rec ||
              typeof rec.name !== 'string' ||
              !rec.name.trim() ||
              typeof rec.schedule !== 'string' ||
              !rec.schedule.trim() ||
              typeof rec.prompt !== 'string' ||
              !rec.prompt.trim()
            ) {
              errors.push(
                `bots/${entry.name}/bot.md has an automation missing required "name", "schedule", or "prompt".`
              )
            }
          }
        }
        botCount++
      } catch {
        errors.push(`bots/${entry.name}/bot.md is unreadable.`)
      }
    }
  }

  if (agentCount === 0 && botCount === 0 && skillCount === 0 && !hasMetaFile) {
    errors.push(
      'Not a valid agent pack: expected at least one of agents/<name>/agent.md, bots/<id>/bot.md, skills/<name>/SKILL.md, or .orca-pack.json.'
    )
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    agentCount,
    botCount,
    skillCount,
    hasMetaFile
  }
}

/** OpenCode 1 and OpenCode 2 read the same `.opencode/` config and skill folders, so a template for either fits both. */
export function harnessesCompatible(a: string | undefined, b: string | undefined): boolean {
  const family = (h: string | undefined) => (h === 'opencode2' ? 'opencode' : h)
  return family(a) === family(b)
}

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function parseYamlValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed)
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed)
    } catch {
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const inner = trimmed.slice(1, -1).trim()
        if (!inner) return []
        return inner.split(',').map((item) => parseYamlValue(item))
      }
    }
  }
  return unquoteYamlScalar(trimmed)
}

interface IndentedLine {
  indent: number
  text: string
}

function stripYamlComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && inDouble) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      continue
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function parseYamlBlock(lines: IndentedLine[], startIndex: number, minIndent: number): [unknown, number] {
  if (startIndex >= lines.length) return [{}, startIndex]
  const first = lines[startIndex]
  if (first.indent < minIndent) return [{}, startIndex]

  if (first.text.startsWith('- ') || first.text === '-') {
    const arr: unknown[] = []
    let idx = startIndex
    const listIndent = first.indent
    while (idx < lines.length && lines[idx].indent === listIndent && (lines[idx].text.startsWith('- ') || lines[idx].text === '-')) {
      const rest = lines[idx].text.slice(1).trim()
      idx++
      if (!rest) {
        if (idx < lines.length && lines[idx].indent > listIndent) {
          const [nested, nextIdx] = parseYamlBlock(lines, idx, lines[idx].indent)
          arr.push(nested)
          idx = nextIdx
        } else {
          arr.push(null)
        }
        continue
      }
      const colonPos = findKeyColon(rest)
      if (colonPos > 0) {
        const itemObj: Record<string, unknown> = {}
        const key = unquoteYamlScalar(rest.slice(0, colonPos))
        const valRaw = rest.slice(colonPos + 1).trim()
        if (valRaw) {
          itemObj[key] = parseYamlValue(valRaw)
        } else if (idx < lines.length && lines[idx].indent > listIndent + 2) {
          const [nested, nextIdx] = parseYamlBlock(lines, idx, lines[idx].indent)
          itemObj[key] = nested
          idx = nextIdx
        } else {
          itemObj[key] = null
        }
        if (idx < lines.length && lines[idx].indent > listIndent) {
          const [more, nextIdx] = parseYamlBlock(lines, idx, lines[idx].indent)
          if (more && typeof more === 'object' && !Array.isArray(more)) {
            Object.assign(itemObj, more)
          }
          idx = nextIdx
        }
        arr.push(itemObj)
      } else {
        arr.push(parseYamlValue(rest))
      }
    }
    return [arr, idx]
  }

  const obj: Record<string, unknown> = {}
  let idx = startIndex
  const mapIndent = first.indent
  while (idx < lines.length && lines[idx].indent >= mapIndent) {
    if (lines[idx].indent > mapIndent) {
      idx++
      continue
    }
    const line = lines[idx].text
    if (line.startsWith('- ') || line === '-') break
    const colonPos = findKeyColon(line)
    if (colonPos <= 0) {
      idx++
      continue
    }
    const key = unquoteYamlScalar(line.slice(0, colonPos))
    const valRaw = line.slice(colonPos + 1).trim()
    idx++
    if (valRaw === '|' || valRaw === '>') {
      const blockLines: string[] = []
      const blockIndent = idx < lines.length ? lines[idx].indent : mapIndent + 2
      while (idx < lines.length && lines[idx].indent >= blockIndent) {
        blockLines.push(lines[idx].text)
        idx++
      }
      obj[key] = valRaw === '>' ? blockLines.join(' ') : blockLines.join('\n')
    } else if (valRaw !== '') {
      obj[key] = parseYamlValue(valRaw)
    } else if (idx < lines.length && lines[idx].indent > mapIndent) {
      const [nested, nextIdx] = parseYamlBlock(lines, idx, lines[idx].indent)
      obj[key] = nested
      idx = nextIdx
    } else {
      obj[key] = null
    }
  }
  return [obj, idx]
}

function findKeyColon(line: string): number {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === ':' && !inSingle && !inDouble) {
      if (i + 1 === line.length || /\s/.test(line[i + 1])) return i
    }
  }
  return -1
}

export function parseFrontmatter(markdown: string): {
  data: Record<string, unknown>
  body: string
} {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { data: {}, body: normalized.trim() }
  }
  const endMatch = /\n---(?:\n|$)/.exec(normalized.slice(4))
  if (!endMatch) {
    return { data: {}, body: normalized.trim() }
  }
  const yamlText = normalized.slice(4, 4 + endMatch.index)
  const body = normalized.slice(4 + endMatch.index + endMatch[0].length).trim()
  const lines: IndentedLine[] = []
  for (const rawLine of yamlText.split('\n')) {
    const cleaned = stripYamlComment(rawLine)
    if (!cleaned.trim()) continue
    const indent = cleaned.length - cleaned.trimStart().length
    lines.push({ indent, text: cleaned.trim() })
  }
  if (lines.length === 0) return { data: {}, body }
  const [parsed] = parseYamlBlock(lines, 0, lines[0].indent)
  const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
  return { data, body }
}

function normalizeFallbacks(raw: unknown): AgentFallbackSpec[] {
  if (!Array.isArray(raw)) return []
  const result: AgentFallbackSpec[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      result.push({ harness: item.trim() })
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>
      if (typeof rec.harness === 'string' && rec.harness.trim()) {
        result.push({
          harness: rec.harness.trim(),
          ...(typeof rec.model === 'string' && rec.model.trim() ? { model: rec.model.trim() } : {}),
          ...(typeof rec.effort === 'string' && rec.effort.trim() ? { effort: rec.effort.trim() } : {})
        })
      }
    }
  }
  return result
}

function normalizeMcp(raw: unknown): Record<string, McpServerSpec> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, McpServerSpec> = {}
  for (const [name, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>
    const spec: McpServerSpec = {}
    if (typeof rec.command === 'string' && rec.command.trim()) spec.command = rec.command.trim()
    if (Array.isArray(rec.args)) spec.args = rec.args.map((a) => String(a))
    if (rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)) {
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(rec.env as Record<string, unknown>)) {
        if (v !== null && v !== undefined) env[k] = String(v)
      }
      spec.env = env
    }
    if (typeof rec.url === 'string' && rec.url.trim()) spec.url = rec.url.trim()
    if (rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)) {
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(rec.headers as Record<string, unknown>)) {
        if (v !== null && v !== undefined) headers[k] = String(v)
      }
      spec.headers = headers
    }
    if (spec.command || spec.url) {
      out[name] = spec
    }
  }
  return out
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((v) => (typeof v === 'string' ? v.trim() : String(v ?? '').trim()))
    .filter((v) => v.length > 0 && !v.includes('..') && !v.includes('/'))
}

export function parseAgentMarkdown(
  markdown: string,
  dirName: string,
  packSlug: string,
  packUrl: string
): PackAgent | null {
  const { data, body } = parseFrontmatter(markdown)
  const harness = typeof data.harness === 'string' ? data.harness.trim() : ''
  if (!harness) return null
  const slug = slugify(dirName)
  if (!slug) return null
  const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : dirName
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : undefined
  const effort = typeof data.effort === 'string' && data.effort.trim() ? data.effort.trim() : undefined
  const skills = normalizeStringList(data.skills)
  const args = Array.isArray(data.args) ? data.args.map((a) => String(a)) : []
  return {
    slug,
    name,
    description,
    harness,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    fallbacks: normalizeFallbacks(data.fallbacks),
    skills,
    mcp: normalizeMcp(data.mcp),
    args,
    instructions: body,
    packSlug,
    packUrl
  }
}

function normalizeAutomations(raw: unknown): BotAutomationSpec[] {
  if (!Array.isArray(raw)) return []
  const result: BotAutomationSpec[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    const schedule = typeof rec.schedule === 'string' ? rec.schedule.trim() : ''
    const prompt = typeof rec.prompt === 'string' ? rec.prompt.trim() : ''
    if (!name || !schedule || !prompt) continue
    result.push({
      name,
      schedule,
      prompt,
      ...(typeof rec.enabled === 'boolean' ? { enabled: rec.enabled } : {})
    })
  }
  return result
}

export function parseBotMarkdown(
  markdown: string,
  dirName: string,
  packSlug: string,
  packUrl: string
): PackBot | null {
  const { data, body } = parseFrontmatter(markdown)
  const slug = slugify(dirName)
  if (!slug) return null
  const harness = typeof data.harness === 'string' && data.harness.trim() ? data.harness.trim() : 'claude'
  const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : dirName
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : undefined
  const effort = typeof data.effort === 'string' && data.effort.trim() ? data.effort.trim() : undefined
  const rawMax = data.maxParallelWorkers ?? data.max_parallel_workers
  const parsedMax =
    typeof rawMax === 'number'
      ? Math.floor(rawMax)
      : typeof rawMax === 'string' && /^\d+$/.test(rawMax.trim())
        ? Number.parseInt(rawMax.trim(), 10)
        : undefined
  const maxParallelWorkers = parsedMax && parsedMax > 0 ? parsedMax : undefined
  return {
    slug,
    name,
    description,
    harness,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(maxParallelWorkers ? { maxParallelWorkers } : {}),
    skills: normalizeStringList(data.skills),
    automations: normalizeAutomations(data.automations),
    soul: body,
    packSlug,
    packUrl
  }
}

export function loadPackFromDir(packDir: string, packSlug: string, packUrl: string): LoadedPack {
  const skillsDir = join(packDir, 'skills')
  const skills: string[] = []
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (existsSync(join(skillsDir, entry.name, 'SKILL.md'))) {
        skills.push(entry.name)
      }
    }
    skills.sort()
  }

  const agentsDir = join(packDir, 'agents')
  const agents: PackAgent[] = []
  if (existsSync(agentsDir) && statSync(agentsDir).isDirectory()) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const agentFile = join(agentsDir, entry.name, 'agent.md')
      if (!existsSync(agentFile)) continue
      try {
        const content = readFileSync(agentFile, 'utf8')
        const parsed = parseAgentMarkdown(content, entry.name, packSlug, packUrl)
        if (parsed) agents.push(parsed)
      } catch {
        // Ignore unreadable agent file so other agents in the pack still load.
      }
    }
    agents.sort((a, b) => a.slug.localeCompare(b.slug))
  }

  const botsDir = join(packDir, 'bots')
  const bots: PackBot[] = []
  if (existsSync(botsDir) && statSync(botsDir).isDirectory()) {
    for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const botFile = join(botsDir, entry.name, 'bot.md')
      if (!existsSync(botFile)) continue
      try {
        const content = readFileSync(botFile, 'utf8')
        const parsed = parseBotMarkdown(content, entry.name, packSlug, packUrl)
        if (parsed) bots.push(parsed)
      } catch {
        // Ignore unreadable bot file so other bots still load.
      }
    }
    bots.sort((a, b) => a.slug.localeCompare(b.slug))
  }

  return { slug: packSlug, url: packUrl, dir: packDir, agents, bots, skills }
}
