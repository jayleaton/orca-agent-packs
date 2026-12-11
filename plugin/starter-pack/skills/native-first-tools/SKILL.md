---
name: native-first-tools
description: "Tool routing: Orca computer use (`orca computer`) for desktop/GUI, Orca embedded browser (`orca tab`, `orca screenshot`, `orca exec`) for browser work, native image tools first; restrict fallbacks to models lacking them."
---

# Native-first tool routing

Check the current environment's native Orca and harness tools before desktop, browser, or image work.

- **Desktop / GUI computer use:** Use **Orca's built-in computer-use CLI** (`orca computer capabilities`, `list-apps`, `list-windows`, `get-app-state`, `wait`, `click`, `scroll`, `drag`, `type-text`, `press-key`, `hotkey`, `paste-text`, `set-value`) first across local and paired Orca hosts. Launch GUI work on the machine the GUI task is on. Never ask the user to fix third-party Accessibility fallbacks unless they explicitly chose them.
- **Browser work:** Use **Orca's embedded browser** (`orca tab create`, `orca tab list`, `orca tab current`, `orca tab switch`, `orca screenshot`, `orca exec --command "..."`) for collaborative page inspection and interaction. Use `playwright-cli` for explicit Playwright test/CLI workflows. Never invoke third-party storage/browser fallbacks just to inspect a browser.
- **Images:** Use the active harness's built-in image generation/editing tool when available (e.g., Codex `image_gen`, Antigravity `image-generator`). Deliver directly or save in the project—don't upload to external storage by default.
- **Restricted fallback:** Third-party computer-use or image-generation fallbacks are automatic ONLY for local models when `orca computer`, Orca's embedded browser, or native image tools are absent. Failed calls or cost do not unlock fallback.
