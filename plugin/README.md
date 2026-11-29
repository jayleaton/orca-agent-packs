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

**Yes, with two important caveats:**
1. **Terminal mode vs. Chat UI (structured session) mode:** `agent.launch.before` (`applyAgentLaunchPluginHook` in `spawnPtyFromRuntimeController`) and `agent.prompt.before` (`runAgentPromptPluginHook` in `sendTerminalAgentPrompt`) fire on **terminal** worker launches. Orca's structured chat session path (`createStructuredWorkerSessionForWorktree` / `sendStructuredSessionTurn`) does not run plugin launch/prompt hooks. Keep **Settings → Chat UI** set to **Terminal** on hosts that use `agent-packs` with `worker-start`.
2. **SSH hosts vs. `--on <host>` paired Orca servers:**
   - **SSH hosts:** Both hooks fire on the **local desktop Orca** before Orca spawns the remote PTY or writes the prompt over SSH. Because `agent.launch.before` rewrites `command` to a POSIX shell step that clones/pulls the pack into `~/.orca-packs/<pack>` and installs skills on the execution host, SSH hosts work without installing the plugin remotely.
   - **`--on <host>` (federated paired Orca server):** `worker-start --on <host>` forwards to `orchestration.federationAttachStart` on the remote Orca server, which runs `startLocalWorker` there. Hooks therefore run in the **target server's** Orca plugin worker, so install and configure `agent-packs` on each paired Orca server you dispatch to.

## Pack Format

A pack is any Git repository with:

```text
<pack-repo>/
  agents/<slug>/agent.md   # YAML frontmatter + markdown instructions body
  skills/<skill>/SKILL.md  # Agent Skills format (+ optional references/, scripts/)
```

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
