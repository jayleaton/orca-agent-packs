import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, join } from 'node:path'
import type { WorkspaceRecordEntry } from '../src/protocol'
import { localPacksBaseDir } from './pack-sync'

const MAX_STORED_RECORDS = 100

export function workspaceRecordsFilePath(home = homedir()): string {
  return join(localPacksBaseDir(home), '.workspace-records.json')
}

export function encodeClaudeProjectDirName(workspacePath: string): string {
  // Claude Code encodes project directories by replacing any non-alphanumeric character with '-'.
  return workspacePath.replace(/[^A-Za-z0-9-]/g, '-')
}

export function observeClaudeSessionApiParams(
  workspacePath: string,
  home = homedir()
): { model?: string; effort?: string; source?: string } | null {
  if (!workspacePath) return null
  const projDir = join(home, '.claude', 'projects', encodeClaudeProjectDirName(workspacePath))
  if (!existsSync(projDir)) return null
  let newestFile: string | null = null
  let newestMtime = -1
  try {
    for (const entry of readdirSync(projDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const full = join(projDir, entry.name)
      const mtime = statSync(full).mtimeMs
      if (mtime > newestMtime) {
        newestMtime = mtime
        newestFile = full
      }
    }
  } catch {
    return null
  }
  if (!newestFile) return null
  try {
    const raw = readFileSync(newestFile, 'utf8')
    const lines = raw.trim().split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line.includes('"api-request"')) continue
      try {
        const parsed = JSON.parse(line) as {
          type?: string
          params?: { model?: string; output_config?: { effort?: string } }
        }
        if (parsed.type !== 'api-request' || !parsed.params) continue
        const model = typeof parsed.params.model === 'string' ? parsed.params.model : undefined
        const effort =
          typeof parsed.params.output_config?.effort === 'string'
            ? parsed.params.output_config.effort
            : undefined
        if (model || effort) {
          return {
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            source: `claude-jsonl:${basename(newestFile)}`
          }
        }
      } catch {
        // Ignore malformed JSONL line.
      }
    }
  } catch {
    return null
  }
  return null
}

function observeWorkspaceConfigParams(
  workspacePath: string,
  harness: string
): { model?: string; effort?: string; source?: string } | null {
  if (!workspacePath || !existsSync(workspacePath)) return null
  if (harness === 'claude' || harness === 'claude-agent-teams') {
    const p = join(workspacePath, '.claude', 'settings.local.json')
    if (existsSync(p)) {
      try {
        const cfg = JSON.parse(readFileSync(p, 'utf8')) as { model?: string; effortLevel?: string }
        if (cfg.model || cfg.effortLevel) {
          return {
            ...(cfg.model ? { model: cfg.model } : {}),
            ...(cfg.effortLevel ? { effort: cfg.effortLevel } : {}),
            source: '.claude/settings.local.json'
          }
        }
      } catch {
        // Ignore unreadable config.
      }
    }
  } else if (harness === 'codex') {
    const p = join(workspacePath, '.codex', 'config.toml')
    if (existsSync(p)) {
      try {
        const text = readFileSync(p, 'utf8')
        const model = /^model\s*=\s*"([^"]+)"/m.exec(text)?.[1]
        const effort = /^model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(text)?.[1]
        if (model || effort) {
          return {
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            source: '.codex/config.toml'
          }
        }
      } catch {
        // Ignore unreadable config.
      }
    }
  } else if (harness === 'opencode' || harness === 'opencode2') {
    const p = join(workspacePath, '.opencode', 'opencode.json')
    if (existsSync(p)) {
      try {
        const cfg = JSON.parse(readFileSync(p, 'utf8')) as { model?: string }
        if (cfg.model) {
          return { model: cfg.model, source: '.opencode/opencode.json' }
        }
      } catch {
        // Ignore unreadable config.
      }
    }
  }
  return null
}

function readDiskSkillNames(workspacePath: string, skillsDir: string): string[] | null {
  if (!workspacePath) return null
  const abs = join(workspacePath, skillsDir)
  if (!existsSync(abs)) return null
  try {
    return readdirSync(abs, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => d.name)
      .sort()
  } catch {
    return null
  }
}

export function enrichWorkspaceRecord(
  entry: WorkspaceRecordEntry,
  home = homedir()
): WorkspaceRecordEntry {
  const next: WorkspaceRecordEntry = { ...entry }
  const diskSkills = readDiskSkillNames(entry.workspacePath, entry.skillsDir || '.agents/skills')
  if (diskSkills) {
    next.skills = diskSkills
  }
  if (entry.harness === 'claude' || entry.harness === 'claude-agent-teams') {
    const observed =
      observeClaudeSessionApiParams(entry.workspacePath, home) ??
      observeWorkspaceConfigParams(entry.workspacePath, entry.harness)
    if (observed) {
      if (observed.model) next.observedModel = observed.model
      if (observed.effort) next.observedEffort = observed.effort
      if (observed.source) next.observedSource = observed.source
    }
  } else if (!next.observedModel && !next.observedEffort) {
    const observed = observeWorkspaceConfigParams(entry.workspacePath, entry.harness)
    if (observed) {
      if (observed.model) next.observedModel = observed.model
      if (observed.effort) next.observedEffort = observed.effort
      if (observed.source) next.observedSource = observed.source
    }
  }
  return next
}

function readStoredRecords(home = homedir()): WorkspaceRecordEntry[] {
  const filePath = workspaceRecordsFilePath(home)
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (Array.isArray(parsed)) return parsed as WorkspaceRecordEntry[]
  } catch {
    // Ignore corrupt file.
  }
  return []
}

function writeStoredRecords(records: readonly WorkspaceRecordEntry[], home = homedir()): void {
  const filePath = workspaceRecordsFilePath(home)
  mkdirSync(localPacksBaseDir(home), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(records.slice(0, MAX_STORED_RECORDS), null, 2)}\n`, 'utf8')
}

export function recordWorkspaceEntry(
  input: Omit<WorkspaceRecordEntry, 'host' | 'recordedAt' | 'updatedAt'> & {
    host?: string
    recordedAt?: string
    updatedAt?: string
  },
  home = homedir()
): WorkspaceRecordEntry {
  const now = new Date().toISOString()
  const existing = readStoredRecords(home)
  const keyPath = input.workspacePath.trim()
  const prevIdx = existing.findIndex(
    (r) => (keyPath && r.workspacePath === keyPath) || (input.workspaceId && r.workspaceId === input.workspaceId)
  )
  const prev = prevIdx >= 0 ? existing[prevIdx] : undefined
  const merged: WorkspaceRecordEntry = enrichWorkspaceRecord(
    {
      ...input,
      host: input.host || hostname(),
      recordedAt: prev?.recordedAt ?? input.recordedAt ?? now,
      updatedAt: input.updatedAt ?? now
    },
    home
  )
  if (prevIdx >= 0) {
    existing.splice(prevIdx, 1)
  }
  existing.unshift(merged)
  writeStoredRecords(existing, home)
  return merged
}

export function listWorkspaceRecords(options?: {
  workspacePath?: string
  limit?: number
  home?: string
}): WorkspaceRecordEntry[] {
  const home = options?.home ?? homedir()
  const limit = options?.limit && options.limit > 0 ? Math.min(options.limit, MAX_STORED_RECORDS) : 25
  let records = readStoredRecords(home)
  if (options?.workspacePath?.trim()) {
    const needle = options.workspacePath.trim().toLowerCase()
    records = records.filter(
      (r) =>
        r.workspacePath.toLowerCase() === needle ||
        r.workspaceName.toLowerCase() === needle ||
        r.workspacePath.toLowerCase().includes(needle)
    )
  }
  return records.slice(0, limit).map((r) => enrichWorkspaceRecord(r, home))
}

export function formatWorkspaceRecordLogLine(entry: WorkspaceRecordEntry): string {
  return `[agent-packs:record] ${JSON.stringify({
    workspace: entry.workspaceName,
    workspacePath: entry.workspacePath,
    host: entry.host,
    mode: entry.mode,
    agent: entry.agentSlug,
    harness: entry.harness,
    requestedModel: entry.requestedModel ?? null,
    requestedEffort: entry.requestedEffort ?? null,
    observedModel: entry.observedModel ?? null,
    observedEffort: entry.observedEffort ?? null,
    observedSource: entry.observedSource ?? null,
    skillsDir: entry.skillsDir,
    skills: entry.skills,
    instructionsFile: entry.instructionsFile ?? null,
    envVarsConfigured: entry.envVarsConfigured,
    updatedAt: entry.updatedAt
  })}`
}
