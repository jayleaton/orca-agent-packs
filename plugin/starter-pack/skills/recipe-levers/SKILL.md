---
name: recipe-levers
description: "Roof-first rules and a lever-finding playbook for local-AI inference speed work (engines, kernels, quantization, spec decode, multi-GPU). Use for any recipe/engine/kernel speed work, roofline gaps, ABBA judgement, TP vs PP, spec decode, chunking, quant bpw, or before retrying an idea."
---

# Recipe levers

Load this before you build. Start with §0 (roof first), then use §§1–4 to find and judge the next lever. Keep your own project's lever ledger (wins, losses, dead ends, with sources) and read it before retrying an idea.
(m) = measured, (est.) = estimate. Gains are workload-specific and **not additive**. "exact" = token hashes equal to `main`/plain.

## 0. Roof first (read before anything else)
Goal: **reach the real hardware limits, starting from the best the field has already shown.** Target per cell = the higher of the measured hardware roof and the best public result on the same hardware class. Beating a competitor is never the finish line, and being behind one is never acceptable: any cell behind a public result outranks micro-tuning on other cells. Big, drastic changes first; fine-tune later.

**What "default" means (hillclimb rule):** a default is only the current best known starting point. If a lever, format, quant, drafter, or path that is not the prior default shows promise on a project, choose it for that project (solving any quality issue rather than ignoring it or falling back to a slower baseline), promote the fastest quality-verified configuration to that project's default, and record it in your lever ledger.

**You own the technical problem end-to-end.** A Captain structures parallel tracks and handles logistics—do not wait for it to scan the field, set roofs, approve designs, or pick implementations.

1. **Scan the field first (`FIELD.md`), then roof and gap (`GAP.md`).** Before writing code:
   - Search GitHub, Hugging Face (models, quants, drafters), open/merged upstream engine PRs (`llama.cpp`, `exllamav3`, `vLLM`, `SGLang`, `mlx-lm`, and your engine's upstream), and community reports for the model × hardware pair. Write `FIELD.md` (date, URL, hardware, engine, quant, prefill, plain decode, drafted decode + drafter, batch, license, reusable code/weights).
   - Write `GAP.md` in the recipe's research folder:
     - Measured roof per headline cell: prefill = FLOPs/token ÷ achieved TFLOPS; decode = bytes/token ÷ achieved GB/s (spec-decode cells: per accepted token). Typical cells: cold prefill at 8K/32K/128K, decode x1 and x16 for code and chat, plus drafted decode cells (the plain-decode roof does not cap drafted decode). Same box/clocks/power/T=0. If 128K does not fit, record the largest context that fits and treat fitting 128K (KV format, paging) as a lever.
     - Ours | best public (URL, date, claimed/measured) | best competitor we measured | roof | % of roof | ×best public. A public result above your computed roof means your roof model is wrong—fix it.
     - Per-kernel-family ms breakdown for ours and every competitor you can profile (nsys / rocprofv3 / Metal capture), each family's ms at roof, ranked by ms recoverable (GEMM, attention, recurrence, norms/quantisers, KV/RoPE, drafter, host/launch).
     - Target = the roof on every cell. Competitors are a floor; quality parity with `main` and zero regression vs `main` are hard limits.
2. **Leverage competitors, then go further.**
   - **Adopt before build:** where `FIELD.md` lists permissively licensed code or weights for your hardware (drafter, quant loader, kernel family), port or tear it down before writing that component from scratch.
   - Take the best idea from any competitor (tile shape, format, fusion, KV dtype, drafter, scheduling) as the starting point, licence permitting, then design past it toward roof.
   - Any family below ~60% of its roof gets a replacement design (new algorithm/tile, fusion, chunking, format), not a tweak. Prototype in a standalone cold, in-graph-shaped microbench at served row counts before wiring in.
   - **Velocity stop-rule:** a milestone closing <25% of the remaining gap on its target cell says so plainly and pivots to a bigger structural change (or an independent design review).
3. **Parallel by default—split by non-overlapping lever class, never wait on Captain.** One GPU is not a reason to serialise.
   - Run independent work concurrently on day 0: drafter/spec decode, weight format, KV/offload, adopt/port of public implementations, and big kernel families each get non-overlapping ownership, separate worktrees/branches, and separate build dirs. A decode recipe with no drafter owner on day 0 is mis-split.
   - Launch named pack workers for defined parallel sub-tasks (per `orca-agents`, e.g. `danny` for rapid iteration, `cody`/`doug` for general coding), reserving subagents for trivial lookups. Publish commits, receipts, and interface contracts to shared branches/paths and move to the next lever.
   - Share a GPU via `flock <gpu.lock>` with short holds (serialise **only** the GPU run, never coding/builds/research); announce long runs in a shared queue file. Never `killall` the engine on a shared box; kill only your PIDs.
   - **Stacked GPU runs far from roof:** fold every CPU-passing stream into the next queued GPU run instead of standalone single-lever runs. If the stacked run is clearly better, move forward on it; only if it is clearly worse (or fails a gate), bisect within the same follow-up run. Switch to isolated hill-climbing only near ~80–90% of the realistic ceiling.
4. **Architecture rules for recipe kits.** Performance and reusability win: zero hot-path cost (static dispatch, no per-token/per-layer indirect calls, load-time binding, CUDA/HIP graph capture intact); hand-written fast paths are visible, never forbidden. Keep hardware specs/ceilings in data files, model exacts and roofline in the model config. Profiles: `default` (fastest quality-verified config—never a slow fallback just because it is bit-exact) plus optional unshipped `beta`; passing levers graduate into `default`. Topology/modes are adapters bound at load, not env toggles.
5. **Two-tier gating, reporting, merge.**
   - Every milestone prints the headline cell table: ours, % of roof, best public, ×best public, change since last, next biggest family.
   - **Tier 1 (far from roof):** microbench vs roof + kernel tests + quick smoke + T=0 token-hash parity. Skip long soaks and noisy cross-host ABBAs during big structural work.
   - **Tier 2 (PR-ready or new default):** same-session ABBA medians with noise band on all headline cells, token-hash parity for lossless refactors **or** a KL/quality gate (e.g. KL ≤ 0.025 plus a task scorecard vs `main`) for format/quant/drafter changes, and a 30-min soak. Never quote projected numbers as results.
   - Follow the repo's merge rules (`github-git`); never propose a PR slower than `main` on any headline cell or worse on quality. Keep IPs, hostnames, and secrets out of repos and receipts.
6. **Then fine-tune** (families near roof, ~80%+): lever bisects, autotune, clocks/power, upstreaming. No standalone multi-hour PR for a lever whose headline ceiling is <3%: bundle or skip.

## 1. What bounds what
- **Decode** is usually bandwidth-bound: tok/s ≈ achieved GB/s ÷ bytes/token. Change bytes (bpw, KV dtype, draft acceptance, exchange shape) before kernels when within ~20% of roof.
- **Prefill** is usually compute-bound: FLOPs/token ÷ achieved TFLOPS. Activation quantisation, low-precision tensor cores, big row chunks, and fused attention matter most.
- **Small-SM / unified-memory boxes** are bandwidth- and launch-bound; **big-SM discrete GPUs** become launch/latency-bound at batch 1 (thousands of dependent launches per round). A compute lever that is null on one class may win on the other—re-measure per hardware class.
- **Multi-GPU:** TP pays when exchange bytes and latency are small relative to compute; PP (layer split) often wins prefill and small-active MoE but can lose one-stream decode. Measure both.

## 2. Lever classes to try (roughly cheapest first)
| lever | typically wins | watch out for |
|---|---|---|
| Copy/lookup drafts (context n-gram) | re-quote/code-edit workloads, big multiples | ~0 on fresh chat; stops paying at many streams |
| Model-native MTP / draft heads | decode x1 | acceptance collapses with depth; use confidence-priced depth, not static depth |
| Prompt-cache tiers (host RAM / NVMe) | repeat long-context TTFT | restore bandwidth (PCIe, WSL2) bounds the win |
| Env/config (chunk size, comm channels, P2P level, OS tuning) | minutes to try, often a few % | measure same-host ABBA; boot drift can exceed the gain |
| Weight format / bpw | decode bandwidth | must pass the KL/quality gate; fix numerics rather than retreat |
| KV dtype / paging | long context fit + decode | quality gate; fitting 128K is itself a lever |
| Kernel fusion / new tiles | families far below roof | design cold and in-graph at served rows, not L2-hot microbenches |
| Graph capture | host-gap-bound rounds | useless on GPU-bound rounds—check for host gaps first |

## 3. Common dead ends (don't retry without new evidence)
1. **Graph replay as a decode fix on a GPU-bound round.** Look at host gaps first; if there are none, graphs can't pay.
2. **Lossy verify / approximate acceptance / expert pruning / neuron masking.** Speed rises but tool-calling and multi-step tasks fall apart.
3. **More draft depth/width or forced static depth.** Usually slower; use confidence-priced depth.
4. **Kernels designed from L2-hot microbenchmarks.** They regress in the engine. Benchmark cold, in-graph, at served row counts.
5. **Exotic comm protocol defaults** (e.g. forcing a single NCCL protocol). Tune channel counts first.
6. **Ultra-low bpw to fit a big MoE on one box.** KL usually blows past the bar.
7. **Micro-fusion batches far from roof.** Many small fusions each under the 3% bar add up to little; go big first.
8. **Sequential milestone chains far from roof.** Split into parallel family lanes on day one.

## 4. How to find the next lever fast
1. **Pin the arm.** Use the recipe's own engine pin and patch series; check which code path the recipe actually loads.
2. **Compute the roof first.** If measured time is within 20% of the roof, change bytes, not kernels.
3. **Profile on the real server, per rank** (nsys / rocprofv3). Build a per-round waterfall: GPU busy vs idle per rank, achieved GB/s per kernel class, collective/sync count per round. Look for host gaps (launch-bound: graphs/fusion pay) and rank imbalance.
4. **Bound before building.** Ceiling = the kernel's share × the fraction removable. If it is below the 3% served bar, don't build it. Write the expected range down. While any family is far from roof, do the biggest recoverable ms first.
5. **Check your ledger and the dead ends.** Prefer env/config levers (minutes) over kernels (days).
6. **Hash gate first (lossless refactors).** Greedy token hashes plus seeded sampled tokens must equal `main`. Plant a control that must fail, and confirm the hash check is actually on. For format/quant/precision changes use the KL + scorecard gate.
7. **Run an ABBA gate.** Fresh server per arm, drop the page cache, hash the binaries, include a same-window control. Measure 1, 4, and 16 streams plus cold TTFT. The sign must hold every round; boot and host drift are often bigger than the lever.
8. **Soak only the winners.** 30-min soak plus memory-floor and thermal checks, then update the ledger row (including failures).
9. **Solve lossy levers, don't ignore them or retreat to slow baselines.** Put quality (KL + tool chains, not only MMLU) next to speed; root-cause and fix the numerics so the fast path passes the gate.
