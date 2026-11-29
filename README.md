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

## Chat UI vs Terminal Mode Notes

- **`AGENT_PACK_AGENT` / `AGENT_PACK_NAME` / `AGENT_PACK_REPO`:** Set for every harness in Terminal mode (via `agent.launch.before`), for Claude Code in Chat UI mode (via `.claude/settings.local.json` `env`), and for Codex in Chat UI mode (via `.codex/config.toml` `[shell_environment_policy.set]`). Antigravity and OpenCode do not read arbitrary shell env vars from workspace config files in Chat UI mode, so for those harnesses verify pack application via the plugin's per-workspace record.
- **Per-workspace real evidence (`.orca-pack-record.json` & `packs.workspaceRecords`):** Every provisioned or launched workspace writes a git-excluded `.orca-pack-record.json`, logs a single-line `[agent-packs:record] {...}` entry, and updates the plugin's `~/.orca-packs/.workspace-records.json` store (queryable via RPC `packs.workspaceRecords` and visible in the **Agent Packs** panel under **Recent provisioned workspaces**). For Claude workspaces, records live-observe `params.model` and `params.output_config.effort` from `~/.claude/projects/<encoded-cwd>/*.jsonl` rather than relying on model self-reports.
- **Robust sync & `gh`-less PR saves:** Pack sync automatically recovers from stranded `pack-edit/*` branches or diverged local commits by rescuing uncommitted/unpushed `agents/*/agent.md` and `bots/*/bot.md` edits into local overrides and resetting the clone cleanly to `origin/<defaultBranch>`. Panel edits to protected branches use `gh` when logged in and fall back to GitHub's REST API using `git credential fill` before falling back to local overrides.
- **Bot concurrency (`maxParallelWorkers`):** `bots/<slug>/bot.md` supports `maxParallelWorkers: <n>` (defaults to `15`), interpolated into `SOUL.md` via `{{maxParallelWorkers}}`.
