# Railyard implementation plan

Approved plan **`plan-mxikykfj-55140ae4`** was originally titled **Relay: replace SwiftUI with a Cursor-inspired Mac workspace**. It superseded SwiftUI plan `plan-mxiknu0w-a6dd97cb`. This export records the approved scope, subsequent decisions, and verification. The product was renamed **Railyard** after the first Mac build.

## Desired end behavior

Replace the SwiftUI prototype with a dark-first React and TypeScript desktop workspace for chatting with independent agents across multiple machines. Use Cursor as the reference for sidebar density and Google Antigravity for a chat-first workspace. Review a populated remote conversation and a fresh Local session in the browser before packaging the same frontend as a local macOS app with Electron.

## Approved goals and verification

### G1 — Retire Swift and scaffold the browser preview · Complete

Remove `Package.swift`, `Sources/Relay/`, `Tests/RelayTests/`, `scripts/build-app.sh`, and generated `.build/`. Replace Swift-specific documentation and use one React, TypeScript, and Vite frontend with repeatable install, preview, type-check, test, and build commands.

**Verified:** The listed paths and Swift launch instructions were removed. The lockfile installed with `npm ci`; Vite served the preview; type-check and production build passed.

### G2 — Build the chat-first window · Complete

Use a compact, resizable Runner → Folder → Session sidebar with **New Session** at the top. Keep the header compact with machine and primary folder, and edit folders in a popover. Align the bounded transcript and anchored multiline composer; put Model, Effort, a disabled Permission placeholder, and Send in the footer. Open on readable seeded remote conversation and simulated activity; give a fresh Local session an intentional empty state. No full-width settings form, large header, full-width message cards, editor, dashboard, or inspector.

**Verified:** Reviewed both states at 1280 × 800 and the supported minimum content size of 850 × 560. Browser checks covered pointer and keyboard resizing, focus, full paths, composer alignment and reachability, and no page-wide horizontal scrolling.

### G3 — Implement and test mock sessions · Complete

Start new sessions on Local. Bind the runner on the first nonblank send; before then, changing machines clears explicit folders and unsubmitted path entry but preserves the chat draft. Keep typed folder editing available after send. Group each session exactly once by runner ID and first explicit full path, falling back to `~/` on that machine. Removing a primary path promotes the next or restores the fallback without losing selection, transcript, or draft. Keep drafts, transcript, activity, and Model/Effort settings per session. Snapshot settings per accepted send. Route deterministic simulated replies to the originating session even when selection changes. Permission has no choices or behavior and does not block sending.

**Approved follow-ups:** Enter sends or steers immediately. Steering does not interrupt active work; its reply waits for that work to finish. During active work, Tab alone queues a nonblank draft; Tab still navigates normally if there is nothing to queue. Command+Enter inserts a newline. Queued messages are sent one at a time in the displayed order. Each has an arrow to steer now, a pencil to return it to an empty composer for editing without overwriting another draft, and up/down arrow controls to reorder it.

**Verified:** Four state tests and five Chromium tests passed, covering targeting, grouping and fallback, reply routing, focus return, per-send settings, keyboard shortcuts, editing and reordering the queue, and sequential dispatch after steering.

### G4 — Browser visual sign-off · Complete

Share both browser states at both supported sizes with a reproducible preview command. Stop before Electron work until the user expressly approves the design. Use charcoal surfaces with subtle dividers and selection; per review feedback, replace the original blue/mint accent with neutral gray.

**Verified:** [Review screenshots and preview instructions](../README.md#run-the-browser-preview) were shared, including a queue-controls screenshot. The user replied “looks good” to the updated preview before Electron work began.

### G5 — Package a local Mac app · Complete

Use a thin, single-window Electron wrapper with sandboxing and context isolation enabled, Node integration disabled, and no preload or IPC bridge. Load only bundled application content. Package a local `.app` with Electron Forge and document how to preview, test, package, and launch. Signed distribution is out of scope.

**Verified:** `npm ci`, type-check, state and browser tests, production build, and Apple Silicon packaging passed. The packaged smoke test launched with the preview server stopped, confirmed bundled-only assets and renderer isolation, checked both content sizes and minimum-size clamping, and exercised the keyboard and queue workflow. After the rename, packaging and smoke tests passed again for `Railyard.app`. The local bundle was copied to `/Applications/Railyard.app` at the user’s request.

## Constraints and design risks

- The milestone uses in-memory fixtures for Local and example remote machines. No real Pi integration, runners, workspace access, permission enforcement, live models, master agent, persistence, migration, or file sync.
- Similar folder names and long paths can be ambiguous. Keep labels compact, expose full paths by hover and keyboard focus, and group by runner ID and full path rather than label.
- Sessions can move between folder groups while open. Keep selection, transcript, and drafts keyed by session ID, and reveal the selected session’s new location.
- Keep the wrapper minimal and avoid privileges the prototype does not need.

## References

- [Cursor Agents Window](https://cursor.com/docs/agent/agents-window)
- [Google Antigravity Agent overview](https://antigravity.google/docs/agent/)
- [Vite Getting Started](https://vite.dev/guide/)
- [Electron Forge build lifecycle](https://www.electronforge.io/core-concepts/build-lifecycle)
- [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security/)
