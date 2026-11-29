# Agent Packs (`agent-packs`)

An Orca `trusted-worker` plugin (no npm package, no separate CLI, no build step) that loads portable named agents, instructions, Agent Skills, and MCP servers from Git repository packs and applies them on whichever host runs the agent.

## Design Findings (Verified on Orca 1.4.281)

### 1. Do plugin workers get full Node access (`fs`, `child_process`)?

**Yes.** A `trusted-worker` plugin runs out-of-process via Node's `child_process.fork` (`ELECTRON_RUN_AS_NODE=1` in Orca's `plugin-host-process.ts`) with full access to `node:fs`, `node:child_process`, `node:path`, and `node:os`.

Important runtime details:
- Orca filters the worker's environment (keeping `PATH`, `HOME`, `USER`, `SSH_AUTH_SOCK`, `GIT_TERMINAL_PROMPT=0`, etc. while withholding shell-rc tokens).
- The worker always runs on the Orca host (desktop or paired server), **never** on SSH/WSL targets. Therefore the worker syncs packs locally in the background (for fast in-memory metadata lookup inside the 2s hook timeout), while `agent.launch.before` emits a self-contained POSIX shell setup step that runs directly on the execution host.

### 2. Can a plugin register custom agent ids?

**No (as of Orca 1.4.281).** `TuiAgent` is a closed built-in union (`antigravity`, `claude`, `codex`, `opencode`, `opencode2`, etc.), `contributes.agentHarnesses` is reserved and must remain empty, and `orca orchestration worker-start --agent <id>` rejects unknown agent ids.

Because `--agent cody` cannot be registered natively yet, `agent-packs` ties a launch to a pack agent in two ways:
1. **Workspace / branch prefix matching (works with `worker-start`, CLI, SSH, and `--on <host>`):** Name the worktree or branch with the agent's slug prefix (e.g., `--name cody-fix-auth`, `doug-refactor`, `danny-ui`, `spark-local-eval`) and pass its harness in `--agent` (e.g., `--agent antigravity`, `--agent claude`, `--agent opencode`). The plugin tracks `workspace.create.before` and `workspace.create.after` in memory so brand-new worktrees match synchronously in 0ms inside `agent.launch.before`.
2. **Panel or command palette launch:** Click **Run \<agent\> here** in the **Agent Packs** right-sidebar panel, or run **Launch agent from pack…** from the command palette. The worker arms a one-shot launch intent for that workspace and harness, then calls `agent.launch`.

### 3. Do `agent.launch.before` and `agent.prompt.before` fire for orchestration `worker-start` launches, including `--on <host>` and SSH hosts?

**Yes in Terminal mode; in Chat UI (structured session) mode, workspace provisioning covers skills, instructions, and harness configs.**
1. **Terminal mode:** `agent.launch.before` (`applyAgentLaunchPluginHook` in `spawnPtyFromRuntimeController`) and `agent.prompt.before` (`runAgentPromptPluginHook` in `sendTerminalAgentPrompt`) fire on all terminal worker launches, rewriting CLI flags (`--model`, `--effort`, `--mcp-config`) and prepending `<agent-instructions>` to the first prompt.
2. **Chat UI (structured session) mode:** Orca's structured chat path (`createStructuredWorkerSessionForWorktree` / `sendStructuredSessionTurn`) does not run `agent.launch.before` or `agent.prompt.before`, and Orca exposes no plugin host API to override structured chat session model/effort. To make Chat UI mode work seamlessly, `agent-packs` provisions harness-native workspace files automatically on `workspace.create.after` / `workspace.created` (and on demand via **Apply pack agent to workspace (Chat UI)**), adding every generated path to `.git/info/exclude` so `git status` stays clean:
   - **Antigravity (`antigravity`):** `.agents/skills/<skill>`, `.agents/rules/agent-pack.md` (`trigger: always_on`), and `.agents/plugins/orca-pack/mcp_config.json` (when MCP servers are configured). *Chat UI limitation:* Antigravity (`agy acp`) reads model & effort from user/ACP session options rather than project files (`agentReadsProjectModelConfig('antigravity') === false` in Orca). Pass `--model <id> --effort <level>` to `orca orchestration worker-start` (which Orca applies over ACP even in Chat UI mode), or select them in Orca's Chat UI composer picker.
   - **Claude (`claude`):** `.agents/skills`, `.claude/skills`, `CLAUDE.local.md`, `.claude/settings.local.json` (`model`, `effortLevel`), and `.mcp.json` (only if untracked). *Note:* Orca's Chat UI passes its own saved effort preference when starting structured sessions (which overrides `effortLevel` in `settings.local.json`); pass `--model <id> --effort <level>` to `worker-start` or pick the effort in the Chat UI composer.
   - **Codex (`codex`):** `.agents/skills`, `AGENTS.override.md`, and `.codex/config.toml` (`model`, `model_reasoning_effort`, `mcp_servers`).
   - **OpenCode (`opencode` / `opencode2`):** `.agents/skills`, `.opencode/skills`, `.opencode/agent-pack-instructions.md`, and `.opencode/opencode.json` (`model`, `instructions`, `mcp`).
3. **SSH hosts vs. `--on <host>` paired Orca servers:**
   - **SSH hosts:** Both hooks fire on the **local desktop Orca** before Orca spawns the remote PTY or writes the prompt over SSH. Because `agent.launch.before` rewrites `command` to a POSIX shell step that clones/pulls the pack into `~/.orca-packs/<pack>` and installs skills on the execution host, SSH hosts work without installing the plugin remotely.
   - **`--on <host>` (federated paired Orca server):** `worker-start --on <host>` forwards to `orchestration.federationAttachStart` on the remote Orca server, which runs `startLocalWorker` there. Hooks therefore run in the **target server's** Orca plugin worker, so install and configure `agent-packs` on each paired Orca server you dispatch to.

## Pack Format

A pack is any Git repository with:

```text
<pack-repo>/
  agents/<slug>/agent.md   # YAML frontmatter + markdown instructions body
  bots/<slug>/bot.md       # YAML frontmatter + SOUL.md markdown body
  skills/<skill>/SKILL.md  # Agent Skills format (+ optional references/, scripts/)
```

### Bots (`bots/<slug>/bot.md`) & Orca Bot Storage
- Orca stores each bot in `~/.orca/bots/<folder>/` (`SOUL.md`, `MEMORY.md`, `memory/`, `AGENTS.md`, `CLAUDE.md`, `bot.json`) and registers its metadata in Orca's `profile-state.db`.
- **Orca limitation (`bots.create` is `ownerOnly`):** Orca 1.4.281 exposes no plugin host API to create a new bot record in `profile-state.db`, and `orca bot create` only supports `--offer` from inside a bot chat. New bots are created via **New bot** in Orca's Bots sidebar (owner action).
- Once a bot exists in Orca, `agent-packs` syncs it directly from `bots/<slug>/bot.md` via **Sync bot from pack** (updating `SOUL.md` with project scope, provisioning only its declared skills into `.agents/skills` and harness skill dirs, and writing harness model/effort config — while preserving `MEMORY.md` and Orca's `bot.json`).

### Management Panel & Sync Behavior
- Open **Agent Packs** from the right-sidebar activity bar (`bot` icon) or via the command palette (**Open Agent Packs**).
- Manage **Agents**, **Bots**, and **Packs** in place: create, edit, duplicate, toggle skills via checkboxes, edit MCP JSON / instructions / SOUL.md, and add or remove pack URLs with sync errors surfaced directly in the panel.
- Saving an agent or bot commits and pushes to the pack repository (or opens and squash-merges a PR via `gh` when the pack's default branch has a PR-only ruleset). When write access is unavailable or offline, edits are stored as local overrides under `~/.orca-packs/.overrides/<pack>/` with a visible **local changes** badge and a **Reset local override** action.

Supported `agent.md` frontmatter keys:

```yaml
---
name: "Cody"
description: "Code, research and computer use"
harness: antigravity          # Orca TuiAgent id: antigravity, claude, codex, opencode, ...
model: "gemini-4-neon"
effort: high                  # low | medium | high | xhigh | max
fallbacks:                    # optional fallback harnesses if primary CLI is absent
  - harness: claude
    model: claude-opus-5-5
    effort: medium
skills:
  - principle-prove-it-works
  - diagnose
mcp:                          # optional per-agent MCP servers
  docs:
    command: npx
    args: ["-y", "@example/docs-mcp"]
    env:
      DOCS_MODE: local
  remote:
    url: https://mcp.example.com/mcp
---

Agent instructions body prepended to the first prompt of the session.
```

### Format Notes & Refinements
- Skill directories are copied recursively (`cp -R`) so skills with bundled `references/` and `scripts/` subdirectories work intact.
- Before copying skills, `.agents/skills` (and `.claude/skills` for `claude`, `.opencode/skills` for `opencode`) are cleared so only that agent's declared skills are present in the worktree.
- Pack-managed paths (`.agents/skills`, harness skill dirs, and generated MCP/config files) are added to the worktree's `git info/exclude` so `git status` remains clean.
- For OpenCode v2 (`opencode`), which reads model and MCP configuration from `OPENCODE_CONFIG` rather than a root `--model` flag, the shell wrapper writes `.orca-pack-opencode.json` and launches with `OPENCODE_CONFIG="$PWD/.orca-pack-opencode.json" exec opencode ...`.
- **Cross-platform / Windows portability:** On macOS, Linux, SSH hosts, and WSL, `agent.launch.before` emits a pure POSIX `sh` setup command ending with `exec`. On Windows hosts (where Orca's default startup shell is PowerShell), the plugin automatically wraps the same POSIX setup step through Git Bash (`C:\Program Files\Git\bin\sh.exe -c '...'`, falling back to `sh` on `PATH`). Prefer HTTPS pack URLs (e.g. `https://github.com/jayleaton/agent-pack.git`) so private packs work on hosts where HTTPS git auth is configured without SSH keys.

## Settings

Configure pack URLs in **any** of three ways:
- **Agent Packs sidebar panel**: paste pack Git URLs (one per line) and click **Save & sync packs**.
- **Settings → Plugins → Agent Packs**:
  - **Pack Git URLs (`packUrls`)**: One Git URL per line (HTTPS, SSH, or `owner/repo` shorthand).
  - **Default pack agent (`defaultAgent`)**: Optional fallback slug for the **Launch agent from pack…** palette command.
- **Headless / file**: write `{"packUrls": "https://github.com/jayleaton/agent-pack.git"}` to `<Orca userData>/plugins-data/<pluginKey>/settings.json` (`~/Library/Application Support/Orca/plugins-data/<pluginKey>/settings.json` on macOS, `%APPDATA%\orca\plugins-data\<pluginKey>\settings.json` on Windows) and restart/reload the plugin.

## Install on Another Machine (macOS, Linux, Windows)

1. Prerequisites on the target Orca host:
   - Orca `>=1.4.248` running with **Plugins** enabled (`orca plugin system on`), **Orchestration** enabled, and **Settings → Chat UI** set to **Terminal** (required for `agent.launch.before` and `agent.prompt.before` on `worker-start`).
   - Git signed in for HTTPS access to private repos (e.g. `gh auth setup-git` or Git Credential Manager).
   - On Windows: Git for Windows installed (`C:\Program Files\Git\bin\sh.exe` or `sh` on `PATH`).
2. Clone this repo and install the `plugin/` folder:
   ```sh
   # macOS / Linux
   git clone https://github.com/jayleaton/orca-agent-packs.git ~/.orca-plugins/orca-agent-packs
   orca plugin system on
   orca plugin install ~/.orca-plugins/orca-agent-packs/plugin
   # Re-run the printed command with --approve <fingerprint>
   ```
   ```powershell
   # Windows (PowerShell)
   git clone https://github.com/jayleaton/orca-agent-packs.git "$env:USERPROFILE\.orca-plugins\orca-agent-packs"
   orca plugin system on
   orca plugin install "$env:USERPROFILE\.orca-plugins\orca-agent-packs\plugin"
   # Re-run the printed command with --approve <fingerprint>
   ```
   *(For live development reloads instead of a static install, use `orca plugin dev load <path>/plugin`.)*
3. Configure `packUrls` to `https://github.com/jayleaton/agent-pack.git` (via the **Agent Packs** panel, Settings, or `settings.json`) and verify:
   ```sh
   orca plugin list --json
   orca plugin logs local.agent-packs
   ```

## Validate & Test

```sh
orca plugin validate plugin/
orca plugin check plugin/
orca plugin test plugin/
```
