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

- **`AGENT_PACK_AGENT` / `AGENT_PACK_NAME` / `AGENT_PACK_REPO`:** Set for every harness in Terminal mode (via `agent.launch.before`) and for Claude Code in Chat UI mode (via `.claude/settings.local.json` `env`). Antigravity, Codex, and OpenCode do not read arbitrary environment variables from workspace config files in Chat UI mode, so those env vars are terminal-mode only on those harnesses.
- **Claude effort in Chat UI mode:** Passing `--effort <level>` to `orca orchestration worker-start` (and/or writing `effortLevel` in `.claude/settings.local.json`) sets the real Anthropic API `output_config.effort` on every request; verify against the session JSONL `api-request` entry rather than relying on the model's self-report.
- **Bot concurrency (`maxParallelWorkers`):** `bots/<slug>/bot.md` supports `maxParallelWorkers: <n>` (defaults to `15`), interpolated into `SOUL.md` via `{{maxParallelWorkers}}`.
