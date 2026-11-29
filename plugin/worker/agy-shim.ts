import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const POSIX_MARKER_START = '# >>> orca-agent-packs agy shim >>>'
const POSIX_MARKER_END = '# <<< orca-agent-packs agy shim <<<'
const PS_MARKER_START = '# >>> orca-agent-packs agy shim >>>'
const PS_MARKER_END = '# <<< orca-agent-packs agy shim <<<'

export function agyShimDir(home = homedir()): string {
  return join(home, '.orca-packs', 'bin')
}

export function findAgentStorageLauncher(opts?: {
  home?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): string | null {
  const home = opts?.home ?? homedir()
  const platform = opts?.platform ?? process.platform
  const env = opts?.env ?? process.env
  const candidates: string[] = []
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) {
      candidates.push(join(env.LOCALAPPDATA, 'agent-storage', 'bin', 'agy.exe'))
    }
    candidates.push(join(home, 'AppData', 'Local', 'agent-storage', 'bin', 'agy.exe'))
  } else {
    candidates.push(
      join(home, 'Library', 'Application Support', 'agent-storage', 'bin', 'agy'),
      join(home, '.local', 'share', 'agent-storage', 'bin', 'agy')
    )
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

export function hasAgyShimInstalled(opts?: {
  home?: string
  platform?: NodeJS.Platform
}): boolean {
  const home = opts?.home ?? homedir()
  const platform = opts?.platform ?? process.platform
  const binDir = agyShimDir(home)
  return existsSync(join(binDir, platform === 'win32' ? 'agy.cmd' : 'agy'))
}

export function buildPosixAgyShimScript(): string {
  return [
    '#!/usr/bin/env sh',
    '# Managed by orca-agent-packs: route agy through Agent Storage CLI-Proxy when present,',
    '# falling back to the stock Antigravity CLI without touching ~/.local/bin/agy.',
    'SHIM_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)',
    'NEW_PATH=""',
    'OLD_IFS=$IFS',
    'IFS=:',
    'for _dir in $PATH; do',
    '  [ -z "$_dir" ] && continue',
    '  [ "$_dir" = "$SHIM_DIR" ] && continue',
    '  NEW_PATH="${NEW_PATH:+$NEW_PATH:}$_dir"',
    'done',
    'IFS=$OLD_IFS',
    'if [ "${ORCA_PACKS_AGY_SHIM:-}" != "1" ]; then',
    '  for _launcher in \\',
    '    "$HOME/Library/Application Support/agent-storage/bin/agy" \\',
    '    "$HOME/.local/share/agent-storage/bin/agy" \\',
    '    "${LOCALAPPDATA:+$LOCALAPPDATA/agent-storage/bin/agy.exe}"; do',
    '    if [ -n "$_launcher" ] && [ -x "$_launcher" ]; then',
    '      export PATH="$NEW_PATH"',
    '      export ORCA_PACKS_AGY_SHIM=1',
    '      exec "$_launcher" "$@"',
    '    fi',
    '  done',
    'fi',
    'export PATH="$NEW_PATH"',
    'for _stock in \\',
    '  "$HOME/.local/bin/agy" \\',
    '  "${LOCALAPPDATA:+$LOCALAPPDATA/agy/bin/agy.exe}"; do',
    '  if [ -n "$_stock" ] && [ -x "$_stock" ]; then',
    '    exec "$_stock" "$@"',
    '  fi',
    'done',
    'IFS=:',
    'for _dir in $NEW_PATH; do',
    '  [ -z "$_dir" ] && continue',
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
    'setlocal EnableDelayedExpansion',
    'set "_SHIM=%~dp0"',
    'set "_SHIM_NO_SLASH=%_SHIM:~0,-1%"',
    'set "PATH=!PATH:%_SHIM%;=!"',
    'set "PATH=!PATH:%_SHIM_NO_SLASH%;=!"',
    'if not "%ORCA_PACKS_AGY_SHIM%"=="1" (',
    '  if exist "%LOCALAPPDATA%\\agent-storage\\bin\\agy.exe" (',
    '    set "ORCA_PACKS_AGY_SHIM=1"',
    '    "%LOCALAPPDATA%\\agent-storage\\bin\\agy.exe" %*',
    '    exit /b !ERRORLEVEL!',
    '  )',
    ')',
    'if exist "%LOCALAPPDATA%\\agy\\bin\\agy.exe" (',
    '  "%LOCALAPPDATA%\\agy\\bin\\agy.exe" %*',
    '  exit /b !ERRORLEVEL!',
    ')',
    'for /f "delims=" %%I in (\'where agy.exe 2^>nul\') do (',
    '  if /i not "%%~dpI"=="%~dp0" (',
    '    "%%~fI" %*',
    '    exit /b !ERRORLEVEL!',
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

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function resolveWindowsDocumentsDirs(home: string): string[] {
  const dirs = new Set<string>([join(home, 'Documents'), join(home, 'OneDrive', 'Documents')])
  if (process.env.OneDrive) {
    dirs.add(join(process.env.OneDrive, 'Documents'))
  }
  return [...dirs]
}

function updateWindowsPowerShellProfiles(home: string, binDir: string): string[] {
  const updated: string[] = []
  const docsDirs = resolveWindowsDocumentsDirs(home)
  const profilePaths: string[] = []
  for (const docsDir of docsDirs) {
    if (!existsSync(docsDir) && docsDir !== join(home, 'Documents')) continue
    profilePaths.push(
      join(docsDir, 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
      join(docsDir, 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
    )
  }
  const blockLines = [
    `$__orcaPacksBin = ${psSingleQuote(binDir)}`,
    'if (-not ($env:Path -split ";" | Select-Object -First 1 | Where-Object { $_ -ieq $__orcaPacksBin })) {',
    '  $env:Path = "$__orcaPacksBin;$env:Path"',
    '}'
  ]
  for (const profilePath of profilePaths) {
    const parent = join(profilePath, '..')
    const isWinPs = profilePath.includes('WindowsPowerShell')
    if (!existsSync(parent) && isWinPs) {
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

export async function prependWindowsUserPathAsync(binDir: string): Promise<boolean> {
  const psScript = [
    `$bin = ${psSingleQuote(binDir)}`,
    '$normBin = $bin.TrimEnd("\\").ToLowerInvariant()',
    '$cur = [Environment]::GetEnvironmentVariable("Path", "User")',
    '$parts = @()',
    'if ($cur) { $parts = $cur -split ";" | Where-Object { $_ -and $_.Trim() -ne "" } }',
    '$norm = { param($p) ($p -replace "\\\\+", "\\").TrimEnd("\\").ToLowerInvariant() }',
    'if ($parts.Count -gt 0 -and $parts[0] -eq $bin) { exit 0 }',
    '$filtered = @($bin) + ($parts | Where-Object { (& $norm $_) -ne $normBin })',
    '[Environment]::SetEnvironmentVariable("Path", ($filtered -join ";"), "User")'
  ].join('; ')
  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 15_000 }
    )
    return true
  } catch {
    return false
  }
}

export interface EnsureAgyShimResult {
  binDir: string
  installed: boolean
  launcherPath?: string
  writtenFiles: string[]
  updatedProfiles: string[]
  updatedWindowsUserPath: boolean
}

export function ensureAgyShim(opts?: {
  home?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  updateUserPath?: boolean
}): EnsureAgyShimResult {
  const home = opts?.home ?? homedir()
  const platform = opts?.platform ?? process.platform
  const updateUserPath = opts?.updateUserPath ?? true
  const binDir = agyShimDir(home)

  const launcherPath = findAgentStorageLauncher({ home, platform, env: opts?.env })
  if (!launcherPath) {
    return {
      binDir,
      installed: false,
      writtenFiles: [],
      updatedProfiles: [],
      updatedWindowsUserPath: false
    }
  }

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
      const querySystem = !opts?.home && process.env.ORCA_PACKS_SKIP_REGISTRY_PATH !== '1'
      updatedProfiles = updateWindowsPowerShellProfiles(home, binDir)
      if (querySystem) {
        // Update HKCU User Path asynchronously so plugin activate() stays well under Orca's timeout.
        void prependWindowsUserPathAsync(binDir)
        updatedWindowsUserPath = true
      }
    } else {
      updatedProfiles = updatePosixShellProfiles(home)
    }
  }

  return {
    binDir,
    installed: true,
    launcherPath,
    writtenFiles,
    updatedProfiles,
    updatedWindowsUserPath
  }
}
