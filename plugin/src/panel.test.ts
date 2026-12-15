import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import checks from './panel.check.ts'

test('Bot card, template and project selects, and Cancel work with an existing Captain', async () => {
  const requests = checks.botBackups.requests
  const base = requests['packs.state']
  const other = {
    ...base.bots[1], slug: 'navigator', name: 'Navigator', harness: 'opencode', model: 'local/demo',
    skills: ['navigation'], automations: [{ name: 'Sweep', schedule: '0 * * * *', prompt: 'Check {{project}}', enabled: true }]
  }
  const state = { ...base, bots: [...base.bots, other] }
  const submissions: Record<string, unknown>[] = []
  const host = mockHost({ requests: {
    ...requests, 'packs.state': state, 'packs.panelOpened': state,
    'packs.prepareProjectCaptain': (input) => {
      submissions.push(input)
      return { snapshot: state, syncedImmediately: false, message: 'Waiting' }
    }
  } })
  const ui = await mount(panel, { host })
  try {
    const backups = { label: /Bot backups & takeover/ }
    assert.equal(ui.find({ text: 'Take over' }), null)
    await ui.toggle(backups)
    assert.ok(ui.find({ text: 'Take over' }))
    await ui.toggle(backups)
    await ui.press({ text: 'New bot for a project' })
    assert.equal(ui.find({ label: 'Template' })?.props.value, 'captain')
    await ui.select({ label: 'Template' }, 'navigator')
    assert.equal(ui.find({ label: 'Bot name' })?.props.value, 'Navigator (demo-app)')
    await ui.select({ label: 'Project' }, '__custom__')
    await ui.type({ label: 'Project name' }, 'other')
    assert.equal(ui.find({ label: 'Bot name' })?.props.value, 'Navigator (other)')
    await ui.press({ text: 'Cancel' })
    assert.equal(ui.find({ label: 'Template' }), null)
    assert.equal(submissions.length, 0)
    await ui.press({ text: 'Create Navigator for this project' })
    assert.equal(ui.find({ label: 'Template' })?.props.value, 'navigator')
    await ui.press({ text: 'Confirm & watch for new bot' })
    assert.equal(submissions.length, 1)
    const { botName, templateSlug, harness, model, skills, automations } = submissions[0]
    assert.deepEqual({ botName, templateSlug, harness, model, skills, automations }, {
      botName: 'Navigator (demo-app)', templateSlug: 'navigator', harness: 'opencode',
      model: 'local/demo', skills: ['navigation'], automations: [{ ...other.automations[0], prompt: 'Check demo-app' }]
    })
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})
