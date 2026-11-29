# orca-agent-packs

An Orca plugin that lets you define portable named agents (harness, model, effort, instructions, skills, and MCP servers) in shareable Git repositories ("packs") and run them in any Orca workspace on any host.

## Repository Layout

- `plugin/` — The `agent-packs` Orca `trusted-worker` plugin (zero build step; Orca transpiles TypeScript directly). See [plugin/README.md](plugin/README.md) for architecture details and design answers.
- `examples/pack/` — A minimal shareable example pack showing `agents/<name>/agent.md` and `skills/<skill>/SKILL.md`.

## Quick Start

1. Install Orca (`>=1.4.248`), enable **Plugins** (`orca plugin system on`), and enable **Orchestration** (Settings → Experimental → Orchestration) with **Terminal** mode (Settings → Chat UI → Terminal).
2. Clone this repo and install the plugin (macOS, Linux, or Windows):
   ```sh
   git clone https://github.com/jayleaton/orca-agent-packs.git ~/.orca-plugins/orca-agent-packs
   orca plugin install ~/.orca-plugins/orca-agent-packs/plugin
   # Re-run with the printed --approve <fingerprint> flag to grant capabilities
   ```
   *(Or use `orca plugin dev load plugin/` from a working clone for live reloads. See [plugin/README.md](plugin/README.md) for Windows PowerShell and headless setup steps.)*
3. Configure **Pack Git URLs** (in the **Agent Packs** sidebar panel or **Settings → Plugins → Agent Packs**), one per line:
   ```text
   https://github.com/jayleaton/agent-pack.git
   ```
4. Launch a pack agent:
   - From **Orchestration**: `orca orchestration worker-start --worktree new-child --repo <project> --name cody-task --agent antigravity --spec "..."`
   - From the **Agent Packs** sidebar panel: click **Run \<agent\> here**
   - From the **Command Palette**: run **Launch agent from pack…**

## Packs as Templates: Sharing, Installing & Updates

### How to share a pack
Create a Git repository with any combination of:
- `agents/<slug>/agent.md` — YAML frontmatter (`name`, `description`, `harness`, `model`, `effort`, `skills`, `mcp`) + markdown instructions body
- `bots/<slug>/bot.md` — YAML frontmatter (`name`, `harness`, `model`, `effort`, `maxParallelWorkers`, `skills`, `automations`) + `SOUL.md` body
- `skills/<slug>/SKILL.md` — Reusable skills referenced by agents and bots

Share the repository URL (or `owner/repo` shorthand). See `examples/pack/` for a starter template.

### How to install a pack & "Make it mine"
1. Open the **Agent Packs** sidebar panel → **Packs** tab and add the pack's Git URL.
2. Each pack has one of two roles:
   - **My pack** (a repo you can push to): the single source of truth synced across all of your devices. Every edit to an agent, bot, or skill commits and pushes straight to this repo (directly, or via PR + auto-merge on protected branches using `gh` or your GitHub git credential). If you are offline, the edit is queued as **pending sync** and retried automatically on the next sync or launch.
   - **Upstream template** (a read-only pack you can't push to): click **Make it mine** to create a private copy under your GitHub account, record the upstream URL in `.orca-pack.json`, and switch your devices to sync from your private copy.

### How multi-device sync & upstream updates work
- **Automatic sync across devices:** Every Orca host syncs your pack on plugin start, when the panel opens, before agent launches, and every 2 minutes in the background. The **Packs** tab displays each pack's last sync time and current commit SHA so you can confirm all devices match.
- **Upstream update policy (per pack, stored in `.orca-pack.json`):**
  - `notify` *(default)* — shows **"N upstream update(s) available"** with per-file diffs and **Accept** / **Skip** buttons.
  - `auto` — merges unpinned, non-conflicting upstream updates automatically on sync and pushes them to your pack.
  - `off` — ignores upstream changes.
- **Keep mine pins & conflict safety:** Pin any agent or bot (**Keep mine**) to exclude it from upstream merges. If both you and upstream modified the same file with a conflict, the plugin never overwrites your change — it highlights the conflict in the panel so you can explicitly choose **Keep mine** or **Use upstream**.

## Chat UI vs Terminal Mode Notes

- **`AGENT_PACK_AGENT` / `AGENT_PACK_NAME` / `AGENT_PACK_REPO`:** Set for every harness in Terminal mode (via `agent.launch.before`), for Claude Code in Chat UI mode (via `.claude/settings.local.json` `env`), and for Codex in Chat UI mode (via `.codex/config.toml` `[shell_environment_policy.set]`). Antigravity and OpenCode do not read arbitrary shell env vars from workspace config files in Chat UI mode, so for those harnesses verify pack application via the plugin's per-workspace record.
- **Per-workspace real evidence (`.orca-pack-record.json` & `packs.workspaceRecords`):** Every provisioned or launched workspace writes a git-excluded `.orca-pack-record.json`, logs a single-line `[agent-packs:record] {...}` entry, and updates the plugin's `~/.orca-packs/.workspace-records.json` store (queryable via RPC `packs.workspaceRecords` and visible in the **Agent Packs** panel under **Recent provisioned workspaces**). For Claude workspaces, records live-observe `params.model` and `params.output_config.effort` from `~/.claude/projects/<encoded-cwd>/*.jsonl` rather than relying on model self-reports.
- **Robust sync & `gh`-less PR saves:** Pack sync automatically recovers from stranded `pack-edit/*` branches or diverged local commits by rescuing uncommitted/unpushed `agents/*/agent.md` and `bots/*/bot.md` edits into local overrides and resetting the clone cleanly to `origin/<defaultBranch>`. Panel edits to protected branches use `gh` when logged in and fall back to GitHub's REST API using `git credential fill` before falling back to local overrides.
- **Bot concurrency (`maxParallelWorkers`):** `bots/<slug>/bot.md` supports `maxParallelWorkers: <n>` (defaults to `15`), interpolated into `SOUL.md` via `{{maxParallelWorkers}}`.
