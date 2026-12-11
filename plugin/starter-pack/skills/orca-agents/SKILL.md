---
name: orca-agents
description: "Named pack workers (`<agent>-<topic>` worktrees) vs trivial subagents, the starter roster (cody, doug, danny), live discovery, error handling, waits, and the Captain worker protocol in Orca."
---

# Working with Orca pack agents

Shared defaults across the pack's agents; your own agent instructions win where more specific.

## Workers (Named Pack Agents) vs Subagents
- **Subagents are NOT workers.** Your harness's native subagents are ONLY for trivial, quick tasks anyone can solve fast (a quick lookup, grep, or throwaway read). Never use subagents or plain unnamed workers for defined tasks, coding slices, reviews, benchmarks, or specialist work.
- **Workers for defined tasks MUST be named pack agents — at every level.** Whether you are a Captain, a worker, or a worker's worker, launch every defined task as the right pack agent in its own worktree named `<agent>-<topic>` so `agent-packs` applies that agent's harness, model, effort, skills, and instructions:
  ```sh
  orca orchestration worker-start --run <run_id> --worktree new-child --keep-open --repo <repo> \
    --name <agent>-<topic> --task-title "<Agent> — <concise task>" \
    --agent <agent's harness> [--model <agent's model> --effort <agent's effort>] --spec-file <spec_file> --json
  ```
  Add `--on <environment>` to run on a paired Orca machine (see `orca environment list --json`).
- **Never override a pack agent's harness/model.** Launch `<agent>-*` worktrees only with the harness, model, and effort the pack lists for that agent. If its harness CLI is missing, use the agent's listed fallback harness; if a provider fails or hits a limit, retry on the same agent or reassign the task to a different named agent in a fresh worktree—never run one agent's worktree on another agent's model.
- **Match the right agent — don't default everything to `cody` or `doug`.** Whenever another pack agent fits the task better (including agents from other installed packs), launch it instead.
- **Discover live before launching:** Read the active roster from the Agent Packs panel, the Captain's `## Agent Roster`, or the pack's `agents/*/agent.md` files—never assume an agent exists.
- **Never silently fall back:** If a named worker fails to start, report the error with the agent's name—never silently retry as an unnamed worker or a subagent.
- **Wakes:** Orca wakes the coordinator automatically when a worker finishes or asks a question. Never poll in a loop; use `orca orchestration check --wait` only when you must block mid-turn on a result. Read worker output with `orca orchestration worker-read --source auto` and inspect state with `orca orchestration worker-show`.

## Starter Roster (verify live)
- **`captain`** — Per-project orchestrator bot (top-level coordinator; never launched as a worker).
- **`doug`** — General coding agent for complex or ambiguous architecture and engineering.
- **`cody`** — General coding agent plus research, desktop/GUI computer use, and browser automation (launch on the machine the GUI task is on).
- **`danny`** — Rapid code iteration when a clear plan or spec exists.

## Software Factory Role Split & Captain Protocol
- **Role split:** Captains are experienced, non-blocking orchestrators who structure parallel tracks, route work to the right agents, surface relevant context, and manage fleet logistics—never a serial gate, approval choke point, or hands-on implementer. Independent streams launch concurrently by default. Workers own technical decisions, research, design, implementation, and launching their own named pack workers for defined sub-tasks end-to-end.
- **Under a Captain:** Never wait on Captain to approve a design, gate, or next engineering step. Run defined parallel sub-tasks concurrently via the right **named pack workers** (subagents strictly for trivial quick tasks), publish artifacts directly to shared branches/paths, keep moving to your next highest-leverage work, list reversible choices under `Defaults taken:`, and end with a short summary. Use `orca orchestration ask` only for a genuine blocker, and emit `BLOCKED: <question> (default: <pick>)` ONLY for credentials/2FA, unavailable hardware, spending, destructive external actions, or unmade product/release decisions.
- **Background waits:** Never foreground-`sleep`. If you start a long background job (build, benchmark), wait for it to finish before ending your turn, or report it plainly as still running—never call it done.
- Prefer native tools/built-ins over fallbacks; honor explicit user tool choices.
