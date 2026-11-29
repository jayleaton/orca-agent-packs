import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { PackAgentSummary, PacksSnapshot } from './protocol'

const EMPTY_SNAPSHOT: PacksSnapshot = {
  packUrlsText: '',
  packs: [],
  agents: [],
  syncing: false,
  selectedAgentSlug: null,
  activeWorkspace: null
}

const snapshot = atom<PacksSnapshot>('packs-snapshot', EMPTY_SNAPSHOT)
const loading = atom(true)
const packUrlsDraft = atom('pack-urls-draft', '')
const filterText = atom('filter', '')
const launchPrompt = atom('launch-prompt', '')
const busySlug = atom<string | null>(null)
const savingUrls = atom(false)
const notice = atom<{ tone: 'success' | 'danger' | 'neutral'; text: string } | null>(null)

async function loadState(): Promise<void> {
  try {
    const next = await plugin.request('packs.state')
    set(snapshot, next)
    set(packUrlsDraft, next.packUrlsText)
    set(notice, null)
  } catch (error) {
    set(notice, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(loading, false)
  }
}

async function savePackUrls(): Promise<void> {
  set(savingUrls, true)
  set(notice, null)
  try {
    const next = await plugin.request('packs.setPackUrls', { packUrls: read(packUrlsDraft) })
    set(snapshot, next)
    set(packUrlsDraft, next.packUrlsText)
    set(notice, {
      tone: 'success',
      text: `Saved & synced ${next.packs.length} pack(s), ${next.agents.length} agent(s).`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(savingUrls, false)
  }
}

async function syncPacks(): Promise<void> {
  set(notice, null)
  try {
    const next = await plugin.request('packs.sync')
    set(snapshot, next)
    set(notice, {
      tone: 'success',
      text: `Synced ${next.packs.length} pack(s), ${next.agents.length} agent(s).`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  }
}

async function selectAgent(slug: string | null): Promise<void> {
  try {
    const res = await plugin.request('packs.select', { slug })
    set(snapshot, { ...read(snapshot), selectedAgentSlug: res.selectedAgentSlug })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  }
}

async function runAgentHere(agent: PackAgentSummary): Promise<void> {
  set(busySlug, agent.slug)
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
      text: `Started ${agent.name} (${agent.harness}) in this workspace.`
    })
  } catch (error) {
    set(notice, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busySlug, null)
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

function AgentCard({
  agent,
  selected,
  running,
  hasWorkspace
}: {
  agent: PackAgentSummary
  selected: boolean
  running: boolean
  hasWorkspace: boolean
}) {
  const metaItems = [
    { label: 'Harness', value: agent.harness, code: true },
    ...(agent.model ? [{ label: 'Model', value: agent.model, code: true }] : []),
    ...(agent.effort ? [{ label: 'Effort', value: agent.effort, code: true }] : []),
    { label: 'Pack', value: agent.packSlug, code: true },
    ...(agent.fallbacks.length > 0
      ? [
          {
            label: 'Fallbacks',
            value: agent.fallbacks
              .map((f) => (f.model ? `${f.harness}:${f.model}` : f.harness))
              .join(', '),
            code: true
          }
        ]
      : []),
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
          {selected ? <Badge tone="success">Palette default</Badge> : null}
        </Row>

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="play"
            disabled={!hasWorkspace || running}
            onPress={() => void runAgentHere(agent)}
          >
            {running ? `Starting ${agent.name}…` : `Run ${agent.name} here`}
          </Button>
          <Button
            variant="ghost"
            icon="check"
            onPress={() => void selectAgent(selected ? null : agent.slug)}
          >
            {selected ? 'Clear selection' : 'Select for palette'}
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
  const query = read(filterText).trim().toLowerCase()
  const activeNotice = read(notice)
  const currentBusy = read(busySlug)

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
          <IconButton
            icon="refresh"
            label="Sync packs"
            disabled={data.syncing}
            onPress={() => void syncPacks()}
          />
        </Row>
      </Row>

      {activeNotice ? (
        <Callout tone={activeNotice.tone} title={activeNotice.tone === 'danger' ? 'Error' : 'Status'}>
          <Text size="sm">{activeNotice.text}</Text>
        </Callout>
      ) : null}

      {data.activeWorkspace ? (
        <Callout
          tone={data.activeWorkspace.matchedAgentSlug ? 'success' : 'neutral'}
          title={`Workspace: ${data.activeWorkspace.name}`}
          icon="branch"
        >
          <Text size="xs">
            {data.activeWorkspace.matchedAgentSlug
              ? `Auto-matches pack agent "${data.activeWorkspace.matchedAgentSlug}" on launch.`
              : 'Name a worktree <agent>-* (for example cody-fix) to auto-apply on worker-start, or run one below.'}
          </Text>
        </Callout>
      ) : (
        <Callout tone="neutral" title="No active workspace" icon="folder">
          <Text size="xs">Focus a workspace to run an agent from this panel.</Text>
        </Callout>
      )}

      {isLoading ? (
        <Row gap="xs" align="center">
          <Spinner label="Loading packs" />
          <Text muted size="sm">
            Loading configured packs…
          </Text>
        </Row>
      ) : data.packs.length === 0 ? (
        <Stack gap="sm">
          <EmptyState
            title="No packs configured"
            description="Add one or more pack Git URLs below (or in Settings → Plugins → Agent Packs)."
            icon="package"
          />
          <Textarea
            label="Pack Git URLs"
            placeholder="https://github.com/jayleaton/agent-pack.git"
            rows={3}
            value={read(packUrlsDraft)}
            onChange={(value) => set(packUrlsDraft, value)}
          />
          <Row gap="xs">
            <Button
              variant="solid"
              icon="check"
              disabled={read(savingUrls)}
              onPress={() => void savePackUrls()}
            >
              {read(savingUrls) ? 'Saving & syncing…' : 'Save & sync packs'}
            </Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap="md">
          <Collapsible title={`Packs (${data.packs.length})`} defaultOpen={data.packs.some((p) => p.status === 'error')}>
            <Stack gap="xs">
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
                    </Row>
                    {pack.error ? (
                      <Text tone="danger" size="xs">
                        {pack.error}
                      </Text>
                    ) : null}
                  </Stack>
                </Card>
              ))}
            </Stack>
          </Collapsible>

          <Separator />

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
              description="Try another filter or sync your packs."
              icon="search"
            />
          ) : (
            <Stack gap="sm">
              {filteredAgents.map((agent) => (
                <AgentCard
                  key={`${agent.packSlug}:${agent.slug}`}
                  agent={agent}
                  selected={data.selectedAgentSlug === agent.slug}
                  running={currentBusy === agent.slug}
                  hasWorkspace={Boolean(data.activeWorkspace)}
                />
              ))}
            </Stack>
          )}

          <Text muted size="xs">
            Orchestration tip: <Code>orca orchestration worker-start --worktree new-child --name cody-task --agent antigravity --spec "..."</Code>
          </Text>
        </Stack>
      )}
    </Stack>
  )
}
