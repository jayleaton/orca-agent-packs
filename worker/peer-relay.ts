import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BotBackupPeerStatus } from '../src/protocol'
import {
  acceptIncomingSnapshot,
  applyOwnershipClaim,
  chunkSnapshot,
  decodeRelayReply,
  encodeRelayEnvelope,
  listStoredSnapshots,
  newTransferId,
  parseExportedSnapshotFromLogs,
  readOwnership,
  readStoredSnapshot,
  shortBotKey,
  type HostIdentity,
  type RelayClaimEntry,
  type RelayMessage,
  type RelayReply
} from './bot-backup'

const execFileAsync = promisify(execFile)

export interface OrcaJsonResult {
  ok: boolean
  json: Record<string, unknown> | null
  raw: string
}

export type OrcaJsonRunner = (args: string[], timeoutMs?: number) => Promise<OrcaJsonResult>

/** Runs the Orca CLI and parses its JSON output even when the command exits non-zero. */
export async function runOrcaJsonCli(args: string[], timeoutMs = 15_000): Promise<OrcaJsonResult> {
  const candidates =
    process.platform === 'win32'
      ? ['orca', 'orca.cmd', 'orca.exe']
      : ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca', join(homedir(), '.local', 'bin', 'orca')]
  let lastError: unknown = null
  for (const bin of candidates) {
    let raw = ''
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true
      })
      raw = stdout
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stdout?: string }
      if (err?.code === 'ENOENT') {
        lastError = error
        continue
      }
      raw = typeof err?.stdout === 'string' ? err.stdout : ''
      if (!raw.trim()) throw error
    }
    try {
      const json = JSON.parse(raw) as Record<string, unknown>
      return { ok: json.ok === true, json, raw }
    } catch {
      return { ok: false, json: null, raw }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Orca CLI not found.')
}

export interface PairedEnvironment {
  id: string
  name: string
  runtimeId?: string
}

export function parseEnvironmentList(raw: OrcaJsonResult): PairedEnvironment[] {
  const envs = (raw.json?.result as { environments?: PairedEnvironment[] } | undefined)?.environments ?? []
  return envs.filter((e) => e && typeof e.name === 'string' && e.name.trim())
}

export class RelayNotInterceptedError extends Error {}

/** Peers whose Agent Packs build could not take relay messages, keyed by that build, so later cycles skip them. */
const outdatedPeerBuilds = new Map<string, string>()

const OUTDATED_DETAIL = 'Update Agent Packs on this machine to enable bot backups.'

export class PeerRelaySession {
  handle: string | null = null
  pluginKey = 'local.agent-packs'
  build = ''

  constructor(
    private readonly run: OrcaJsonRunner,
    readonly env: PairedEnvironment
  ) {}

  async open(): Promise<{ ok: true } | { ok: false; status: BotBackupPeerStatus['status']; detail: string }> {
    const plugins = await this.run(['plugin', 'list', '--environment', this.env.name, '--json'], 8000).catch(() => null)
    if (!plugins?.ok) return { ok: false, status: 'offline', detail: 'Orca on this machine is not reachable.' }
    const list =
      (
        plugins.json?.result as
          | {
              plugins?: {
                pluginKey: string
                version?: string
                isDev?: boolean
                devChangeCount?: number
                source?: { contentHash?: string } | null
              }[]
            }
          | undefined
      )?.plugins ?? []
    const packs = list.find((p) => /(^|\.)agent-packs$/.test(p.pluginKey))
    if (!packs) return { ok: false, status: 'no-plugin', detail: 'Agent Packs is not installed on this machine.' }
    this.pluginKey = packs.pluginKey
    this.build = [packs.version ?? '', packs.source?.contentHash ?? '', packs.isDev ? `dev${packs.devChangeCount ?? ''}` : ''].join(':')
    if (outdatedPeerBuilds.get(this.env.name) === this.build) {
      return { ok: false, status: 'needs-update', detail: OUTDATED_DETAIL }
    }
    const worktrees = await this.run(['worktree', 'list', '--environment', this.env.name, '--json'], 8000).catch(() => null)
    const rows =
      ((worktrees?.json?.result as { worktrees?: { id: string; displayName?: string }[] } | undefined)?.worktrees ??
        []) as { id: string; displayName?: string }[]
    const target = rows.find((w) => w.displayName === '~') ?? rows[0]
    if (!target) {
      return { ok: false, status: 'no-workspace', detail: 'Add any project or folder in Orca on this machine to relay backups.' }
    }
    const created = await this.run(
      [
        'terminal',
        'create',
        '--environment',
        this.env.name,
        '--worktree',
        `id:${target.id}`,
        '--title',
        'Agent Packs backup relay',
        '--json'
      ],
      10_000
    ).catch(() => null)
    const handle = (created?.json?.result as { terminal?: { handle?: string } } | undefined)?.terminal?.handle
    if (!handle) return { ok: false, status: 'error', detail: 'Could not open a relay terminal.' }
    this.handle = handle
    return { ok: true }
  }

  async send(msg: RelayMessage): Promise<RelayReply> {
    if (!this.handle) throw new Error('Relay is not open.')
    const res = await this.run(
      [
        'terminal',
        'send',
        '--environment',
        this.env.name,
        '--terminal',
        this.handle,
        '--text',
        encodeRelayEnvelope(msg),
        '--json'
      ],
      20_000
    )
    if (res.ok) {
      outdatedPeerBuilds.set(this.env.name, this.build)
      throw new RelayNotInterceptedError(OUTDATED_DETAIL)
    }
    const error = res.json?.error as { code?: string; data?: { reason?: string } } | undefined
    const reply = decodeRelayReply(error?.data?.reason)
    if (!reply) throw new Error(`Relay failed: ${error?.code ?? 'unknown error'}`)
    return reply
  }

  async readLogs(): Promise<string> {
    const res = await this.run(['plugin', 'logs', this.pluginKey, '--environment', this.env.name, '--json'], 8000)
    return res.raw
  }

  async close(): Promise<void> {
    if (!this.handle) return
    const handle = this.handle
    this.handle = null
    await this.run(['terminal', 'close', '--environment', this.env.name, '--terminal', handle, '--json'], 8000).catch(
      () => undefined
    )
  }
}

export interface ReplicationResult {
  peers: BotBackupPeerStatus[]
  learnedBotKeys: string[]
  pulledBotKeys: string[]
}

interface OpenPeer {
  session: PeerRelaySession
  status: BotBackupPeerStatus
  peerRuntimeId: string
  claims: RelayClaimEntry[]
}

function localKeyIndex(home: string): Map<string, string> {
  const index = new Map<string, string>()
  for (const key of Object.keys(readOwnership(home))) index.set(shortBotKey(key), key)
  for (const snap of listStoredSnapshots(home)) index.set(shortBotKey(snap.botKey), snap.botKey)
  return index
}

async function pullSnapshot(peer: OpenPeer, botKey: string, me: HostIdentity, home: string): Promise<boolean> {
  const nonce = newTransferId()
  const reply = await peer.session.send({ op: 'export', from: me, botKey, nonce })
  if (!reply.ok || !reply.chunks) return false
  for (let attempt = 0; attempt < 4; attempt++) {
    const snap = parseExportedSnapshotFromLogs(await peer.session.readLogs(), nonce)
    if (snap) return acceptIncomingSnapshot(snap, home).stored
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

/**
 * One replication cycle across paired Orca machines: learn every peer's ownership claims, pull
 * newer backups from bots a peer runs, then push this machine's backups and newer claims to peers.
 */
export async function replicateWithPeers(args: {
  run: OrcaJsonRunner
  me: HostIdentity
  peers: PairedEnvironment[]
  log: (line: string) => void
  home?: string
}): Promise<ReplicationResult> {
  const home = args.home ?? homedir()
  const learned = new Set<string>()
  const pulled = new Set<string>()
  const open: OpenPeer[] = []
  const statuses: BotBackupPeerStatus[] = []

  await Promise.all(
    args.peers.map(async (env) => {
      const session = new PeerRelaySession(args.run, env)
      const status: BotBackupPeerStatus = {
        name: env.name,
        status: 'ok',
        ...(env.runtimeId ? { runtimeId: env.runtimeId } : {}),
        backups: 0,
        checkedAt: Date.now()
      }
      statuses.push(status)
      try {
        const opened = await session.open()
        if (!opened.ok) {
          status.status = opened.status
          status.detail = opened.detail
          return
        }
        const claims: RelayClaimEntry[] = []
        let peerRuntimeId = env.runtimeId ?? ''
        let offset: number | undefined = 0
        while (offset !== undefined) {
          const reply: RelayReply = await session.send({ op: 'hello', from: args.me, offset })
          if (!reply.ok) throw new Error(reply.error ?? 'hello failed')
          peerRuntimeId = reply.rt ?? peerRuntimeId
          claims.push(...(reply.claims ?? []))
          offset = reply.next !== undefined && reply.next > offset ? reply.next : undefined
        }
        status.backups = claims.length
        if (peerRuntimeId) status.runtimeId = peerRuntimeId
        open.push({ session, status, peerRuntimeId, claims })
      } catch (error) {
        status.status = error instanceof RelayNotInterceptedError ? 'needs-update' : 'error'
        status.detail = error instanceof Error ? error.message : String(error)
        await session.close()
      }
    })
  )
  statuses.sort((a, b) => a.name.localeCompare(b.name))
  open.sort((a, b) => a.status.name.localeCompare(b.status.name))

  try {
    // Pass 1: learn newer claims and pull fresher backups of bots a peer runs.
    for (const peer of open) {
      for (const [short, epoch, fp8, owner8] of peer.claims) {
        try {
          let key = localKeyIndex(home).get(short)
          const localRecord = key ? readOwnership(home)[key] : undefined
          const localEpoch = key ? (localRecord?.epoch ?? readStoredSnapshot(key, home)?.epoch ?? 0) : 0
          const localOwner8 = (localRecord?.owner.runtimeId ?? '').slice(0, 8)
          if (epoch > localEpoch || (epoch === localEpoch && owner8 !== '' && owner8 !== localOwner8)) {
            const who = await peer.session.send({ op: 'who', from: args.me, botKey: short })
            if (who.ok && who.claim && applyOwnershipClaim(who.claim, home)) {
              key = who.claim.botKey
              learned.add(key)
            }
          }
          const localSnap = key ? readStoredSnapshot(key, home) : null
          const peerIsOwner = owner8 !== '' && peer.peerRuntimeId.startsWith(owner8)
          const wantPull = Boolean(fp8) && (!localSnap || (peerIsOwner && localSnap.fingerprint.slice(0, 8) !== fp8))
          if (wantPull && (await pullSnapshot(peer, short, args.me, home))) {
            const pulledKey = key ?? localKeyIndex(home).get(short)
            if (pulledKey) pulled.add(pulledKey)
          }
        } catch (error) {
          args.log(`Backup pull from ${peer.status.name} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    // Pass 2: push newer claims and backups each peer is missing.
    for (const peer of open) {
      const peerEntries = new Map(peer.claims.map((c) => [c[0], c]))
      const ownership = readOwnership(home)
      let pushed = 0
      for (const snap of listStoredSnapshots(home)) {
        const short = shortBotKey(snap.botKey)
        const entry = peerEntries.get(short)
        const record = ownership[snap.botKey]
        const ourEpoch = record?.epoch ?? snap.epoch
        const owner = record?.owner ?? snap.owner
        try {
          if (owner.runtimeId === peer.peerRuntimeId && entry && entry[1] >= ourEpoch) continue
          if (!entry || entry[1] < ourEpoch || (entry[1] === ourEpoch && entry[3] !== owner.runtimeId.slice(0, 8))) {
            await peer.session.send({
              op: 'claim',
              from: args.me,
              botKey: snap.botKey,
              epoch: ourEpoch,
              owner,
              botName: record?.botName ?? snap.botName
            })
          }
          if (owner.runtimeId === peer.peerRuntimeId) continue
          if (entry && entry[1] > snap.epoch) continue
          if (entry && entry[2] === snap.fingerprint.slice(0, 8) && entry[1] >= snap.epoch) continue
          const chunks = chunkSnapshot(snap)
          const xfer = newTransferId()
          let stored = false
          for (let i = 0; i < chunks.length; i++) {
            const reply = await peer.session.send({ op: 'put', from: args.me, xfer, index: i, total: chunks.length, data: chunks[i] })
            if (!reply.ok) throw new Error(reply.error ?? 'put failed')
            stored = Boolean(reply.stored)
          }
          if (stored) pushed += 1
        } catch (error) {
          args.log(`Backup push of "${snap.botName}" to ${peer.status.name} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      peer.status.pushed = pushed
      peer.status.backups = Math.max(peer.status.backups, peerEntries.size + pushed)
    }
  } finally {
    for (const peer of open) await peer.session.close()
  }

  return { peers: statuses, learnedBotKeys: [...learned], pulledBotKeys: [...pulled] }
}
