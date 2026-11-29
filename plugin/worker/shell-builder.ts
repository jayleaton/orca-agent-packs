import type { AgentFallbackSpec, McpServerSpec } from '../src/protocol'
import type { PackAgent } from './pack-parser'

const ANTIGRAVITY_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const ANTIGRAVITY_LEVEL_SUFFIX = new RegExp(`^(.+)-(${ANTIGRAVITY_EFFORT_LEVELS.join('|')})$`)

const HARNESS_BINARIES: Record<string, string> = {
  antigravity: 'agy',
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  opencode2: 'opencode',
  pi: 'pi',
  omp: 'omp',
  cursor: 'cursor-agent',
  grok: 'grok'
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function composeAntigravityModel(model: string, effort?: string): string {
  if (!effort) return model
  const match = ANTIGRAVITY_LEVEL_SUFFIX.exec(model)
  return match && match[2] !== effort ? match[1] : model
}

/** Tokenize a POSIX shell command preserving quotes enough to strip conflicting flags safely. */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      // Preserve Windows drive/UNC backslashes (e.g. C:\Users\...\agy.exe) while still allowing
      // POSIX escapes for whitespace/quotes.
      const nextCh = command[i + 1]
      if (nextCh && /[\s"'\\$`]/.test(nextCh)) {
        escaped = true
        continue
      }
      current += ch
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

function stripConflictingHarnessArgs(
  harness: string,
  tokens: readonly string[],
  opts: { hasModel: boolean; hasEffort: boolean; hasMcp: boolean }
): string[] {
  if (tokens.length === 0) return []
  const out: string[] = [tokens[0]]
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok === '--') {
      out.push(...tokens.slice(i))
      break
    }
    if (opts.hasModel) {
      if (tok === '--model' || (harness !== 'claude' && harness !== 'antigravity' && tok === '-m')) {
        i++
        continue
      }
      if (tok.startsWith('--model=') || (harness === 'codex' && tok.startsWith('-m='))) {
        continue
      }
      if (harness === 'codex' && (tok === '-c' || tok === '--config') && tokens[i + 1]?.startsWith('model=')) {
        i++
        continue
      }
    }
    if (opts.hasEffort) {
      if (tok === '--effort' || tok === '--reasoning-effort') {
        i++
        continue
      }
      if (tok.startsWith('--effort=') || tok.startsWith('--reasoning-effort=')) {
        continue
      }
      if (
        harness === 'codex' &&
        (tok === '-c' || tok === '--config') &&
        tokens[i + 1]?.startsWith('model_reasoning_effort=')
      ) {
        i++
        continue
      }
    }
    if (opts.hasMcp) {
      if (harness === 'claude' && tok === '--mcp-config') {
        i++
        continue
      }
      if (harness === 'antigravity' && tok === '--settings') {
        i++
        continue
      }
    }
    out.push(tok)
  }
  return out
}

function insertArgsBeforeSeparator(tokens: readonly string[], inserted: readonly string[]): string[] {
  const sepIndex = tokens.indexOf('--')
  if (sepIndex === -1) return [...tokens, ...inserted]
  return [...tokens.slice(0, sepIndex), ...inserted, ...tokens.slice(sepIndex)]
}

function buildClaudeMcpPayload(mcp: Record<string, McpServerSpec>): string {
  const mcpServers: Record<string, unknown> = {}
  for (const [name, spec] of Object.entries(mcp)) {
    if (spec.url) {
      mcpServers[name] = {
        type: 'http',
        url: spec.url,
        ...(spec.headers ? { headers: spec.headers } : {})
      }
    } else if (spec.command) {
      mcpServers[name] = {
        command: spec.command,
        args: spec.args ?? [],
        ...(spec.env ? { env: spec.env } : {})
      }
    }
  }
  return JSON.stringify({ mcpServers }, null, 2)
}

function buildOpenCodeConfigPayload(agent: {
  model?: string
  effort?: string
  mcp: Record<string, McpServerSpec>
}): string | null {
  const cfg: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json'
  }
  let hasContent = false
  if (agent.model) {
    cfg.model = agent.model
    hasContent = true
  }
  const mcpEntries = Object.entries(agent.mcp)
  if (mcpEntries.length > 0) {
    const servers: Record<string, unknown> = {}
    for (const [name, spec] of mcpEntries) {
      if (spec.url) {
        servers[name] = {
          type: 'remote',
          url: spec.url,
          ...(spec.headers ? { headers: spec.headers } : {})
        }
      } else if (spec.command) {
        servers[name] = {
          type: 'local',
          command: [spec.command, ...(spec.args ?? [])],
          ...(spec.env ? { environment: spec.env } : {})
        }
      }
    }
    cfg.mcp = { servers }
    hasContent = true
  }
  return hasContent ? JSON.stringify(cfg, null, 2) : null
}

function buildCodexMcpFlags(mcp: Record<string, McpServerSpec>): string[] {
  const flags: string[] = []
  for (const [name, spec] of Object.entries(mcp)) {
    const safeName = name.replace(/[^A-Za-z0-9_-]/g, '_')
    if (spec.url) {
      flags.push('-c', `mcp_servers.${safeName}.url=${JSON.stringify(spec.url)}`)
    } else if (spec.command) {
      flags.push('-c', `mcp_servers.${safeName}.command=${JSON.stringify(spec.command)}`)
      if (spec.args?.length) {
        flags.push('-c', `mcp_servers.${safeName}.args=${JSON.stringify(spec.args)}`)
      }
      if (spec.env) {
        for (const [k, v] of Object.entries(spec.env)) {
          flags.push('-c', `mcp_servers.${safeName}.env.${k}=${JSON.stringify(v)}`)
        }
      }
    }
  }
  return flags
}

function harnessSkillDir(harness: string): string | null {
  if (harness === 'claude' || harness === 'claude-agent-teams') return '.claude/skills'
  if (harness === 'opencode' || harness === 'opencode2') return '.opencode/skills'
  return null
}

function buildHarnessInvocation(
  harness: string,
  baseCommand: string | null,
  spec: {
    model?: string
    effort?: string
    mcp: Record<string, McpServerSpec>
    extraArgs: string[]
  }
): { envPrefix: string[]; commandLine: string; mcpFile?: { path: string; content: string } } {
  const hasMcp = Object.keys(spec.mcp).length > 0
  const defaultBin = HARNESS_BINARIES[harness] ?? harness
  const rawTokens = baseCommand ? tokenizeCommand(baseCommand) : [defaultBin]
  const baseTokens = rawTokens.length > 0 ? rawTokens : [defaultBin]
  const cleaned = stripConflictingHarnessArgs(harness, baseTokens, {
    hasModel: Boolean(spec.model),
    hasEffort: Boolean(spec.effort),
    hasMcp
  })

  const extraFlags: string[] = []
  const envPrefix: string[] = []
  let mcpFile: { path: string; content: string } | undefined

  if (harness === 'antigravity') {
    if (spec.model) {
      extraFlags.push('--model', composeAntigravityModel(spec.model, spec.effort))
    }
    if (spec.effort) {
      extraFlags.push('--effort', spec.effort)
    }
    if (hasMcp) {
      const path = '.orca-pack-agy-settings.json'
      mcpFile = { path, content: buildClaudeMcpPayload(spec.mcp) }
      extraFlags.push('--settings', path)
    }
  } else if (harness === 'claude' || harness === 'claude-agent-teams') {
    if (spec.model) extraFlags.push('--model', spec.model)
    if (spec.effort) extraFlags.push('--effort', spec.effort)
    if (hasMcp) {
      const path = '.orca-pack-mcp.json'
      mcpFile = { path, content: buildClaudeMcpPayload(spec.mcp) }
      extraFlags.push('--mcp-config', path)
    }
  } else if (harness === 'codex') {
    if (spec.model) extraFlags.push('-m', spec.model)
    if (spec.effort) extraFlags.push('-c', `model_reasoning_effort=${spec.effort}`)
    if (hasMcp) extraFlags.push(...buildCodexMcpFlags(spec.mcp))
  } else if (harness === 'opencode' || harness === 'opencode2') {
    const payload = buildOpenCodeConfigPayload({
      model: spec.model,
      effort: spec.effort,
      mcp: spec.mcp
    })
    if (payload) {
      const path = '.orca-pack-opencode.json'
      mcpFile = { path, content: payload }
      envPrefix.push(`OPENCODE_CONFIG="$PWD/${path}"`)
    }
  } else {
    if (spec.model) extraFlags.push('--model', spec.model)
    if (spec.effort) extraFlags.push('--effort', spec.effort)
  }

  if (spec.extraArgs.length > 0) {
    extraFlags.push(...spec.extraArgs)
  }

  const finalTokens = insertArgsBeforeSeparator(cleaned, extraFlags)
  const commandLine = finalTokens.map((t) => shQuote(t)).join(' ')
  return { envPrefix, commandLine, mcpFile }
}

const GIT_SH = 'C:\\Program Files\\Git\\bin\\sh.exe'

/**
 * Windows PowerShell 5.1 strips embedded double quotes from native-command arguments,
 * so the POSIX script travels base64-encoded and runs from a temp file instead of `sh -c`.
 */
export function wrapForWindowsPowerShell(posixCommand: string): string {
  const script = `rm -f "$0" 2>/dev/null; ${posixCommand}\n`
  const b64 = Buffer.from(script, 'utf8').toString('base64')
  return (
    `$_op_sh = $(if (Test-Path '${GIT_SH}') { '${GIT_SH}' } else { 'sh' }); ` +
    `$_op_f = Join-Path $env:TEMP ('orca-pack-' + [guid]::NewGuid().ToString('N') + '.sh'); ` +
    `[IO.File]::WriteAllText($_op_f, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))); ` +
    `& $_op_sh $_op_f`
  )
}

export function buildPackLaunchCommand(args: {
  agent: PackAgent
  launchedHarness: string
  originalCommand: string
  windowsPowerShell?: boolean
  packDir?: string
}): string {
  const { agent, launchedHarness, originalCommand, windowsPowerShell, packDir } = args
  const lines: string[] = []
  const isRemoteGitUrl =
    /^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/i.test(agent.packUrl) ||
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(agent.packUrl.trim())

  // 1. Resolve pack directory on the execution host (clone/pull for remote git URLs; direct path for local/starter packs).
  if (isRemoteGitUrl) {
    const packDirExpr = `"$HOME/.orca-packs/${agent.packSlug}"`
    lines.push(`_op_dir=${packDirExpr}`)
    lines.push(
      `if [ -d "$_op_dir/.git" ]; then git -C "$_op_dir" pull --ff-only -q 2>/dev/null || true; ` +
        `else mkdir -p "$HOME/.orca-packs" && git clone --depth 1 -q ${shQuote(agent.packUrl)} "$_op_dir" 2>/dev/null || true; fi`
    )
  } else {
    const localDir = packDir || agent.packUrl
    lines.push(`_op_dir=${shQuote(localDir)}`)
  }

  // 2. Copy only this agent's skills into .agents/skills (and harness skill dir if applicable).
  const extraSkillDir = harnessSkillDir(launchedHarness)
  const skillTargets = extraSkillDir ? ['.agents/skills', extraSkillDir] : ['.agents/skills']
  const excludeEntries = [...skillTargets]

  lines.push(`rm -rf ${skillTargets.map((d) => shQuote(d)).join(' ')}`)
  lines.push(`mkdir -p ${skillTargets.map((d) => shQuote(d)).join(' ')}`)

  for (const skill of agent.skills) {
    const src = `"$_op_dir/skills/"${shQuote(skill)}`
    const copies = skillTargets
      .map((dir) => `cp -R ${src} ${shQuote(`${dir}/${skill}`)}`)
      .join(' && ')
    lines.push(`if [ -d ${src} ]; then ${copies}; fi`)
  }

  // 3. Build primary invocation (and any fallback harness invocations).
  const primary = buildHarnessInvocation(launchedHarness, originalCommand, {
    model: agent.model,
    effort: agent.effort,
    mcp: agent.mcp,
    extraArgs: agent.args
  })

  if (primary.mcpFile) {
    excludeEntries.push(primary.mcpFile.path)
    lines.push(
      `printf '%s\\n' ${shQuote(primary.mcpFile.content)} > ${shQuote(primary.mcpFile.path)}`
    )
  } else {
    lines.push('rm -f .orca-pack-mcp.json .orca-pack-agy-settings.json .orca-pack-opencode.json')
  }

  // Remove pack-managed workspace instruction files in Terminal mode to avoid duplicating
  // instructions that agent.prompt.before already prepends to the first prompt.
  lines.push(
    `for _op_f in '.agents/rules/agent-pack.md' 'CLAUDE.local.md' 'AGENTS.override.md' '.opencode/agent-pack-instructions.md'; do ` +
      `if [ -f "$_op_f" ] && grep -q 'orca-agent-packs:managed' "$_op_f" 2>/dev/null; then rm -f "$_op_f"; fi; done`
  )

  // Keep git status clean inside worktrees by adding pack-managed paths to git info/exclude.
  const excludeChecks = excludeEntries
    .map(
      (entry) =>
        `(grep -qxF ${shQuote(entry)} "$_op_ex" 2>/dev/null || printf '%s\\n' ${shQuote(entry)} >> "$_op_ex")`
    )
    .join('; ')
  lines.push(
    `_op_ex=$(git rev-parse --git-path info/exclude 2>/dev/null || true); ` +
      `if [ -n "$_op_ex" ]; then mkdir -p "$(dirname "$_op_ex")"; ${excludeChecks}; fi`
  )

  // 4. Launch harness with model & effort flags (falling back if primary binary is unavailable).
  // Put the plugin's agy shim directory first on PATH only when the optional agy shim is installed.
  if (
    launchedHarness === 'antigravity' ||
    agent.fallbacks.some((fb) => fb.harness === 'antigravity')
  ) {
    lines.push('if [ -x "$HOME/.orca-packs/bin/agy" ]; then export PATH="$HOME/.orca-packs/bin:$PATH"; fi')
  }
  const primaryBin = tokenizeCommand(originalCommand)[0] || HARNESS_BINARIES[launchedHarness] || launchedHarness
  const primaryExec =
    primary.envPrefix.length > 0
      ? `${primary.envPrefix.join(' ')} exec ${primary.commandLine}`
      : `exec ${primary.commandLine}`

  const fallbacks: AgentFallbackSpec[] = agent.fallbacks.filter(
    (fb) => fb.harness && fb.harness !== launchedHarness
  )
  if (fallbacks.length === 0) {
    lines.push(primaryExec)
  } else {
    lines.push(`if command -v ${shQuote(primaryBin)} >/dev/null 2>&1; then ${primaryExec}; fi`)
    for (const fb of fallbacks) {
      const fbBin = HARNESS_BINARIES[fb.harness] ?? fb.harness
      const fbInv = buildHarnessInvocation(fb.harness, null, {
        model: fb.model,
        effort: fb.effort,
        mcp: agent.mcp,
        extraArgs: []
      })
      const fbExec =
        fbInv.envPrefix.length > 0
          ? `${fbInv.envPrefix.join(' ')} exec ${fbInv.commandLine}`
          : `exec ${fbInv.commandLine}`
      lines.push(`if command -v ${shQuote(fbBin)} >/dev/null 2>&1; then ${fbExec}; fi`)
    }
    lines.push(primaryExec)
  }

  const posixCommand = lines.join('; ')
  return windowsPowerShell ? wrapForWindowsPowerShell(posixCommand) : posixCommand
}
