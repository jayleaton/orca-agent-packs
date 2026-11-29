import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { McpServerSpec, PackAgentSummary, PacksSnapshot } from './protocol'

const EMPTY_SNAPSHOT: PacksSnapshot = {
  packUrlsText: '',
  packs: [],
  agents: [],
  syncing: false,
  selectedAgentSlug: null,
  activeWorkspace: null
}

const HARNESS_OPTIONS = [
  { value: 'antigravity', label: 'Antigravity (agy)' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'opencode2', label: 'OpenCode 2' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'pi', label: 'Pi' },
  { value: 'omp', label: 'OMP' },
  { value: 'grok', label: 'Grok' }
]

const EFFORT_OPTIONS = [
  { value: '__default__', label: 'Harness default' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' }
]

interface AgentEditorDraft {
  mode: 'create' | 'edit' | 'duplicate'
  packSlug: string
  originalSlug?: string
  name: string
  slug: string
  description: string
  harness: string
  model: string
  effort: string
  skills: string[]
  mcpJson: string
  instructions: string
  hasLocalChanges: boolean
}

const snapshot = atom<PacksSnapshot>('packs-snapshot', EMPTY_SNAPSHOT)
const loading = atom(true)
const activeTab = atom<'agents' | 'packs'>('active-tab', 'agents')
const filterText = atom('filter', '')
const launchPrompt = atom('launch-prompt', '')
const newPackUrl = atom('new-pack-url', '')
const busyAction = atom<string | null>(null)
const editorDraft = atom<AgentEditorDraft | null>(null)
const savingEditor = atom(false)
const notice = atom<{
  tone: 'success' | 'warning' | 'danger' | 'neutral'
  title?: string
  text: string
} | null>(null)

function slugifyClient(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

async function loadState(): Promise<void> {
  try {
    const next = await plugin.request('packs.state')
    set(snapshot, next)
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Load failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(loading, false)
  }
}

async function syncPacks(): Promise<void> {
  set(notice, null)
  try {
    const next = await plugin.request('packs.sync')
    set(snapshot, next)
    const failed = next.packs.filter((p) => p.status === 'error')
    if (failed.length > 0) {
      set(notice, {
        tone: 'danger',
        title: 'Sync completed with errors',
        text: `${failed.length} pack(s) failed to sync. See details below.`
      })
    } else {
      set(notice, {
        tone: 'success',
        title: 'Synced',
        text: `Synced ${next.packs.length} pack(s), ${next.agents.length} agent(s).`
      })
    }
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Sync error',
      text: error instanceof Error ? error.message : String(error)
    })
  }
}

async function addPackSource(): Promise<void> {
  const url = read(newPackUrl).trim()
  if (!url) return
  set(busyAction, 'add-pack')
  set(notice, null)
  try {
    const next = await plugin.request('packs.addPackUrl', { url })
    set(snapshot, next)
    set(newPackUrl, '')
    const failed = next.packs.find((p) => p.status === 'error')
    if (failed) {
      set(notice, {
        tone: 'danger',
        title: `Sync failed for ${failed.slug}`,
        text: failed.error || 'Could not clone pack repository.'
      })
    } else {
      set(notice, {
        tone: 'success',
        title: 'Pack added',
        text: `Synced ${next.packs.length} pack(s), ${next.agents.length} agent(s).`
      })
    }
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Add pack failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function removePackSource(url: string, slug: string): Promise<void> {
  set(busyAction, `rm:${slug}`)
  set(notice, null)
  try {
    const next = await plugin.request('packs.removePackUrl', { url })
    set(snapshot, next)
    set(notice, {
      tone: 'neutral',
      title: 'Pack removed',
      text: `Removed ${slug}.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Remove failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function runAgentHere(agent: PackAgentSummary): Promise<void> {
  set(busyAction, `run:${agent.slug}`)
  set(notice, null)
  try {
    const prompt = read(launchPrompt).trim()
    await plugin.request('packs.launch', {
      slug: agent.slug,
      ...(prompt ? { prompt } : {})
    })
    set(launchPrompt, '')
    set(notice, {
      tone: 'success',
      title: 'Agent started',
      text: `Started ${agent.name} (${agent.harness}) in this workspace.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Launch failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

async function applyAgentToWorkspace(agent: PackAgentSummary): Promise<void> {
  set(busyAction, `apply:${agent.slug}`)
  set(notice, null)
  try {
    const res = await plugin.request('packs.apply', { slug: agent.slug })
    const noteSuffix = res.notes.length > 0 ? ` Note: ${res.notes[0]}` : ''
    set(notice, {
      tone: 'success',
      title: `Applied ${agent.name} to workspace`,
      text: `Wrote ${res.writtenPaths.join(', ')}.${noteSuffix}`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Apply failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAction, null)
  }
}

function openCreateAgent(): void {
  const data = read(snapshot)
  const firstPack = data.packs[0]
  if (!firstPack) {
    set(activeTab, 'packs')
    set(notice, {
      tone: 'warning',
      title: 'Add a pack first',
      text: 'Configure at least one pack Git URL in the Packs tab before creating an agent.'
    })
    return
  }
  set(activeTab, 'agents')
  set(editorDraft, {
    mode: 'create',
    packSlug: firstPack.slug,
    name: '',
    slug: '',
    description: '',
    harness: 'claude',
    model: '',
    effort: '__default__',
    skills: [],
    mcpJson: '{}',
    instructions: '',
    hasLocalChanges: false
  })
}

function openEditAgent(agent: PackAgentSummary): void {
  set(activeTab, 'agents')
  set(editorDraft, {
    mode: 'edit',
    packSlug: agent.packSlug,
    originalSlug: agent.slug,
    name: agent.name,
    slug: agent.slug,
    description: agent.description,
    harness: agent.harness,
    model: agent.model ?? '',
    effort: agent.effort ?? '__default__',
    skills: [...agent.skills],
    mcpJson: Object.keys(agent.mcp).length > 0 ? JSON.stringify(agent.mcp, null, 2) : '{}',
    instructions: agent.instructions,
    hasLocalChanges: agent.hasLocalChanges
  })
}

function openDuplicateAgent(agent: PackAgentSummary): void {
  set(activeTab, 'agents')
  const copySlug = `${agent.slug}-copy`
  set(editorDraft, {
    mode: 'duplicate',
    packSlug: agent.packSlug,
    name: `${agent.name} Copy`,
    slug: copySlug,
    description: agent.description,
    harness: agent.harness,
    model: agent.model ?? '',
    effort: agent.effort ?? '__default__',
    skills: [...agent.skills],
    mcpJson: Object.keys(agent.mcp).length > 0 ? JSON.stringify(agent.mcp, null, 2) : '{}',
    instructions: agent.instructions,
    hasLocalChanges: false
  })
}

function updateDraft(patch: Partial<AgentEditorDraft>): void {
  const current = read(editorDraft)
  if (!current) return
  set(editorDraft, { ...current, ...patch })
}

function toggleDraftSkill(skill: string, checked: boolean): void {
  const current = read(editorDraft)
  if (!current) return
  const next = checked
    ? current.skills.includes(skill)
      ? current.skills
      : [...current.skills, skill]
    : current.skills.filter((s) => s !== skill)
  set(editorDraft, { ...current, skills: next })
}

async function saveEditorDraft(): Promise<void> {
  const draft = read(editorDraft)
  if (!draft) return
  const slug = slugifyClient(draft.slug || draft.name)
  if (!slug) {
    set(notice, {
      tone: 'danger',
      title: 'Missing name',
      text: 'Enter a name or slug for this agent.'
    })
    return
  }
  let parsedMcp: Record<string, McpServerSpec> = {}
  const trimmedMcp = draft.mcpJson.trim()
  if (trimmedMcp && trimmedMcp !== '{}') {
    try {
      const parsed = JSON.parse(trimmedMcp)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('MCP servers must be a JSON object keyed by server name.')
      }
      parsedMcp = parsed as Record<string, McpServerSpec>
    } catch (error) {
      set(notice, {
        tone: 'danger',
        title: 'Invalid MCP JSON',
        text: error instanceof Error ? error.message : String(error)
      })
      return
    }
  }

  set(savingEditor, true)
  set(notice, null)
  try {
    const res = await plugin.request('packs.saveAgent', {
      packSlug: draft.packSlug,
      ...(draft.mode === 'edit' && draft.originalSlug ? { originalSlug: draft.originalSlug } : {}),
      slug,
      name: draft.name.trim() || slug,
      description: draft.description.trim(),
      harness: draft.harness,
      ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
      ...(draft.effort && draft.effort !== '__default__' ? { effort: draft.effort } : {}),
      skills: draft.skills,
      mcp: parsedMcp,
      instructions: draft.instructions
    })
    set(snapshot, res.snapshot)
    set(editorDraft, null)
    set(notice, {
      tone: res.pushed ? 'success' : 'warning',
      title: res.pushed ? 'Saved to pack repo' : 'Saved as local override',
      text: res.message
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Save failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

async function resetAgentOverride(packSlug: string, slug: string): Promise<void> {
  set(savingEditor, true)
  set(notice, null)
  try {
    const next = await plugin.request('packs.resetAgentOverride', { packSlug, slug })
    set(snapshot, next)
    set(editorDraft, null)
    set(notice, {
      tone: 'neutral',
      title: 'Local override discarded',
      text: `Restored "${slug}" from ${packSlug}.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: 'Reset failed',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingEditor, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('packs.updated', (next) => {
      set(snapshot, next)
      set(loading, false)
    })
  )
  void loadState()
}

function AgentEditor({
  draft,
  data,
  saving
}: {
  draft: AgentEditorDraft
  data: PacksSnapshot
  saving: boolean
}) {
  const pack = data.packs.find((p) => p.slug === draft.packSlug) ?? data.packs[0]
  const availableSkills = Array.from(new Set([...(pack?.skills ?? []), ...draft.skills])).sort()
  const packOptions = data.packs.map((p) => ({ value: p.slug, label: p.slug }))
  const harnessOptions = HARNESS_OPTIONS.some((o) => o.value === draft.harness)
    ? HARNESS_OPTIONS
    : [...HARNESS_OPTIONS, { value: draft.harness, label: draft.harness }]

  const heading =
    draft.mode === 'create'
      ? 'New Agent'
      : draft.mode === 'duplicate'
        ? 'Duplicate Agent'
        : `Edit ${draft.name || draft.slug}`

  return (
    <Card
      title={heading}
      description="Saves to the pack repo (commits & pushes when writable, or saves a local override)."
    >
      <Stack gap="sm">
        {packOptions.length > 1 ? (
          <Select
            label="Pack"
            value={draft.packSlug}
            disabled={draft.mode === 'edit' || saving}
            options={packOptions}
            onChange={(value) => updateDraft({ packSlug: value })}
          />
        ) : null}

        <Input
          label="Name"
          placeholder="Cody"
          value={draft.name}
          disabled={saving}
          onChange={(value) =>
            updateDraft({
              name: value,
              ...(draft.mode !== 'edit' ? { slug: slugifyClient(value) } : {})
            })
          }
        />

        <Input
          label="Slug (worktree prefix, e.g. cody-*)"
          placeholder="cody"
          value={draft.slug}
          disabled={saving}
          onChange={(value) => updateDraft({ slug: value })}
        />

        <Input
          label="Description"
          placeholder="Short description of this agent"
          value={draft.description}
          disabled={saving}
          onChange={(value) => updateDraft({ description: value })}
        />

        <Select
          label="Harness"
          value={draft.harness}
          disabled={saving}
          options={harnessOptions}
          onChange={(value) => updateDraft({ harness: value })}
        />

        <Input
          label="Model"
          placeholder="e.g. gemini-4-neon, claude-opus-5-5"
          value={draft.model}
          disabled={saving}
          onChange={(value) => updateDraft({ model: value })}
        />

        <Select
          label="Effort"
          value={draft.effort || '__default__'}
          disabled={saving}
          options={EFFORT_OPTIONS}
          onChange={(value) => updateDraft({ effort: value })}
        />

        <Field
          label={`Skills (${draft.skills.length}/${availableSkills.length})`}
          description="Only checked skills are provisioned into the workspace."
        >
          {availableSkills.length === 0 ? (
            <Text muted size="xs">
              No skills found in pack {draft.packSlug}.
            </Text>
          ) : (
            <Stack gap="xs">
              {availableSkills.map((skill) => (
                <Checkbox
                  key={skill}
                  label={skill}
                  checked={draft.skills.includes(skill)}
                  disabled={saving}
                  onChange={(checked) => toggleDraftSkill(skill, checked)}
                />
              ))}
            </Stack>
          )}
        </Field>

        <Textarea
          label="MCP Servers (JSON)"
          placeholder='{"docs": {"url": "https://mcp.example.com/mcp"}}'
          rows={4}
          value={draft.mcpJson}
          disabled={saving}
          onChange={(value) => updateDraft({ mcpJson: value })}
        />

        <Textarea
          label="Instructions"
          placeholder="System instructions for this agent..."
          rows={8}
          value={draft.instructions}
          disabled={saving}
          onChange={(value) => updateDraft({ instructions: value })}
        />

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="check"
            disabled={saving}
            onPress={() => void saveEditorDraft()}
          >
            {saving ? 'Saving…' : 'Save & push'}
          </Button>
          <Button
            variant="ghost"
            icon="close"
            disabled={saving}
            onPress={() => set(editorDraft, null)}
          >
            Cancel
          </Button>
          {draft.mode === 'edit' && draft.hasLocalChanges && draft.originalSlug ? (
            <Button
              variant="ghost"
              tone="danger"
              icon="refresh"
              disabled={saving}
              onPress={() => void resetAgentOverride(draft.packSlug, draft.originalSlug!)}
            >
              Reset local override
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Card>
  )
}

function AgentCard({
  agent,
  busy,
  hasWorkspace
}: {
  agent: PackAgentSummary
  busy: string | null
  hasWorkspace: boolean
}) {
  const isRunning = busy === `run:${agent.slug}`
  const isApplying = busy === `apply:${agent.slug}`
  const metaItems = [
    { label: 'Harness', value: agent.harness, code: true },
    ...(agent.model ? [{ label: 'Model', value: agent.model, code: true }] : []),
    ...(agent.effort ? [{ label: 'Effort', value: agent.effort, code: true }] : []),
    { label: 'Pack', value: agent.packSlug, code: true },
    {
      label: 'Skills',
      value: agent.skills.length > 0 ? agent.skills.join(', ') : 'None'
    },
    ...(agent.mcpServers.length > 0
      ? [{ label: 'MCP servers', value: agent.mcpServers.join(', '), code: true }]
      : [])
  ]

  return (
    <Card
      title={agent.name}
      description={agent.description || `Prefix workspace with ${agent.slug}-* to auto-apply.`}
    >
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone="accent">{agent.harness}</Badge>
          {agent.model ? <Badge tone="neutral">{agent.model}</Badge> : null}
          {agent.effort ? <Badge tone="warning">{agent.effort}</Badge> : null}
          <Badge tone="neutral">{agent.skills.length} skills</Badge>
          {agent.mcpServers.length > 0 ? (
            <Badge tone="neutral">{agent.mcpServers.length} MCP</Badge>
          ) : null}
          {agent.hasLocalChanges ? <Badge tone="warning">local changes</Badge> : null}
        </Row>

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="play"
            disabled={!hasWorkspace || Boolean(busy)}
            onPress={() => void runAgentHere(agent)}
          >
            {isRunning ? `Starting ${agent.name}…` : `Run ${agent.name} here`}
          </Button>
          <Button
            variant="outline"
            icon="check"
            disabled={!hasWorkspace || Boolean(busy)}
            onPress={() => void applyAgentToWorkspace(agent)}
          >
            {isApplying ? 'Applying…' : 'Apply (Chat)'}
          </Button>
          <Button
            variant="ghost"
            icon="edit"
            disabled={Boolean(busy)}
            onPress={() => openEditAgent(agent)}
          >
            Edit
          </Button>
          <Button
            variant="ghost"
            icon="copy"
            disabled={Boolean(busy)}
            onPress={() => openDuplicateAgent(agent)}
          >
            Duplicate
          </Button>
        </Row>

        <Collapsible title="Details & instructions">
          <Stack gap="xs">
            <KeyValue label={`${agent.name} settings`} items={metaItems} />
            {agent.instructionsPreview ? (
              <Text muted size="xs">
                {agent.instructionsPreview}
              </Text>
            ) : (
              <Text muted size="xs">
                No instructions body defined in agent.md.
              </Text>
            )}
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const data = read(snapshot)
  const isLoading = read(loading)
  const tab = read(activeTab)
  const query = read(filterText).trim().toLowerCase()
  const activeNotice = read(notice)
  const currentBusy = read(busyAction)
  const draft = read(editorDraft)
  const isSaving = read(savingEditor)

  const syncErrors = data.packs.filter((p) => p.status === 'error' && p.error)
  const filteredAgents = query
    ? data.agents.filter(
        (a) =>
          a.name.toLowerCase().includes(query) ||
          a.slug.toLowerCase().includes(query) ||
          a.harness.toLowerCase().includes(query) ||
          (a.model ?? '').toLowerCase().includes(query) ||
          a.description.toLowerCase().includes(query)
      )
    : data.agents

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={1}>Agent Packs</Heading>
        <Row gap="xs" align="center">
          {data.syncing ? <Spinner label="Syncing packs" labelHidden /> : null}
          <Button
            variant="outline"
            size="sm"
            icon="add"
            disabled={data.packs.length === 0 || isSaving}
            onPress={() => openCreateAgent()}
          >
            New
          </Button>
          <IconButton
            icon="refresh"
            label="Sync packs"
            disabled={data.syncing}
            onPress={() => void syncPacks()}
          />
        </Row>
      </Row>

      {activeNotice ? (
        <Callout
          tone={activeNotice.tone}
          title={activeNotice.title ?? (activeNotice.tone === 'danger' ? 'Error' : 'Status')}
        >
          <Text size="sm">{activeNotice.text}</Text>
        </Callout>
      ) : null}

      {syncErrors.map((pack) => (
        <Callout key={pack.slug} tone="danger" title={`Sync error: ${pack.slug}`} icon="error">
          <Text size="xs">{pack.error}</Text>
        </Callout>
      ))}

      {data.activeWorkspace ? (
        <Callout
          tone={data.activeWorkspace.matchedAgentSlug ? 'success' : 'neutral'}
          title={`Workspace: ${data.activeWorkspace.name}`}
          icon="branch"
        >
          <Text size="xs">
            {data.activeWorkspace.matchedAgentSlug
              ? `Auto-matches "${data.activeWorkspace.matchedAgentSlug}" in both Terminal and Chat UI modes.`
              : 'Name a worktree <agent>-* (e.g. cody-fix) to auto-apply, or run/apply one below.'}
          </Text>
        </Callout>
      ) : null}

      {isLoading ? (
        <Row gap="xs" align="center">
          <Spinner label="Loading packs" />
          <Text muted size="sm">
            Loading configured packs…
          </Text>
        </Row>
      ) : (
        <Tabs
          label="Agent Packs views"
          value={tab}
          onChange={(next) => set(activeTab, next === 'packs' ? 'packs' : 'agents')}
        >
          <Tab value="agents" label={`Agents (${data.agents.length})`} icon="agent">
            <Stack gap="md">
              {draft ? (
                <AgentEditor draft={draft} data={data} saving={isSaving} />
              ) : data.packs.length === 0 ? (
                <EmptyState
                  title="No packs configured"
                  description="Switch to the Packs tab to add a pack Git URL (e.g. https://github.com/jayleaton/agent-pack.git)."
                  icon="package"
                />
              ) : (
                <Stack gap="sm">
                  <Input
                    label="Filter agents"
                    labelHidden
                    type="search"
                    placeholder="Filter agents by name, harness, or model…"
                    value={read(filterText)}
                    onChange={(value) => set(filterText, value)}
                  />

                  <Textarea
                    label="Optional first prompt"
                    placeholder="Optional initial prompt when clicking Run <agent> here…"
                    rows={2}
                    value={read(launchPrompt)}
                    onChange={(value) => set(launchPrompt, value)}
                  />

                  {filteredAgents.length === 0 ? (
                    <EmptyState
                      title="No matching agents"
                      description="Try another filter, sync your packs, or click New to create an agent."
                      icon="search"
                    />
                  ) : (
                    <Stack gap="sm">
                      {filteredAgents.map((agent) => (
                        <AgentCard
                          key={`${agent.packSlug}:${agent.slug}`}
                          agent={agent}
                          busy={currentBusy}
                          hasWorkspace={Boolean(data.activeWorkspace)}
                        />
                      ))}
                    </Stack>
                  )}

                  <Text muted size="xs">
                    Orchestration:{' '}
                    <Code>
                      orca orchestration worker-start --worktree new-top-level --name cody-task --agent antigravity --spec "..."
                    </Code>
                  </Text>
                </Stack>
              )}
            </Stack>
          </Tab>

          <Tab value="packs" label={`Packs (${data.packs.length})`} icon="package">
            <Stack gap="md">
              <Card
                title="Add pack source"
                description="Add a Git repository URL or GitHub owner/repo shorthand."
              >
                <Stack gap="sm">
                  <Input
                    label="Pack Git URL"
                    placeholder="https://github.com/jayleaton/agent-pack.git"
                    value={read(newPackUrl)}
                    disabled={currentBusy === 'add-pack'}
                    onChange={(value) => set(newPackUrl, value)}
                    onSubmit={() => void addPackSource()}
                  />
                  <Row gap="xs">
                    <Button
                      variant="solid"
                      icon="add"
                      disabled={currentBusy === 'add-pack' || !read(newPackUrl).trim()}
                      onPress={() => void addPackSource()}
                    >
                      {currentBusy === 'add-pack' ? 'Adding & syncing…' : 'Add & sync'}
                    </Button>
                  </Row>
                </Stack>
              </Card>

              <Separator />

              {data.packs.length === 0 ? (
                <EmptyState
                  title="No pack sources yet"
                  description="Add a pack Git URL above to load agents and skills."
                  icon="package"
                />
              ) : (
                <Stack gap="sm">
                  {data.packs.map((pack) => (
                    <Card key={pack.slug} title={pack.slug} description={pack.url}>
                      <Stack gap="xs">
                        <Row gap="xs" wrap>
                          <Badge
                            tone={
                              pack.status === 'ready'
                                ? 'success'
                                : pack.status === 'error'
                                  ? 'danger'
                                  : 'warning'
                            }
                          >
                            {pack.status}
                          </Badge>
                          <Badge tone="neutral">{pack.agentCount} agents</Badge>
                          <Badge tone="neutral">{pack.skillCount} skills</Badge>
                          {pack.hasLocalChanges ? (
                            <Badge tone="warning">local changes</Badge>
                          ) : null}
                        </Row>
                        {pack.error ? (
                          <Text tone="danger" size="xs">
                            {pack.error}
                          </Text>
                        ) : null}
                        <Row gap="xs">
                          <Button
                            variant="outline"
                            size="sm"
                            icon="refresh"
                            disabled={data.syncing || Boolean(currentBusy)}
                            onPress={() => void syncPacks()}
                          >
                            Sync
                          </Button>
                          <Button
                            variant="ghost"
                            tone="danger"
                            size="sm"
                            icon="delete"
                            disabled={Boolean(currentBusy)}
                            onPress={() => void removePackSource(pack.url, pack.slug)}
                          >
                            {currentBusy === `rm:${pack.slug}` ? 'Removing…' : 'Remove'}
                          </Button>
                        </Row>
                      </Stack>
                    </Card>
                  ))}
                </Stack>
              )}
            </Stack>
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
