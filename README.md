# orca-agent-packs

An Orca plugin that lets you define portable named agents, bot templates, skills, and MCP servers in shareable Git repositories or local folders ("packs") and run them in any Orca workspace on one machine or across paired hosts.

## Repository Layout

- `plugin/` — The `agent-packs` Orca `trusted-worker` plugin (zero build step; Orca transpiles TypeScript directly), including the bundled `plugin/starter-pack/`. See [plugin/README.md](plugin/README.md) for the full pack format specification and architecture notes.
- `examples/pack/` — A minimal shareable example pack showing `agents/<name>/agent.md` and `skills/<skill>/SKILL.md`.

## Quick Start

1. Install Orca (`>=1.4.248`) and enable **Plugins** (`orca plugin system on`). For orchestration workflows, enable **Orchestration** (Settings → Experimental → Orchestration).
2. Install the plugin (macOS, Linux, or Windows):
   ```sh
   orca plugin install jayleaton/orca-agent-packs
   # Re-run with the printed --approve <fingerprint> flag to grant capabilities
   ```
   This installs the latest tagged release (`vX.Y.Z`) as `jayleaton.agent-packs`.

   **Development / local folder install:**
   ```sh
   git clone https://github.com/jayleaton/orca-agent-packs.git ~/.orca-plugins/orca-agent-packs
   orca plugin dev load ~/.orca-plugins/orca-agent-packs/plugin   # live reloads while developing
   # Or install from the local folder directly (plugin key: local.agent-packs):
   orca plugin install ~/.orca-plugins/orca-agent-packs/plugin
   ```
3. Open the **Agent Packs** sidebar panel:
   - You immediately get the bundled **Starter Pack** (`Pack Bot`, `Captain`, `Cody`, `Doug`, `Danny`, and their skills) using portable harness defaults.
   - Click **Set up Pack Bot** on the onboarding prompt (and confirm once in Orca's **New bot** dialog) so Pack Bot can commission and verify per-project Captain bots when you ask (e.g. *"Captain for my-repo"*).
4. Add your own packs in the **Packs** tab:
   - Paste any Git URL (GitHub, GitLab, Bitbucket, self-hosted; HTTPS or SSH, public or private via your git credentials) or any local folder path.
   - Or click **Create a new pack** to scaffold a valid local pack you can edit right away.
   - Use **Set as primary** to control priority. When two packs define the same agent or bot slug, the **Primary pack wins** (followed by pack list order).
5. Launch a pack agent:
   - From **Orchestration**: `orca orchestration worker-start --worktree new-child --repo <project> --name doug-task --agent claude --spec "..."`
   - From the **Agent Packs** sidebar panel: pick an agent in the **Agents** tab, then **Run \<agent\>** or **Apply to workspace**
   - From the **Command Palette**: run **Launch agent from pack…**

## Pack Format

See [plugin/README.md](plugin/README.md#pack-format-specification) for the complete specification (`agents/<name>/agent.md`, `bots/<id>/bot.md`, `skills/<name>/SKILL.md`, `.orca-pack.json`), validation rules, multi-pack collision resolution, and upstream template sync (`Make it mine`, `notify`/`auto`/`off` policies, and `Keep mine` pins).

## Validate & Test

```sh
orca plugin validate plugin/
orca plugin check plugin/
orca plugin test plugin/
```

## Cutting a Release

`orca plugin install owner/repo` expects `orca-plugin.json` at the repository root, so releases are published from the `release` branch (`git subtree split --prefix=plugin`) and tagged `vX.Y.Z`:

```sh
git checkout main && git pull --ff-only origin main
node scripts/release.mjs 0.1.1
```

The script validates a clean `main` checkout, bumps `"version"` in `plugin/orca-plugin.json` (if not already bumped), runs `orca plugin validate plugin/`, splits `plugin/` onto `release`, creates the annotated tag `vX.Y.Z` on `release`, and pushes both to `origin`. Use `--dry-run` to preview or `--no-push` to keep the release local.
