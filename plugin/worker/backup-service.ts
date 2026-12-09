import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import type {
  BotBackupEntry,
  BotBackupPeerStatus,
  BotBackupsState,
  BotTakeoverTarget,
  InstalledOrcaBotSummary
} from '../src/protocol'
import {
  applyOwnershipClaim,
  botBackupsRoot,
  botKeyForInstalledBot,
  buildBotSnapshot,
  claimOwnership,
  decodeRelayEnvelope,
  encodeRelayReply,
  handleRelayMessage,
  hasStandbyBanner,
  isPackManagedBot,
  listStoredSnapshots,
  parseBotAutomations,
  parseBotTools,
  parseChatDigest,
  parseOpenItems,
  readBotLineage,
  readOwnership,
  readStoredSnapshot,
  resolveStoredBotKey,
  restoreSnapshotToHome,
  writeBotLineage,
  writeOwnership,
  writeStandbyBanner,
  writeStoredSnapshot,
  type BotBackupSnapshot,
  type HostIdentity
} from './bot-backup'
import { appendBotIntentResult, type PendingBotIntent } from './bot-intent'
import { syncBotAutomations } from './bot-sync'
import type { PackBot } from './pack-parser'
import {
  parseEnvironmentList,
  PeerRelaySession,
  RelayNotInterceptedError,
  replicateWithPeers,
  runOrcaJsonCli,
  type OrcaJsonRunner
} from './peer-relay'

export interface BackupServiceDeps {
  log: (line: string) => void
  notify: (title: string, body: string) => void
  publish: () => void
  listInstalledBots: () => InstalledOrcaBotSummary[]
  registerRestoreIntent: (args: {
    botName: string
    templateSlug: string
    projectName?: string
    repoPath?: string
    harness: string
    restoreBackupKey: string
  }) => void
  runJson?: OrcaJsonRunner
  home?: string
  remoteClaimPollMs?: number
}

export interface TakeoverOutcome {
  restored: boolean
  needsUiCreation: boolean
  botName: string
  message: string
}

interface TakeoverRequest {
  id: string
  bot: string
  on?: string
  requestedAt: number
}

export function takeoverRequestsFile(home = homedir()): string {
  return join(botBackupsRoot(home), 'takeover-requests.json')
}

export function createBackupService(deps: BackupServiceDeps) {
  const home = deps.home ?? homedir()
  const runJson = deps.runJson ?? runOrcaJsonCli
  let me: HostIdentity = { runtimeId: '', name: hostname() }
  let peers: BotBackupPeerStatus[] = []
  let peerCount = 0
  let lastCycleAt = 0
  let inFlight: Promise<void> | null = null
  let pendingTakeover: { botKey: string; botName: string } | null = null
  const pausing = new Set<string>()

  async function resolveIdentity(): Promise<HostIdentity> {
    if (me.runtimeId) return me
    const [status, host] = await Promise.all([
      runJson(['status', '--json'], 5000).catch(() => null),
      runJson(['host', 'name', '--json'], 5000).catch(() => null)
    ])
    const runtimeId = (status?.json?.result as { runtime?: { runtimeId?: string } } | undefined)?.runtime?.runtimeId
    const machineName = (host?.json?.result as { machineName?: string } | undefined)?.machineName
    me = { runtimeId: runtimeId ?? '', name: machineName?.trim() || hostname() }
    return me
  }

  function ownsAnyLocalBot(): boolean {
    const ownership = readOwnership(home)
    return Object.values(ownership).some((r) => me.runtimeId && r.owner.runtimeId === me.runtimeId)
  }

  async function disableBotAutomations(bot: InstalledOrcaBotSummary): Promise<string[]> {
    const listed = await runJson(['automations', 'list', '--json'], 8000).catch(() => null)
    const disabled: string[] = []
    for (const auto of parseBotAutomations(listed?.raw ?? '', bot.id)) {
      if (!auto.id || auto.enabled === false) continue
      const res = await runJson(['automations', 'edit', auto.id, '--disabled', '--json'], 8000).catch(() => null)
      if (res?.ok) disabled.push(auto.id)
    }
    return disabled
  }

  async function pauseSupersededBot(bot: InstalledOrcaBotSummary, botKey: string): Promise<void> {
    if (pausing.has(botKey)) return
    pausing.add(botKey)
    try {
      const record = readOwnership(home)[botKey]
      if (!record) return
      const alreadyBannered = hasStandbyBanner(bot.folderPath)
      if (!alreadyBannered) {
        writeStandbyBanner(bot.folderPath, { ownerName: record.owner.name, epoch: record.epoch, at: record.updatedAt })
      }
      const disabled = await disableBotAutomations(bot)
      if (disabled.length > 0 || !alreadyBannered) {
        const ownership = readOwnership(home)
        const current = ownership[botKey]
        if (current) {
          current.pausedAutomationIds = [...new Set([...(current.pausedAutomationIds ?? []), ...disabled])]
          writeOwnership(ownership, home)
        }
        deps.log(
          `Paused "${bot.name}": ${record.owner.name} took it over (epoch ${record.epoch}); disabled ${disabled.length} automation(s).`
        )
        deps.notify(
          `Bot paused: ${bot.name}`,
          `${record.owner.name} took this bot over. This copy is on standby and its automations are off.`
        )
      }
    } finally {
      pausing.delete(botKey)
    }
  }

  async function reconcileLocalBots(opts: { snapshot: boolean }): Promise<void> {
    const installed = deps.listInstalledBots().filter(isPackManagedBot)
    if (installed.length === 0) return
    let automationsRaw: string | null = null
    for (const bot of installed) {
      const lineage = readBotLineage(bot.folderPath)
      const botKey = lineage?.botKey ?? bot.id
      const ownership = readOwnership(home)
      let record = ownership[botKey]
      if (!record) {
        if (!opts.snapshot || !me.runtimeId) continue
        record = { epoch: lineage?.epoch ?? 1, owner: me, botName: bot.name, updatedAt: Date.now() }
        ownership[botKey] = record
        writeOwnership(ownership, home)
      }
      if (!lineage) writeBotLineage(bot.folderPath, { botKey, epoch: record.epoch })
      const localEpoch = lineage?.epoch ?? record.epoch
      if (record.owner.runtimeId !== me.runtimeId && record.epoch >= localEpoch) {
        await pauseSupersededBot(bot, botKey)
        continue
      }
      if (!opts.snapshot || record.owner.runtimeId !== me.runtimeId || hasStandbyBanner(bot.folderPath)) continue
      if (automationsRaw === null) {
        automationsRaw = (await runJson(['automations', 'list', '--json'], 8000).catch(() => null))?.raw ?? ''
      }
      const [tools, items, chats] = await Promise.all([
        runJson(['bot', 'tools', '--bot', bot.name, '--json'], 8000).catch(() => null),
        runJson(['bot', 'item', 'list', '--bot', bot.name, '--json'], 8000).catch(() => null),
        runJson(['bot', 'chats', '--bot', bot.name, '--json'], 8000).catch(() => null)
      ])
      const snapshot = buildBotSnapshot({
        bot,
        botKey,
        epoch: record.epoch,
        owner: me,
        ...(bot.linkedRepoPath ? { repoPath: bot.linkedRepoPath } : {}),
        automations: parseBotAutomations(automationsRaw, bot.id).map(({ id: _id, ...spec }) => spec),
        tools: parseBotTools(tools?.raw ?? ''),
        openItems: parseOpenItems(items?.raw ?? ''),
        chats: parseChatDigest(chats?.raw ?? '')
      })
      const stored = readStoredSnapshot(botKey, home)
      if (!stored || stored.fingerprint !== snapshot.fingerprint || stored.epoch !== snapshot.epoch) {
        writeStoredSnapshot(snapshot, home)
      }
    }
  }

  async function runCycle(): Promise<void> {
    await resolveIdentity()
    const envs = parseEnvironmentList(await runJson(['environment', 'list', '--json'], 5000).catch(() => ({ ok: false, json: null, raw: '' })))
    peerCount = envs.length
    if (envs.length === 0 && !ownsAnyLocalBot()) {
      peers = []
      return
    }
    await reconcileLocalBots({ snapshot: true })
    if (envs.length > 0) {
      const res = await replicateWithPeers({ run: runJson, me, peers: envs, log: deps.log, home })
      peers = res.peers
      if (res.learnedBotKeys.length > 0) await reconcileLocalBots({ snapshot: false })
    } else {
      peers = []
    }
    lastCycleAt = Date.now()
  }

  function runBackupCycle(): Promise<void> {
    if (inFlight) return inFlight
    inFlight = runCycle()
      .catch((error) => deps.log(`Bot backup cycle failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        inFlight = null
        deps.publish()
      })
    deps.publish()
    return inFlight
  }

  async function restoreInto(bot: InstalledOrcaBotSummary, snapshot: BotBackupSnapshot, previousHost: string): Promise<string[]> {
    const record = readOwnership(home)[snapshot.botKey]
    const epoch = record?.epoch ?? snapshot.epoch
    const restored = restoreSnapshotToHome({ snapshot, botHomeDir: bot.folderPath, epoch, previousHost, agent: bot.agent })
    const autoRes = await syncBotAutomations({
      bot: { automations: snapshot.automations, harness: snapshot.agent } as PackBot,
      botName: bot.name,
      botId: bot.id,
      botAgent: bot.agent
    }).catch(() => ({ created: [] as string[], updated: [] as string[], existing: [] as string[], warnings: [] as string[] }))
    const ownership = readOwnership(home)
    if (ownership[snapshot.botKey]) {
      delete ownership[snapshot.botKey].pausedAutomationIds
      writeOwnership(ownership, home)
    }
    writeStoredSnapshot(
      buildBotSnapshot({
        bot: { ...bot, syncedBotSlug: snapshot.templateSlug, syncedPackSlug: snapshot.packSlug, syncedProject: snapshot.project },
        botKey: snapshot.botKey,
        epoch,
        owner: me,
        ...(snapshot.repoPath ? { repoPath: snapshot.repoPath } : {}),
        automations: snapshot.automations,
        tools: snapshot.tools,
        openItems: snapshot.openItems,
        chats: snapshot.chats
      }),
      home
    )
    appendBotIntentResult(
      {
        intentId: `takeover-${snapshot.botKey}-${epoch}`,
        botName: bot.name,
        botFolder: bot.folder,
        botFolderPath: bot.folderPath,
        botId: bot.id,
        templateSlug: snapshot.templateSlug ?? '',
        ...(snapshot.project ? { projectName: snapshot.project } : {}),
        host: me.name,
        writtenPaths: restored.writtenPaths,
        automationsCreated: autoRes.created,
        automationsUpdated: autoRes.updated,
        linkRecorded: false,
        syncedAt: Date.now()
      },
      home
    )
    const body =
      `You were taken over on ${me.name} from ${previousHost} (epoch ${epoch}). Your SOUL.md, MEMORY.md, notes, and skills ` +
      `were restored from the backup taken ${new Date(snapshot.takenAt).toISOString()}. Read ${restored.briefPath} now: ` +
      `re-create your ${snapshot.openItems.length} open item(s) with \`orca bot item add\`, re-check the repo path on this machine, ` +
      `and resume the work. Old worker/run ids from ${previousHost} are not valid here.`
    await runJson(
      [
        'orchestration',
        'send',
        '--from',
        'plugin:local.agent-packs',
        '--to',
        `bot:${bot.id}`,
        '--type',
        'handoff',
        '--subject',
        `Resume after takeover from ${previousHost}`,
        '--body',
        body,
        '--json'
      ],
      15_000
    ).catch(() => null)
    deps.log(`Took over "${bot.name}" on ${me.name} from ${previousHost} (epoch ${epoch}).`)
    deps.notify(`Bot taken over: ${bot.name}`, `Resumed here from ${previousHost}'s backup. Other copies will pause.`)
    return restored.writtenPaths
  }

  async function takeover(key: string): Promise<TakeoverOutcome> {
    await resolveIdentity()
    const botKey = resolveStoredBotKey(key, home)
    const snapshot = botKey ? readStoredSnapshot(botKey, home) : null
    if (!botKey || !snapshot) throw new Error(`No backup found for "${key}".`)
    const previous = readOwnership(home)[botKey]?.owner ?? snapshot.owner
    if (previous.runtimeId === me.runtimeId && me.runtimeId) {
      const local = deps.listInstalledBots().find((b) => botKeyForInstalledBot(b) === botKey)
      if (local && !hasStandbyBanner(local.folderPath)) {
        return { restored: false, needsUiCreation: false, botName: snapshot.botName, message: `"${snapshot.botName}" already runs on this machine.` }
      }
    }
    claimOwnership(botKey, me, snapshot.botName, home)
    const target = findLocalBot(botKey, snapshot.botName)
    if (target) {
      await restoreInto(target, snapshot, previous.name)
      void runBackupCycle()
      return {
        restored: true,
        needsUiCreation: false,
        botName: target.name,
        message: `Took over "${target.name}" here from ${previous.name}. Other machines will pause their copy.`
      }
    }
    pendingTakeover = { botKey, botName: snapshot.botName }
    deps.registerRestoreIntent({
      botName: snapshot.botName,
      templateSlug: snapshot.templateSlug ?? 'captain',
      ...(snapshot.project ? { projectName: snapshot.project } : {}),
      ...(snapshot.repoPath ? { repoPath: snapshot.repoPath } : {}),
      harness: snapshot.agent,
      restoreBackupKey: botKey
    })
    void runBackupCycle()
    return {
      restored: false,
      needsUiCreation: true,
      botName: snapshot.botName,
      message: `Create a bot named "${snapshot.botName}" (agent ${snapshot.agent}) in Orca's Bots → New bot; its backup restores automatically.`
    }
  }

  function findLocalBot(botKey: string, botName: string): InstalledOrcaBotSummary | undefined {
    const installed = deps.listInstalledBots()
    return (
      installed.find((b) => readBotLineage(b.folderPath)?.botKey === botKey) ??
      installed.find((b) => b.name.trim().toLowerCase() === botName.trim().toLowerCase())
    )
  }

  /** Asks a paired machine to take the bot over, then adopts its claim so this copy pauses right away. */
  async function takeoverOn(key: string, machine: string): Promise<TakeoverOutcome> {
    await resolveIdentity()
    const botKey = resolveStoredBotKey(key, home)
    const snapshot = botKey ? readStoredSnapshot(botKey, home) : null
    if (!botKey || !snapshot) throw new Error(`No backup found for "${key}".`)
    const envs = parseEnvironmentList(await runJson(['environment', 'list', '--json'], 5000).catch(() => ({ ok: false, json: null, raw: '' })))
    const env = envs.find((e) => e.name === machine)
    if (!env) throw new Error(`"${machine}" is not a paired machine (Settings → Environments).`)
    const owner = readOwnership(home)[botKey]?.owner ?? snapshot.owner
    if (env.runtimeId && owner.runtimeId === env.runtimeId) {
      return { restored: false, needsUiCreation: false, botName: snapshot.botName, message: `"${snapshot.botName}" already runs on ${machine}.` }
    }
    await runBackupCycle()
    const session = new PeerRelaySession(runJson, env)
    const opened = await session.open()
    if (!opened.ok) throw new Error(`${machine}: ${opened.detail}`)
    try {
      const outdated = `Update Agent Packs on ${machine} to take bots over there.`
      const reply = await session.send({ op: 'takeover', from: me, botKey }).catch((error: unknown) => {
        throw error instanceof RelayNotInterceptedError ? new Error(outdated) : error
      })
      if (!reply.ok) {
        throw new Error(
          reply.error === 'unknown-op'
            ? outdated
            : reply.error === 'no-backup'
              ? `${machine} has no backup of "${snapshot.botName}" yet. Run Back up now and try again.`
              : `${machine} refused the takeover: ${reply.error ?? 'unknown error'}`
        )
      }
      const peerRuntimeId = reply.rt ?? env.runtimeId ?? ''
      const pollMs = deps.remoteClaimPollMs ?? 500
      for (let attempt = 0; attempt < 20 && peerRuntimeId; attempt++) {
        const who = await session.send({ op: 'who', from: me, botKey }).catch(() => null)
        if (who?.ok && who.claim && who.claim.owner.runtimeId === peerRuntimeId) {
          if (applyOwnershipClaim(who.claim, home)) await reconcileLocalBots({ snapshot: false })
          break
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs))
      }
      deps.log(`Asked ${machine} to take over "${snapshot.botName}" (was on ${owner.name}).`)
      return {
        restored: !reply.needsUi,
        needsUiCreation: Boolean(reply.needsUi),
        botName: snapshot.botName,
        message: reply.needsUi
          ? `${machine} claimed "${snapshot.botName}". Create a bot with that name in Bots → New bot on ${machine} to finish; its backup restores automatically.`
          : `"${snapshot.botName}" now runs on ${machine}. Other copies pause.`
      }
    } finally {
      await session.close()
    }
  }

  function handleTakeoverRequest(botKey: string, from: HostIdentity): { needsUi: boolean } {
    const snapshot = readStoredSnapshot(botKey, home)
    const needsUi = !findLocalBot(botKey, snapshot?.botName ?? botKey)
    setTimeout(() => {
      void takeover(botKey)
        .then((res) => {
          deps.log(`Takeover requested by ${from.name}: ${res.message}`)
          if (res.needsUiCreation) {
            deps.notify(
              `Finish takeover: ${res.botName}`,
              `${from.name} moved "${res.botName}" to this machine. Create a bot with that name in Bots → New bot to restore it.`
            )
          }
        })
        .catch((error) => deps.log(`Takeover requested by ${from.name} failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => deps.publish())
    }, 0)
    return { needsUi }
  }

  async function applyRestoreIntent(intent: PendingBotIntent, bot: InstalledOrcaBotSummary): Promise<boolean> {
    const botKey = intent.restoreBackupKey
    const snapshot = botKey ? readStoredSnapshot(botKey, home) : null
    if (!botKey || !snapshot) return false
    await resolveIdentity()
    const record = readOwnership(home)[botKey]
    if (!record || record.owner.runtimeId !== me.runtimeId) claimOwnership(botKey, me, snapshot.botName, home)
    await restoreInto(bot, snapshot, snapshot.owner.name)
    if (pendingTakeover?.botKey === botKey) pendingTakeover = null
    void runBackupCycle()
    return true
  }

  function processTakeoverRequests(): void {
    const file = takeoverRequestsFile(home)
    if (!existsSync(file)) return
    let requests: TakeoverRequest[] = []
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      requests = Array.isArray(parsed) ? (parsed as TakeoverRequest[]) : []
    } catch {
      requests = []
    }
    if (requests.length === 0) return
    writeFileSync(file, '[]\n', 'utf8')
    for (const req of requests) {
      void (req.on ? takeoverOn(req.bot, req.on) : takeover(req.bot))
        .then((res) => deps.log(`CLI takeover "${req.bot}": ${res.message}`))
        .catch((error) => {
          deps.log(`CLI takeover "${req.bot}" failed: ${error instanceof Error ? error.message : String(error)}`)
          mkdirSync(botBackupsRoot(home), { recursive: true })
          appendBotIntentResult(
            {
              intentId: req.id,
              botName: req.bot,
              botFolder: '',
              botId: '',
              templateSlug: '',
              writtenPaths: [],
              automationsCreated: [],
              automationsUpdated: [],
              linkRecorded: false,
              syncedAt: Date.now(),
              error: error instanceof Error ? error.message : String(error)
            },
            home
          )
        })
        .finally(() => deps.publish())
    }
  }

  /** `terminal.send` hook body: consumes relay envelopes from paired machines and answers via the deny reason. */
  function handleTerminalSend(text: string): { deny: string } | null {
    const msg = decodeRelayEnvelope(text)
    if (!msg) return null
    const reply = handleRelayMessage(msg, {
      me,
      home,
      log: deps.log,
      onClaimApplied: () => {
        setTimeout(() => {
          void reconcileLocalBots({ snapshot: false }).finally(() => deps.publish())
        }, 0)
      },
      onSnapshotStored: () => deps.publish(),
      onTakeoverRequested: handleTakeoverRequest
    })
    return { deny: encodeRelayReply(reply) }
  }

  function takeoverTargets(role: BotBackupEntry['role'], owner: HostIdentity): BotTakeoverTarget[] {
    const targets: BotTakeoverTarget[] = role === 'primary' ? [] : [{ machine: me.name, here: true }]
    for (const peer of peers) {
      if (peer.status !== 'ok') continue
      if (peer.runtimeId ? peer.runtimeId === owner.runtimeId : peer.name === owner.name) continue
      targets.push({ machine: peer.name, here: false })
    }
    return targets
  }

  function state(): BotBackupsState {
    const ownership = readOwnership(home)
    const installed = deps.listInstalledBots()
    const localByKey = new Map<string, InstalledOrcaBotSummary>()
    for (const bot of installed) {
      const lineage = readBotLineage(bot.folderPath)
      if (lineage) localByKey.set(lineage.botKey, bot)
    }
    const entries: BotBackupEntry[] = listStoredSnapshots(home).map((snap) => {
      const record = ownership[snap.botKey]
      const owner = record?.owner ?? snap.owner
      const ownerIsHere = Boolean(me.runtimeId) && owner.runtimeId === me.runtimeId
      const local = localByKey.get(snap.botKey)
      const role: BotBackupEntry['role'] =
        local && ownerIsHere && !hasStandbyBanner(local.folderPath) ? 'primary' : local ? 'paused' : 'standby'
      return {
        botKey: snap.botKey,
        botName: snap.botName,
        agent: snap.agent,
        ...(snap.templateSlug ? { templateSlug: snap.templateSlug } : {}),
        ...(snap.project ? { project: snap.project } : {}),
        ownerName: owner.name,
        ownerIsHere,
        epoch: record?.epoch ?? snap.epoch,
        role,
        ...(local ? { localBotName: local.name } : {}),
        takenAt: snap.takenAt,
        openItems: snap.openItems.length,
        takeoverTargets: takeoverTargets(role, owner)
      }
    })
    return {
      enabled: peerCount > 0 || entries.length > 0,
      hostName: me.name,
      peers,
      entries,
      lastCycleAt,
      running: inFlight !== null,
      pendingTakeover
    }
  }

  return {
    resolveIdentity,
    runBackupCycle,
    takeover,
    takeoverOn,
    applyRestoreIntent,
    processTakeoverRequests,
    handleTerminalSend,
    state
  }
}

export type BackupService = ReturnType<typeof createBackupService>
