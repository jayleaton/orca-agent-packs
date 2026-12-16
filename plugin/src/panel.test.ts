import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import checks from './panel.check.ts'

const requests = checks.loaded.requests
const base = requests['packs.state']
const fleet = requests['fleet.state']

function withState(state: typeof base, extra: Record<string, unknown> = {}) {
  return mockHost({ requests: { ...requests, 'packs.state': state, 'packs.panelOpened': state, ...extra } })
}

function requested(host: ReturnType<typeof mockHost>, name: string): unknown[] {
  return host.calls
    .map((c) => c.params as { name?: string; input?: unknown })
    .filter((p) => p?.name === name)
    .map((p) => p.input)
}

async function run(host: ReturnType<typeof mockHost>, body: (ui: Awaited<ReturnType<typeof mount>>) => Promise<void>) {
  const ui = await mount(panel, { host })
  try {
    await body(ui)
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
}

test('Header is a title and one refresh icon, tabs are four short labels, and refresh follows the tab', async () => {
  const host = withState(base, { 'fleet.refresh': fleet, 'packs.sync': base })
  await run(host, async (ui) => {
    assert.deepEqual(ui.findAll({ type: 'Tab' }).map((t) => t.label), ['Fleet', 'Agents', 'Bots', 'Packs'])
    assert.equal(ui.findAll({ type: 'Button', text: /^New/ }).length, 0)
    await ui.press({ label: 'Refresh fleet' })
    assert.equal(requested(host, 'fleet.refresh').length, 1)
    await ui.select({ label: 'Agent Packs views' }, 'packs')
    await ui.press({ label: 'Sync packs' })
    assert.ok(ui.find({ text: /Synced 2 pack/ }))
    await ui.press({ text: 'Dismiss' })
    assert.equal(ui.find({ text: /Synced 2 pack/ }), null)
  })
})

test('Fleet puts bots needing attention first, folds idle bots, and opens worker threads', async () => {
  const host = withState(base, {
    'fleet.openThread': { opened: true, method: 'test', message: 'ok' },
    'fleet.answerGate': { snapshot: fleet, message: 'Sent' }
  })
  await run(host, async (ui) => {
    assert.ok(ui.find({ text: '1 needs you · 2 running · 4 done today · 2/2 hosts online' }))
    assert.deepEqual(ui.find({ label: 'Idle bots' })?.text.includes('Captain (web-app)'), true)
    assert.equal(ui.find({ label: 'Workers for Add authentication tests' }), null)
    await ui.press({ label: 'Captain (demo-app) · demo-app' })
    await ui.press({ label: 'Doug · running' })
    assert.deepEqual(requested(host, 'fleet.openThread'), [
      { workspaceId: 'repo::/ws/doug-auth-tests', terminalId: undefined, worktreeName: 'doug-auth-tests', environment: 'local' }
    ])
    await ui.press({ text: 'Merge now' })
    assert.equal((requested(host, 'fleet.answerGate')[0] as { answer: string }).answer, 'Merge now')
    await ui.press({ label: 'Captain (web-app)' })
    await ui.press({ text: 'Recent (1)' })
    assert.ok(ui.find({ text: '#4 Landing page polish' }))
    await ui.toggle({ label: 'Hosts (2)' })
    assert.ok(ui.find({ label: 'build-box' }))
  })
  await run(withState(base, { 'fleet.state': checks.empty.requests['fleet.state'] }), async (ui) => {
    assert.ok(ui.find({ label: 'No bots yet' }))
  })
})

test('Agents is a compact list whose row opens Run, Edit and New', async () => {
  const state = { ...base, activeWorkspace: { id: 'ws', name: 'demo-app', branch: 'main', matchedAgentSlug: null } }
  const host = withState(state, { 'packs.launch': { launched: true } })
  await run(host, async (ui) => {
    await ui.select({ label: 'Agent Packs views' }, 'agents')
    assert.deepEqual(ui.findAll({ type: 'ListItem' }).map((i) => i.label), ['Doug', 'Danny'])
    assert.equal(ui.find({ text: 'Run Doug' }), null)
    await ui.press({ label: 'Doug' })
    assert.ok(ui.find({ text: 'Runs in demo-app.' }))
    await ui.type({ label: 'First prompt (optional)' }, 'Fix the tests')
    await ui.press({ text: 'Run Doug' })
    assert.deepEqual(requested(host, 'packs.launch'), [{ slug: 'doug', prompt: 'Fix the tests' }])
    await ui.press({ text: 'Edit' })
    assert.equal(ui.find({ label: 'Name' })?.props.value, 'Doug')
    await ui.press({ text: 'Cancel' })
    await ui.press({ text: 'New agent' })
    assert.ok(ui.find({ label: 'New agent' }))
  })
  await run(withState(base), async (ui) => {
    await ui.select({ label: 'Agent Packs views' }, 'agents')
    await ui.press({ label: 'Danny' })
    assert.ok(ui.find({ text: 'Open a workspace to run this agent.' }))
    assert.equal(ui.find({ text: 'Run Danny' })?.disabled, true)
  })
})

test('Bots lists your bots with standby and sync, keeps them visible in the wizard, and commissions from any template', async () => {
  const other = {
    ...base.bots[1], slug: 'navigator', name: 'Navigator', harness: 'opencode', model: 'local/demo',
    skills: ['navigation'], automations: [{ name: 'Sweep', schedule: '0 * * * *', prompt: 'Check {{project}}', enabled: true }]
  }
  const standby = { ...base.backups.entries[1], botKey: 'bot-1', role: 'paused' as const }
  const state = {
    ...base,
    defaultTab: 'bots' as const,
    bots: [...base.bots, other],
    backups: { ...base.backups, entries: [base.backups.entries[0], standby] }
  }
  const submissions: Record<string, unknown>[] = []
  const host = withState(state, {
    'packs.prepareProjectCaptain': (input: Record<string, unknown>) => {
      submissions.push(input)
      return { snapshot: state, syncedImmediately: false, message: 'Waiting' }
    },
    'packs.syncBot': { snapshot: state, synced: true, suggestedName: 'Captain (demo-app)', message: 'Synced' }
  })
  await run(host, async (ui) => {
    assert.ok(ui.find({ text: 'Pack Bot ready' }))
    const yours = ui.findAll({ type: 'ListItem' })
    assert.deepEqual(yours.map((i) => i.label), ['Captain (demo-app)'])
    assert.match(yours[0].text, /Standby · Captain · demo-app · workstation/)

    assert.equal(ui.find({ text: 'Take over' }), null)
    await ui.toggle({ label: /Bot backups & takeover/ })
    assert.ok(ui.find({ text: 'Take over on dev-box' }))
    await ui.toggle({ label: /Bot backups & takeover/ })

    await ui.press({ label: 'Captain (demo-app)' })
    await ui.press({ text: 'Sync from Captain' })
    assert.deepEqual(requested(host, 'packs.syncBot'), [{ slug: 'captain', botFolder: 'captain-demo-app' }])
    assert.ok(ui.find({ text: 'Take over on Studio-01 (here)' }) ?? ui.find({ text: 'Take over on this machine' }))

    await ui.press({ text: 'New bot for a project' })
    assert.ok(ui.find({ text: 'Your bots (1)' }))
    assert.equal(ui.find({ label: 'Template' })?.props.value, 'captain')
    await ui.select({ label: 'Template' }, 'navigator')
    assert.equal(ui.find({ label: 'Bot name' })?.props.value, 'Navigator (demo-app)')
    await ui.select({ label: 'Project' }, '__custom__')
    await ui.type({ label: 'Project name' }, 'other')
    assert.equal(ui.find({ label: 'Bot name' })?.props.value, 'Navigator (other)')
    await ui.press({ text: 'Cancel' })
    assert.equal(ui.find({ label: 'Template' }), null)
    assert.equal(submissions.length, 0)

    await ui.toggle({ label: 'Templates (3)' })
    await ui.press({ label: 'Navigator' })
    await ui.press({ text: 'Create Navigator for this project' })
    assert.equal(ui.find({ label: 'Template' })?.props.value, 'navigator')
    await ui.press({ text: 'Confirm & watch for new bot' })
    assert.equal(submissions.length, 1)
    const { botName, templateSlug, harness, model, skills, automations } = submissions[0]
    assert.deepEqual({ botName, templateSlug, harness, model, skills, automations }, {
      botName: 'Navigator (demo-app)', templateSlug: 'navigator', harness: 'opencode',
      model: 'local/demo', skills: ['navigation'], automations: [{ ...other.automations[0], prompt: 'Check demo-app' }]
    })
    assert.equal(ui.find({ label: 'Template' }), null)
  })
})

test('Packs shows a compact card, hides the add form until asked, confirms removal, and surfaces sync errors', async () => {
  const broken = {
    ...base,
    packs: [{ ...base.packs[0], status: 'error' as const, error: 'git fetch failed: offline' }, base.packs[1]]
  }
  const host = withState(broken, { 'packs.addPackUrl': broken, 'packs.removePackUrl': broken })
  await run(host, async (ui) => {
    assert.ok(ui.find({ text: /1 pack failed to sync/ }))
    await ui.press({ text: 'View packs' })
    assert.equal(ui.find({ text: /1 pack failed to sync/ }), null)
    assert.ok(ui.find({ text: 'git fetch failed: offline' }))
    assert.ok(ui.find({ text: '2 agents · 2 bots · 3 skills' }))

    assert.equal(ui.find({ label: 'Git URL or folder' }), null)
    await ui.press({ text: 'Add pack' })
    await ui.type({ label: 'Git URL or folder' }, 'https://example.com/pack.git')
    await ui.press({ text: 'Add & sync' })
    assert.deepEqual(requested(host, 'packs.addPackUrl'), [{ url: 'https://example.com/pack.git' }])

    const removeButtons = ui.findAll({ type: 'Button', text: 'Remove' })
    await ui.press(removeButtons[1])
    assert.ok(ui.find({ text: 'Remove starter-pack?' }))
    assert.equal(requested(host, 'packs.removePackUrl').length, 0)
    await ui.press({ text: 'Keep' })
    await ui.press(ui.findAll({ type: 'Button', text: 'Remove' })[1])
    await ui.press(ui.findAll({ type: 'Button', text: 'Remove' })[1])
    assert.deepEqual(requested(host, 'packs.removePackUrl'), [{ url: 'builtin:starter-pack' }])
  })
  const empty = { ...base, packs: [], agents: [], bots: [] }
  await run(withState(empty), async (ui) => {
    await ui.select({ label: 'Agent Packs views' }, 'packs')
    assert.ok(ui.find({ label: 'No packs connected' }))
    assert.ok(ui.find({ text: 'Restore starter pack' }))
  })
})
