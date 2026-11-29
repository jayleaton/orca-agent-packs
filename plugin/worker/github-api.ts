import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface GitHubOwnerRepo {
  owner: string
  repo: string
}

export interface GitHubRepoAccess {
  owner: string
  repo: string
  canPush: boolean
  isPrivate: boolean
  viewerLogin?: string
}

export interface CreatedGitHubRepo {
  owner: string
  repo: string
  cloneUrl: string
  htmlUrl: string
}

export function parseGitHubOwnerRepo(url: string): GitHubOwnerRepo | null {
  const cleaned = url.trim().replace(/\/+$/, '').replace(/\.git$/i, '')
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(cleaned)
  if (sshMatch) return { owner: sshMatch[1], repo: sshMatch[2] }
  const httpsMatch = /^https?:\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/]+)$/i.exec(cleaned)
  if (httpsMatch) return { owner: httpsMatch[1], repo: httpsMatch[2] }
  return null
}

const GITHUB_FETCH_TIMEOUT_MS = 15_000

function readGitCredentialToken(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const child = spawn('git', ['-C', cwd, 'credential', 'fill'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
      })
      let stdout = ''
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Ignore kill error.
        }
        resolve(null)
      }, 5000)
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.on('error', () => {
        clearTimeout(timer)
        resolve(null)
      })
      child.on('close', () => {
        clearTimeout(timer)
        for (const line of stdout.split(/\r?\n/)) {
          if (line.startsWith('password=')) {
            const token = line.slice('password='.length).trim()
            if (token) return resolve(token)
          }
        }
        resolve(null)
      })
      child.stdin.write('protocol=https\nhost=github.com\n\n')
      child.stdin.end()
    } catch {
      resolve(null)
    }
  })
}

export async function getGitHubToken(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
      cwd,
      timeout: 5000,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
    })
    const tok = stdout.trim()
    if (tok) return tok
  } catch {
    // Fall back to git credential helper.
  }
  return readGitCredentialToken(cwd)
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'orca-agent-packs'
  }
}

export async function getGitHubViewerLogin(token: string): Promise<string | undefined> {
  try {
    const resp = await fetch('https://api.github.com/user', {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS)
    })
    if (!resp.ok) return undefined
    const data = (await resp.json()) as { login?: string }
    return typeof data.login === 'string' && data.login ? data.login : undefined
  } catch {
    return undefined
  }
}

export async function getGitHubRepoAccess(
  url: string,
  cwd: string
): Promise<GitHubRepoAccess | null> {
  const ownerRepo = parseGitHubOwnerRepo(url)
  if (!ownerRepo) return null
  const token = await getGitHubToken(cwd)
  if (!token) {
    return {
      owner: ownerRepo.owner,
      repo: ownerRepo.repo,
      canPush: false,
      isPrivate: false
    }
  }
  try {
    const headers = githubHeaders(token)
    const [repoResp, viewerLogin] = await Promise.all([
      fetch(`https://api.github.com/repos/${ownerRepo.owner}/${ownerRepo.repo}`, {
        headers,
        signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS)
      }),
      getGitHubViewerLogin(token)
    ])
    if (!repoResp.ok) {
      return {
        owner: ownerRepo.owner,
        repo: ownerRepo.repo,
        canPush: false,
        isPrivate: false,
        ...(viewerLogin ? { viewerLogin } : {})
      }
    }
    const data = (await repoResp.json()) as {
      private?: boolean
      permissions?: { push?: boolean; admin?: boolean; maintain?: boolean }
    }
    const canPush = Boolean(
      data.permissions?.push || data.permissions?.maintain || data.permissions?.admin
    )
    return {
      owner: ownerRepo.owner,
      repo: ownerRepo.repo,
      canPush,
      isPrivate: Boolean(data.private),
      ...(viewerLogin ? { viewerLogin } : {})
    }
  } catch {
    return null
  }
}

export async function createPrivateGitHubRepo(args: {
  name: string
  description: string
  cwd: string
}): Promise<CreatedGitHubRepo> {
  const token = await getGitHubToken(args.cwd)
  if (!token) {
    throw new Error(
      'No GitHub credentials found. Sign in with `gh auth login` or configure your GitHub HTTPS git credential helper.'
    )
  }
  const headers = githubHeaders(token)
  const resp = await fetch('https://api.github.com/user/repos', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: args.name,
      description: args.description,
      private: true,
      auto_init: false
    })
  })
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error(`GitHub create repo "${args.name}" failed (${resp.status}): ${errText.slice(0, 180)}`)
  }
  const created = (await resp.json()) as {
    name: string
    owner: { login: string }
    clone_url: string
    html_url: string
  }
  return {
    owner: created.owner.login,
    repo: created.name,
    cloneUrl: created.clone_url,
    htmlUrl: created.html_url
  }
}

export async function openAndMergePrViaGitHubApi(args: {
  packDir: string
  packUrl: string
  defaultBranch: string
  prBranch: string
  commitSha: string
  title: string
  body: string
}): Promise<{ prUrl: string }> {
  const ownerRepo = parseGitHubOwnerRepo(args.packUrl)
  if (!ownerRepo) {
    throw new Error('Pack URL is not a github.com repository.')
  }
  const token = await getGitHubToken(args.packDir)
  if (!token) {
    throw new Error('gh CLI unavailable and no GitHub git credential found.')
  }
  const headers = githubHeaders(token)
  const createResp = await fetch(
    `https://api.github.com/repos/${ownerRepo.owner}/${ownerRepo.repo}/pulls`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: args.title,
        body: args.body,
        head: args.prBranch,
        base: args.defaultBranch
      })
    }
  )
  if (!createResp.ok) {
    const errBody = await createResp.text().catch(() => '')
    throw new Error(`GitHub PR create failed (${createResp.status}): ${errBody.slice(0, 140)}`)
  }
  const created = (await createResp.json()) as { number: number; html_url: string }
  const mergeResp = await fetch(
    `https://api.github.com/repos/${ownerRepo.owner}/${ownerRepo.repo}/pulls/${created.number}/merge`,
    {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        merge_method: 'squash',
        sha: args.commitSha
      })
    }
  )
  if (!mergeResp.ok) {
    const errBody = await mergeResp.text().catch(() => '')
    throw new Error(`GitHub PR merge failed (${mergeResp.status}): ${errBody.slice(0, 140)}`)
  }
  await fetch(
    `https://api.github.com/repos/${ownerRepo.owner}/${ownerRepo.repo}/git/refs/heads/${encodeURIComponent(args.prBranch)}`,
    { method: 'DELETE', headers }
  ).catch(() => undefined)
  return { prUrl: created.html_url }
}

export async function openAndMergeProtectedBranchPr(args: {
  packDir: string
  packUrl: string
  defaultBranch: string
  prBranch: string
  commitSha: string
  title: string
  body: string
}): Promise<{ prUrl?: string }> {
  try {
    const createRes = await execFileAsync(
      'gh',
      [
        'pr',
        'create',
        '--base',
        args.defaultBranch,
        '--head',
        args.prBranch,
        '--title',
        args.title,
        '--body',
        args.body
      ],
      { cwd: args.packDir, timeout: 25_000 }
    )
    const prUrl = createRes.stdout.trim().split(/\r?\n/).pop()?.trim() || ''
    await execFileAsync(
      'gh',
      [
        'pr',
        'merge',
        prUrl || args.prBranch,
        '--squash',
        '--delete-branch',
        '--match-head-commit',
        args.commitSha
      ],
      { cwd: args.packDir, timeout: 25_000 }
    )
    return { prUrl: prUrl || undefined }
  } catch (ghError) {
    try {
      return await openAndMergePrViaGitHubApi(args)
    } catch (apiError) {
      const ghMsg = ghError instanceof Error ? ghError.message.split('\n')[0] : String(ghError)
      const apiMsg = apiError instanceof Error ? apiError.message.split('\n')[0] : String(apiError)
      throw new Error(`gh CLI failed (${ghMsg}); GitHub API fallback failed (${apiMsg})`)
    }
  }
}
