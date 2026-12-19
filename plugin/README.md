# Agent Packs (`agent-packs`)

An Orca `trusted-worker` plugin (no build step, no separate CLI install) that loads portable named agents, bot templates, skills, and MCP servers from Git repositories or local folders and applies them on whichever host runs the agent.

## Install

```sh
orca plugin system on
orca plugin install jayleaton/orca-agent-packs
# Re-run with the printed --approve <fingerprint> flag to grant capabilities
```

For local development from a repository checkout:

```sh
orca plugin dev load ./plugin     # live reloads while developing
# Or install from the local folder (plugin key: local.agent-packs):
orca plugin install ./plugin
```

## Bundled Starter Pack & First-Run Onboarding

- **Zero-config starter pack:** A new installation with no configured packs automatically loads the bundled `starter-pack` (`plugin/starter-pack/`), containing:
  - **Bots:** `pack-bot` (**Pack Bot**) and `captain` (**Captain**)
  - **Agents:** `cody` (coding + research + computer/browser use), `doug` (complex/ambiguous engineering), and `danny` (rapid iteration on a clear plan), using portable harness defaults with fallbacks — no private models or hosts
  - **Skills:** the full skill set those agents use, adapted for Orca: `principle-prove-it-works`, `diagnose`, `improve-codebase-architecture`, `davit`, `github-git`, `native-first-tools`, `playwright-cli`, `new-pattern-project`, `typesafe-ai`, `expert-rnd`, `recipe-levers`, `agentic-harness-design`, and `orca-agents`
- **Pack Bot onboarding ("Set up Pack Bot?"):**
  - When Pack Bot is not installed yet (and the prompt has not been dismissed), the top of the **Agent Packs** panel displays **"Set up Pack Bot?"** with **Set up Pack Bot** and **Not now**.
  - Clicking **Not now** hides the prompt and leaves a **Set up Pack Bot** action in the **Bots** tab so you can return later. Once Pack Bot exists, the prompt never appears again and the **Bots** tab shows a compact **Pack Bot ready** row with Open and Re-sync.
- **Shortest real bot creation path on Orca 1.4.281:**
  - Plugins cannot call `bots.create` directly (it is owner-only), `commands.run` exposes no `bots.new` action, `orca://` only supports `orca://pair`, and `orca bot create --offer` / `orca bot import` only work from inside an existing bot chat (so they cannot bootstrap the first bot when 0 bots exist).
  - Therefore, clicking **Set up Pack Bot** arms an instant pending bot intent (`acceptAnyNewBot: true`, `greetOnSync: true`) and watches `~/.orca/bots`. The user performs **one confirmation** in Orca's **Bots → New bot** dialog. Immediately on creation, the plugin applies `bots/pack-bot/bot.md` (`SOUL.md`, skills, harness settings) and wakes Pack Bot via `orca orchestration send --from plugin:local.agent-packs --to bot:<id>` so Pack Bot greets the user ready to commission Captains.

## Pack Format Specification

A pack is any Git repository (GitHub, GitLab, Bitbucket, self-hosted; HTTPS or SSH, public or private using your configured Git credentials) or any local folder containing one or more of:

```text
<pack-root>/
  .orca-pack.json           # Optional pack metadata & sync policy
  agents/<name>/agent.md    # Named agent definition (YAML frontmatter + instructions body)
  bots/<id>/bot.md          # Bot template (YAML frontmatter + SOUL.md body)
  skills/<name>/SKILL.md    # Reusable skill directory (+ optional references/, scripts/)
```

### `.orca-pack.json`

Optional JSON object at the pack root:

```json
{
  "name": "My Team Pack",
  "version": "1.0.0",
  "upstreamUrl": "https://github.com/org/template-pack.git",
  "updatePolicy": "notify",
  "pinnedAgents": ["doug"],
  "pinnedBots": ["captain"],
  "botProjectLinks": {
    "captain-my-app": {
      "projectName": "my-app",
      "repoPath": "/path/to/my-app",
      "host": "my-host",
      "botName": "Captain (my-app)",
      "templateSlug": "captain"
    }
  }
}
```

- `updatePolicy`: `"notify"` (default), `"auto"`, or `"off"`.
- `pinnedAgents` / `pinnedBots`: arrays of slugs excluded from upstream merges.

### `agents/<name>/agent.md`

YAML frontmatter followed by Markdown instructions:

```yaml
---
name: "Doug"                  # Display name (defaults to folder name)
description: "General coding agent"
harness: claude               # Required. Orca harness id: claude, codex, antigravity, opencode, ...
model: "optional-model-id"    # Optional; omit to use harness default
effort: high                  # Optional: low | medium | high | xhigh | max
fallbacks:                    # Optional fallback harnesses if primary CLI is absent
  - harness: codex
skills:                       # Optional list of skill folder names from skills/
  - principle-prove-it-works
  - github-git
mcp:                          # Optional per-agent MCP servers
  docs:
    url: https://mcp.example.com/mcp
  local-tool:
    command: npx
    args: ["-y", "@example/tool-mcp"]
    env:
      MODE: local
---

Markdown instructions prepended to the first prompt (Terminal mode) or written to harness-native rules (Chat UI mode).
```

### `bots/<id>/bot.md`

YAML frontmatter followed by `SOUL.md` body:

```yaml
---
name: "Captain"
description: "Per-project coordinator"
harness: claude               # Defaults to claude
model: "optional-model-id"    # Optional; omit to use harness default
effort: medium                # Optional
maxParallelWorkers: 10        # Optional positive integer (defaults to 15)
skills:
  - principle-prove-it-works
automations:                  # Optional scheduled Orca automations
  - name: "Captain watchdog sweep"
    schedule: "0 */2 * * *"
    prompt: "Check active items and workers for {{project}}."
    enabled: true
---

SOUL.md body. Supports `{{project}}`, `{{repoPath}}`, `{{maxParallelWorkers}}`, and `{{agentRoster}}`.
```

### `skills/<name>/SKILL.md`

Standard Agent Skills directory containing a non-empty `SKILL.md` plus any sibling files (`references/`, `scripts/`), copied recursively into workspaces and bot homes.

### Validation on Add

When adding a Git URL or local folder in the **Packs** tab, the plugin validates the pack before saving it to settings:
- Directory must exist and contain at least one valid `agents/<name>/agent.md`, `bots/<id>/bot.md`, `skills/<name>/SKILL.md`, or `.orca-pack.json`.
- `.orca-pack.json` (if present) must be a valid JSON object with valid `updatePolicy` and string arrays for `pinnedAgents`/`pinnedBots`.
- Every `agents/<name>/agent.md` must declare a non-empty `harness` and valid `skills` list (no path traversal).
- Every `bots/<id>/bot.md` must have a positive integer `maxParallelWorkers` (if set) and valid automation entries (`name`, `schedule`, `prompt`).
- Every `skills/<name>/SKILL.md` must be non-empty.
- Invalid packs are rejected with clear error messages and are not saved to `packUrls`.

### Multi-Pack Priority & Deterministic Collision Rule

Packs are evaluated in **configured list order**, with the **Primary pack** at index 0:
1. If two or more packs define an agent (or bot) with the **same slug**, the **Primary pack wins** (and among non-primary packs, whichever pack appears earlier in the list wins).
2. Lower-priority packs' conflicting slugs are shadowed without modifying their files.
3. Click **Make primary** on any pack in the **Packs** tab to promote it to index 0; active overrides are shown inline.

## Creating & Editing Packs

- Click **Add pack → Create new** in the **Packs** tab to scaffold a valid local pack folder (with optional `git init` + initial commit) pre-populated with `pack-bot`, `captain`, `cody`, `doug`, `danny`, and their skills.
- **Existing bots stay current:** after every pack sync, each installed bot whose `SOUL.md` carries an `orca-agent-packs:bot=<slug>` tag is re-applied from its winning pack template (`SOUL.md`, skills, harness settings, automations) whenever the rendered template changed. `MEMORY.md`, `bot.json`, and the bot name are never touched; untagged bots are left alone.
- Edits to local folder packs save directly to disk (and commit automatically if the folder is a Git repo). Edits to writable Git packs commit and push (or open and squash-merge a PR on protected GitHub branches), queuing offline changes as pending sync.

## Optional Integrations & Multi-Host Support

- **Single-machine or multi-host:** Pack Bot, Captain, and Fleet work on a single machine with zero paired environments, and automatically include paired Orca environments when present (`orca environment list --json`).
- **Conditional `agy` shim:** If an Agent Storage launcher is installed on the host, the plugin provisions `~/.orca-packs/bin/agy` to route Antigravity through it. When Agent Storage is not present, the plugin does **not** create an `agy` shim and does **not** modify shell profiles or Windows `PATH`.

## Bot Backups & Takeover Across Paired Machines

No extra repository or service: Agent Packs uses the Orca machines you already paired (`orca environment list --json`).

- **Automatic backups:** every 10 minutes (and on **Back up now**), each pack-made bot (one whose `SOUL.md` carries the `orca-agent-packs:bot=` tag) is snapshotted and copied to every paired machine running Agent Packs. A snapshot holds `SOUL.md`, `MEMORY.md`, `memory/`, custom notes, `skills/`, open items (`orca bot item list`), recent chat digests (`orca bot chats`), automations, and the bot's own MCP tool list. It never includes Orca's `bot.json`/`AGENTS.md`/`CLAUDE.md`, harness folders, files that look like secrets, tool env values, or host-local `run_id=` lines.
- **Backups are passive:** a standby copy is only files under `~/.orca-packs/bot-backups/`; no bot, watchdog, or automation runs for it until you take it over.
- **Takeover:** on any machine open **Agent Packs → Bots → Bot backups & takeover**, pick the machine the bot should run on (this machine or any reachable paired machine with Agent Packs) and press **Take over**, or run `orca-pack-bot takeover --bot "<name>" [--on <paired machine>]` (Pack Bot can do it for you). Choosing another machine moves a running bot there and pauses this copy at once. If a bot with that name already exists there it is restored and woken at once; otherwise create a bot with that name in **Bots → New bot** and the backup restores automatically, re-registers its automations, writes `memory/takeover-<date>.md` (open items, chats, tools to re-add), and wakes the bot to resume.
- **No split brain:** every takeover bumps the bot's epoch. When the old machine is reachable again it learns the newer epoch, adds a standby note to its copy's `SOUL.md`, disables that copy's automations, and stops backing it up. Taking it back later is just another takeover.
- **Single machine:** with zero paired machines nothing is written and nothing runs.
- **Transport:** the sending machine opens a short-lived terminal on the paired machine and sends base64 envelopes with `orca terminal send`; the receiving Agent Packs `terminal.send` hook consumes them (they never reach the shell) and replies through the hook's deny reason. Bulk pulls from a paired machine come back through its `orca plugin logs`. Each paired machine needs this version of Agent Packs and at least one project or folder open in Orca.

## Worker Questions: 60-Second Owner Grace

When a worker started by one of this machine's bots asks a question (a `question` mail from `orca orchestration ask`, or Orca's "Worker is waiting on a prompt" escalation that a message can answer) and nobody answers it within 60 seconds, Agent Packs hands the owning bot the question with `orca orchestration send --to bot:<name> --type handoff`, once per question. The bot then picks the recommended or best reversible option, unblocks the worker, and notes the choice on its item. The owner is the bot whose `orca bot work list` holds the worker's dispatch or shares its Run. Standalone workers, bots in standby, permission prompts and prompts only a person at the terminal can answer are left alone; bots still leave credentials, spending, destructive or outward-facing actions and irreversible product calls for you.

## Design Notes (Verified on Orca 1.4.281)

- **Terminal mode:** `agent.launch.before` and `agent.prompt.before` rewrite CLI flags, install only the agent's declared skills, and prepend `<agent-instructions>` to the first prompt.
- **Chat UI mode:** `workspace.create.after` / `workspace.created` provision harness-native config files (`.agents/skills`, `.agents/rules/agent-pack.md`, `CLAUDE.local.md`, `.claude/settings.local.json`, `AGENTS.override.md`, `.codex/config.toml`, `.opencode/opencode.json`) and add them to `.git/info/exclude` so `git status` stays clean.
- **SSH vs. paired Orca servers:** SSH targets receive a self-contained POSIX setup command via `agent.launch.before`; paired Orca servers (`--on <host>`) run their own plugin worker, so install `agent-packs` on each paired server you dispatch to.

## Settings

Configure packs via the **Agent Packs** sidebar panel, **Settings → Plugins → Agent Packs**, or `<Orca userData>/plugins-data/<pluginKey>/settings.json`:
- **`packUrls`**: One Git URL or local folder path per line, ordered by priority (first is Primary). Leave empty to use the bundled Starter Pack.
- **`defaultAgent`**: Optional fallback agent slug for the **Launch agent from pack…** palette command.

## Validate & Test

```sh
orca plugin validate plugin/
orca plugin check plugin/
orca plugin test plugin/
```
