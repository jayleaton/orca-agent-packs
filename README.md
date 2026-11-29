# orca-agent-packs

An Orca plugin that lets you define portable named agents, bot templates, skills, and MCP servers in shareable Git repositories or local folders ("packs") and run them in any Orca workspace on one machine or across paired hosts.

## Repository Layout

- `plugin/` — The `agent-packs` Orca `trusted-worker` plugin (zero build step; Orca transpiles TypeScript directly), including the bundled `plugin/starter-pack/`. See [plugin/README.md](plugin/README.md) for the full pack format specification and architecture notes.
- `examples/pack/` — A minimal shareable example pack showing `agents/<name>/agent.md` and `skills/<skill>/SKILL.md`.

## Quick Start

1. Install Orca (`>=1.4.248`) and enable **Plugins** (`orca plugin system on`). For orchestration workflows, enable **Orchestration** (Settings → Experimental → Orchestration).
2. Install the `plugin/` folder (macOS, Linux, or Windows):
   ```sh
   git clone <repo-url> ~/.orca-plugins/orca-agent-packs
   orca plugin install ~/.orca-plugins/orca-agent-packs/plugin
   # Re-run with the printed --approve <fingerprint> flag to grant capabilities
   ```
   *(Or use `orca plugin dev load plugin/` from a working clone for live reloads.)*
3. Open the **Agent Packs** sidebar panel:
   - You immediately get the bundled **Starter Pack** (`Pack Bot`, `Captain`, `Coder`, `Reviewer`, `Researcher`, and starter skills) using standard harness defaults.
   - Click **Set up Pack Bot** on the onboarding prompt (and confirm once in Orca's **New bot** dialog) so Pack Bot can commission and verify per-project Captain bots when you ask (e.g. *"Captain for my-repo"*).
4. Add your own packs in the **Packs** tab:
   - Paste any Git URL (GitHub, GitLab, Bitbucket, self-hosted; HTTPS or SSH, public or private via your git credentials) or any local folder path.
   - Or click **Create a new pack** to scaffold a valid local pack you can edit right away.
   - Use **Set as primary** to control priority. When two packs define the same agent or bot slug, the **Primary pack wins** (followed by pack list order).
5. Launch a pack agent:
   - From **Orchestration**: `orca orchestration worker-start --worktree new-child --repo <project> --name coder-task --agent claude --spec "..."`
   - From the **Agent Packs** sidebar panel: click **Run \<agent\> here** or **Apply (Chat)**
   - From the **Command Palette**: run **Launch agent from pack…**

## Pack Format

See [plugin/README.md](plugin/README.md#pack-format-specification) for the complete specification (`agents/<name>/agent.md`, `bots/<id>/bot.md`, `skills/<name>/SKILL.md`, `.orca-pack.json`), validation rules, multi-pack collision resolution, and upstream template sync (`Make it mine`, `notify`/`auto`/`off` policies, and `Keep mine` pins).

## Validate & Test

```sh
orca plugin validate plugin/
orca plugin check plugin/
orca plugin test plugin/
```
