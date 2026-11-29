import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const POSIX_MARKER_START = '# >>> orca-agent-packs agy shim >>>'
const POSIX_MARKER_END = '# <<< orca-agent-packs agy shim <<<'
const PS_MARKER_START = '# >>> orca-agent-packs agy shim >>>'
const PS_MARKER_END = '# <<< orca-agent-packs agy shim <<<'

export function agyShimDir(home = homedir()): string {
  return join(home, '.orca-packs', 'bin')
}

export function buildPosixAgyShimScript(): string {
  return [
    '#!/usr/bin/env sh',
    '# Managed by orca-agent-packs: route agy through Agent Storage CLI-Proxy when present,',
    '# falling back to the stock Antigravity CLI without touching ~/.local/bin/agy.',
    'SHIM_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)',
    'for _candidate in \\',
    '  "$HOME/Library/Application Support/agent-storage/bin/agy" \\',
    '  "$HOME/.local/share/agent-storage/bin/agy" \\',
    '  "${LOCALAPPDATA:+$LOCALAPPDATA/agent-storage/bin/agy.exe}" \\',
    '  "$HOME/.local/bin/agy" \\',
    '  "${LOCALAPPDATA:+$LOCALAPPDATA/agy/bin/agy.exe}"; do',
    '  if [ -n "$_candidate" ] && [ -x "$_candidate" ]; then',
    '    exec "$_candidate" "$@"',
    '  fi',
    'done',
    'OLD_IFS=$IFS',
    'IFS=:',
    'for _dir in $PATH; do',
    '  [ -z "$_dir" ] && continue',
    '  [ "$_dir" = "$SHIM_DIR" ] && continue',
    '  if [ -x "$_dir/agy" ]; then',
    '    IFS=$OLD_IFS',
    '    exec "$_dir/agy" "$@"',
    '  fi',
    'done',
    'IFS=$OLD_IFS',
    'echo "agy: Antigravity CLI not found" >&2',
    'exit 127',
    ''
  ].join('\n')
}

export function buildWindowsAgyCmdShim(): string {
  return [
    '@echo off',
    'setlocal',
    'if exist "%LOCALAPPDATA%\\agent-storage\\bin\\agy.exe" (',
    '  "%LOCALAPPDATA%\\agent-storage\\bin\\agy.exe" %*',
    '  exit /b %ERRORLEVEL%',
    ')',
    'if exist "%LOCALAPPDATA%\\agy\\bin\\agy.exe" (',
    '  "%LOCALAPPDATA%\\agy\\bin\\agy.exe" %*',
    '  exit /b %ERRORLEVEL%',
    ')',
    'for /f "delims=" %%I in (\'where agy.exe 2^>nul\') do (',
    '  if /i not "%%~dpI"=="%~dp0" (',
    '    "%%~fI" %*',
    '    exit /b %ERRORLEVEL%',
    '  )',
    ')',
    'echo agy: Antigravity CLI not found 1>&2',
    'exit /b 127',
    ''
  ].join('\r\n')
}

export function upsertMarkedBlockAtEnd(
  content: string,
  startMarker: string,
  endMarker: string,
  blockLines: readonly string[],
  eol: '\n' | '\r\n' = '\n'
): string {
  const escapedStart = startMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedEnd = endMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const stripped = content
    .replace(new RegExp(`(?:\\r?\\n)*${escapedStart}[\\s\\S]*?${escapedEnd}\\r?\\n?`, 'g'), '\n')
    .replace(/\s+$/, '')
  const block = [startMarker, ...blockLines, endMarker].join(eol)
  if (!stripped) return `${block}${eol}`
  return `${stripped}${eol}${eol}${block}${eol}`
}

function updatePosixShellProfiles(home: string): string[] {
  const updated: string[] = []
  const candidates = [join(home, '.zshrc'), join(home, '.bashrc')]
  const shellEnv = process.env.SHELL ?? ''
  const defaultRc = shellEnv.endsWith('bash') ? join(home, '.bashrc') : join(home, '.zshrc')
  const targets = candidates.filter((p) => existsSync(p))
  if (targets.length === 0) {
    targets.push(defaultRc)
  }

  const blockLines = ['export PATH="$HOME/.orca-packs/bin:$PATH"']
  for (const rcPath of targets) {
    const prev = existsSync(rcPath) ? readFileSync(rcPath, 'utf8') : ''
    const next = upsertMarkedBlockAtEnd(prev, POSIX_MARKER_START, POSIX_MARKER_END, blockLines, '\n')
    if (next !== prev) {
      writeFileSync(rcPath, next, 'utf8')
      updated.push(rcPath)
    }
  }
  return updated
}

function updateWindowsPowerShellProfiles(home: string, binDir: string): string[] {
  const updated: string[] = []
  const profilePaths = [
    join(home, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
  ]
  const blockLines = [
    `$__orcaPacksBin = ${JSON.stringify(binDir)}`,
    'if (-not ($env:Path -split ";" | Select-Object -First 1 | Where-Object { $_ -ieq $__orcaPacksBin })) {',
    '  $env:Path = "$__orcaPacksBin;$env:Path"',
    '}'
  ]
  for (const profilePath of profilePaths) {
    const parent = join(profilePath, '..')
    if (!existsSync(parent) && profilePath.includes('WindowsPowerShell')) {
      mkdirSync(parent, { recursive: true })
    }
    if (!existsSync(parent)) continue
    const prev = existsSync(profilePath) ? readFileSync(profilePath, 'utf8') : ''
    const next = upsertMarkedBlockAtEnd(prev, PS_MARKER_START, PS_MARKER_END, blockLines, '\r\n')
    if (next !== prev) {
      writeFileSync(profilePath, next, 'utf8')
      updated.push(profilePath)
    }
  }
  return updated
}

function prependWindowsUserPath(binDir: string): boolean {
  const psScript = [
    `$bin = ${JSON.stringify(binDir)}`,
    '$cur = [Environment]::GetEnvironmentVariable("Path", "User")',
    '$parts = @()',
    'if ($cur) { $parts = $cur -split ";" | Where-Object { $_ -and $_.Trim() -ne "" } }',
    'if ($parts.Count -gt 0 -and $parts[0].TrimEnd("\\") -ieq $bin.TrimEnd("\\")) { exit 0 }',
    '$filtered = @($bin) + ($parts | Where-Object { $_.TrimEnd("\\") -ine $bin.TrimEnd("\\") })',
    '[Environment]::SetEnvironmentVariable("Path", ($filtered -join ";"), "User")'
  ].join('; ')
  try {
    execFileSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 8000, stdio: 'ignore' }
    )
    return true
  } catch {
    return false
  }
}

export interface EnsureAgyShimResult {
  binDir: string
  writtenFiles: string[]
  updatedProfiles: string[]
  updatedWindowsUserPath: boolean
}

export function ensureAgyShim(opts?: {
  home?: string
  platform?: NodeJS.Platform
  updateUserPath?: boolean
}): EnsureAgyShimResult {
  const home = opts?.home ?? homedir()
  const platform = opts?.platform ?? process.platform
  const updateUserPath = opts?.updateUserPath ?? true
  const binDir = agyShimDir(home)
  mkdirSync(binDir, { recursive: true })

  const writtenFiles: string[] = []
  const posixPath = join(binDir, 'agy')
  const posixScript = buildPosixAgyShimScript()
  if (!existsSync(posixPath) || readFileSync(posixPath, 'utf8') !== posixScript) {
    writeFileSync(posixPath, posixScript, { encoding: 'utf8', mode: 0o755 })
    writtenFiles.push(posixPath)
  }
  if (platform !== 'win32') {
    try {
      chmodSync(posixPath, 0o755)
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes.
    }
  }

  if (platform === 'win32') {
    const cmdPath = join(binDir, 'agy.cmd')
    const cmdScript = buildWindowsAgyCmdShim()
    if (!existsSync(cmdPath) || readFileSync(cmdPath, 'utf8') !== cmdScript) {
      writeFileSync(cmdPath, cmdScript, 'utf8')
      writtenFiles.push(cmdPath)
    }
  }

  let updatedProfiles: string[] = []
  let updatedWindowsUserPath = false
  if (updateUserPath) {
    if (platform === 'win32') {
      updatedProfiles = updateWindowsPowerShellProfiles(home, binDir)
      if (!opts?.home && process.env.ORCA_PACKS_SKIP_REGISTRY_PATH !== '1') {
        updatedWindowsUserPath = prependWindowsUserPath(binDir)
      }
    } else {
      updatedProfiles = updatePosixShellProfiles(home)
    }
  }

  return { binDir, writtenFiles, updatedProfiles, updatedWindowsUserPath }
}
