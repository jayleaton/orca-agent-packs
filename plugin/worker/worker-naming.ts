import { basename } from 'node:path'
import { runOrcaCli, type OrcaCliRunner } from './fleet-collector'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function deriveTaskFromWorktreeName(worktreeName: string, agentSlug?: string): string {
  let clean = worktreeName.trim()
  if (agentSlug) {
    const slugRe = new RegExp(`^${escapeRegExp(agentSlug)}[-_/]+`, 'i')
    clean = clean.replace(slugRe, '')
  }
  clean = clean.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clean || worktreeName.trim()
}

/**
 * Computes `<Agent> — <task>` for an Orca worker chat title, or returns null
 * if the title already carries the pack agent's name prefix.
 */
export function formatWorkerChatTitle(
  agentName: string,
  currentTitle: string | null | undefined,
  worktreeName?: string,
  agentSlug?: string
): string | null {
  const cleanAgent = agentName.trim()
  if (!cleanAgent) return null
  const rawTitle = (currentTitle ?? '').replace(/\s+/g, ' ').trim()

  const alreadyPrefixedRe = new RegExp(
    `^${escapeRegExp(cleanAgent)}(?:\\s*(?:—|–|-|:)\\s+|\\s*$)`,
    'i'
  )
  if (rawTitle && alreadyPrefixedRe.test(rawTitle)) {
    return null
  }

  let taskPart = rawTitle
  if (
    !taskPart ||
    (worktreeName && taskPart.toLowerCase() === worktreeName.trim().toLowerCase())
  ) {
    taskPart = worktreeName ? deriveTaskFromWorktreeName(worktreeName, agentSlug) : ''
  }

  // Strip a redundant leading `<slug>-` or `<slug>: ` if present on the task text.
  if (agentSlug && taskPart) {
    const slugPrefixRe = new RegExp(`^${escapeRegExp(agentSlug)}(?:\\s*(?:—|–|-|:)\\s+|[-_])`, 'i')
    const stripped = taskPart.replace(slugPrefixRe, '').trim()
    if (stripped) taskPart = stripped
  }

  const combined = taskPart ? `${cleanAgent} — ${taskPart}` : cleanAgent
  return combined.length > 140 ? `${combined.slice(0, 137)}…` : combined
}

interface RawPsWorktree {
  worktreeId?: string
  path?: string
  displayName?: string
  agents?: {
    orcaSessionId?: string | null
    conversationName?: string | null
    displayName?: string | null
    taskTitle?: string | null
  }[]
}

export async function renameWorktreeAgentChats(args: {
  worktreeId?: string
  worktreePath?: string
  worktreeName: string
  agentSlug: string
  agentName: string
  renamedSessions: Set<string>
  runOrca?: OrcaCliRunner
  log?: (line: string) => void
}): Promise<{ renamed: { sessionId: string; title: string }[]; foundAnySession: boolean }> {
  const runOrca = args.runOrca ?? runOrcaCli
  const psRaw = await runOrca(['worktree', 'ps', '--json'], 4000).catch(() => '')
  if (!psRaw.trim()) return { renamed: [], foundAnySession: false }

  let worktrees: RawPsWorktree[] = []
  try {
    const parsed = JSON.parse(psRaw) as { ok?: boolean; result?: { worktrees?: RawPsWorktree[] } }
    worktrees = parsed?.result?.worktrees ?? []
  } catch {
    return { renamed: [], foundAnySession: false }
  }

  const targetPathNorm = args.worktreePath ? normalizePath(args.worktreePath) : ''
  const targetNameLower = args.worktreeName.trim().toLowerCase()
  const matched = worktrees.find((wt) => {
    if (args.worktreeId && wt.worktreeId && wt.worktreeId === args.worktreeId) return true
    if (targetPathNorm && wt.path && normalizePath(wt.path) === targetPathNorm) return true
    if (targetNameLower) {
      if (wt.displayName && wt.displayName.trim().toLowerCase() === targetNameLower) return true
      if (wt.path && basename(wt.path).toLowerCase() === targetNameLower) return true
    }
    return false
  })

  if (!matched || !Array.isArray(matched.agents) || matched.agents.length === 0) {
    return { renamed: [], foundAnySession: false }
  }

  const renamed: { sessionId: string; title: string }[] = []
  let foundAnySession = false

  for (const ag of matched.agents) {
    const sessionId = typeof ag.orcaSessionId === 'string' ? ag.orcaSessionId.trim() : ''
    if (!sessionId) continue
    foundAnySession = true
    if (args.renamedSessions.has(sessionId)) continue

    const currentTitle = ag.conversationName || ag.displayName || ag.taskTitle || ''
    const nextTitle = formatWorkerChatTitle(
      args.agentName,
      currentTitle,
      args.worktreeName,
      args.agentSlug
    )
    if (!nextTitle) {
      args.renamedSessions.add(sessionId)
      continue
    }

    try {
      const out = await runOrca(
        ['chat', 'rename', '--session', sessionId, '--name', nextTitle, '--json'],
        4000
      )
      const parsed = out.trim() ? (JSON.parse(out) as { ok?: boolean }) : { ok: true }
      if (parsed?.ok !== false) {
        args.renamedSessions.add(sessionId)
        renamed.push({ sessionId, title: nextTitle })
        args.log?.(`Renamed worker chat ${sessionId} to "${nextTitle}"`)
      }
    } catch {
      // Retry on the next reconciliation tick while still within TTL.
    }
  }

  return { renamed, foundAnySession }
}
