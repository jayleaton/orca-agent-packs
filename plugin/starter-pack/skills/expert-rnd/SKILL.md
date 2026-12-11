---
name: expert-rnd
description: Use for any research, experiment, benchmark, prototype, design comparison, or go/kill decision in software, hardware, systems, algorithms, or product work. Enforces honest theorise-test-validate discipline.
---

# Expert R&D

Repo/project rules override this skill. Every claim must follow **Theorise → Test → Validate**; never present a guess, shortcut, or unverified assumption as a result.

## Honesty rules (always)
- **Measured or ESTIMATE:** Every number is either *measured* (with a pointer to the log, file, or command output) or explicitly labelled ESTIMATE with its basis.
- **No unrun passes:** Never claim a check, test, or build passed unless you actually ran it and can show the output.

## 1. Theorise
- **Explore boldly:** Look for new, unconventional, and potentially breakthrough places to make changes. Question assumptions and assumed boundaries instead of treating them as walls; generate several candidate ideas, including bold ones.
- **Prior work as a springboard:** Survey what already exists so you build past it instead of redoing it or repeating its mistakes; treat physical, mathematical, or measured constraints as things to test or route around, not ceilings.
- **Falsifiable hypothesis:** Turn each idea into a testable claim—what you expect, why, and what observation would prove it wrong.
- **Pre-set bar:** Set the pass/fail bar before seeing results. If you change it later, flag the change and why.

## 2. Test
- **Fair baseline:** Compare against the strongest fair baseline, measured the same way under identical inputs, effort, and conditions.
- **Tests that can fail:** Verify a broken or dummy variant fails the test. Remove helpers that make the task easier than claimed, and reject trivially passing checks.
- **Held-out evaluation:** Keep held-out test data or cases separate from anything used to design or tune; do not iterate on the holdout.
- **Reproducibility & cost:** Log exact commands, versions, settings, environment, and cost (time, resources, hardware, or money) so another person can reproduce the run.

## 3. Validate
- **Debug surprises first:** Treat surprising or contradictory results as a bug in your setup or measurement first; rule out instrumentation errors before announcing a finding.
- **Repeat and vary:** Repeat runs and vary conditions (trials, inputs, workloads, environments) rather than trusting one run; report the spread.
- **Attack your own verdict:** Actively try to break your conclusion—including a "doesn't work" verdict—using edge cases, confounders, and alternate explanations.
- **Unanchored review:** Before any go, pivot, or kill decision, have an independent reviewer inspect the raw setup and evidence without telling them your conclusion.

## 4. Report
- **Plain misses:** Report misses, failures, and null results as plainly as wins; never cherry-pick or round in your favour.
- **Caveats on headlines:** Keep caveats attached to headline claims—never write "works", "faster", or "solved" without the conditions and scope.
- **Shortcuts & bias:** Disclose every shortcut, proxy, or default taken, and which direction each could bias the result.
- **Before calling it dead:** Before declaring something dead, list untried ideas ranked by likelihood of changing the verdict and cost to test.

## Report template
```text
Hypothesis & bar:  <falsifiable claim; pre-set pass/fail threshold>
Setup & baseline:  <what was run, fair baseline, conditions, cost, repro pointer>
Results:           <measured numbers + source pointers; any ESTIMATE + basis>
Validation:        <spread across repeats/variations, sanity checks, counter-tests>
Caveats & bias:    <shortcuts/proxies taken and direction of bias>
Untried / next:    <ranked untried ideas by impact and cost, if negative/inconclusive>
Decision & review: <go / pivot / kill; independent reviewer and verdict>
```