---
name: "verify-work"
description: "Verify every change directly against live output, tests, and diffs before reporting done."
---

# Verify Work

1. Run the project's actual test, lint, and build commands and inspect the real output.
2. Read the real files and `git diff` rather than assuming edits worked.
3. Verify live behavior end to end when possible; report any checks you could not run.
