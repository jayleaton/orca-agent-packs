# orca-agent-packs

An Orca plugin that lets you define portable named agents (harness, model, effort, instructions, skills, and MCP servers) in shareable Git repositories ("packs") and run them in any Orca workspace on any host.

## Repository Layout

- `plugin/` — The `agent-packs` Orca `trusted-worker` plugin (zero build step; Orca transpiles TypeScript directly). See [plugin/README.md](plugin/README.md) for architecture details and design answers.
- `examples/pack/` — A minimal shareable example pack showing `agents/<name>/agent.md` and `skills/<skill>/SKILL.md`.

## Quick Start

1. Install Orca (`>=1.4.248`), enable **Plugins** (`orca plugin system on`), and enable **Orchestration** (Settings → Experimental → Orchestration) with **Terminal** mode (Settings → Chat UI → Terminal).
2. Load the plugin from a clone of this repo:
   ```sh
   orca plugin dev load plugin/
   # Re-run with the printed --approve <fingerprint> flag to grant capabilities
   ```
3. In **Settings → Plugins → Agent Packs**, add one or more pack Git URLs (one per line), e.g.:
   ```text
   https://github.com/jayleaton/agent-pack.git
   ```
4. Launch a pack agent:
   - From **Orchestration**: `orca orchestration worker-start --worktree new-child --repo <project> --name cody-task --agent antigravity --spec "..."`
   - From the **Agent Packs** sidebar panel: click **Run \<agent\> here**
   - From the **Command Palette**: run **Launch agent from pack…**
