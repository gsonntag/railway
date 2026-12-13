# Plan: archive sessions

**Status:** Implemented (A1). Decisions beyond the plan are listed in the commit message. Builds on [`host-setup-plan.md`](host-setup-plan.md) and the plans before it, and is queued after them.

## Objective

Let the user archive sessions they're done with, so the sidebar shows only the ones in use. Archiving hides a session from the list but keeps everything, and it can be undone.

## Decisions

Defaults chosen for this plan (change them before starting if needed):
- **Where:**
  - an **Archive** button on each session row, shown on hover and focus
  - the same action in the session's header
  - <kbd>⌘/Ctrl</kbd>+<kbd>⇧</kbd>+<kbd>A</kbd> for the selected session
- **What it does:**
  - The session moves to a collapsed **Archived (n)** section at the bottom of the session list.
  - Opening an archived session shows its transcript read-only, with an **Unarchive** button. Sending a message unarchives it first.
- **Archive keeps everything:** Railyard's cached transcript, Pi's own session file (so `pi --resume` still finds it) and, for remote sessions, the relay's log. Deleting is a separate feature and out of scope.
- **Working sessions:** the button reads **Stop and archive**, and asks once before stopping Pi.
- **Side panel terminals:**
  - Archiving closes the session's local terminals, asking first if any is still running.
  - It also closes its remote terminals, so they don't keep the relay alive.
- **Undo:** a toast after archiving with **Undo** for 8 seconds.
- **Selection:** when the archived session was selected, selection moves to the next session in the list.
- **Stored in Railyard's session cache:** an `archivedAt` field, per client, not in the relay. Auto-reconnect (R7) ignores archived sessions, so a remote session archived while marked "working" doesn't connect its host at launch.
- **Bulk:** the Archived section has **Unarchive all**. There's no multi-select in this plan.

## Goals and acceptance

### A1: Archive and unarchive

Add `archivedAt` to the session cache (an additive field, with no version bump; older entries are simply not archived), the IPC to set and clear it, and the sidebar and header UI.

**Acceptance**
1. Archive moves a session into **Archived (n)**, and Unarchive moves it back to its place by last activity. Both survive a relaunch.
2. Pi's session file, the cached transcript and a remote session's relay log are unchanged by archiving (hashed before and after).
3. Archiving a working session stops Pi after confirmation, then archives it. Cancelling changes nothing.
4. Undo within 8 seconds restores the session and its selection.
5. Sending a message to an archived session unarchives it and runs the message.
6. An archived remote session last seen "working" doesn't trigger auto-reconnect at launch. Unarchiving it does, if auto-reconnect is on for its host.
7. Archiving closes the session's terminals (asking first if one is running), and the relay can then shut down when idle.
8. The row button, header action and shortcut work with the keyboard alone and have accessible names. The layout is checked at 850×560 with 30 archived sessions.

**Verification:** unit tests for the cache field and the IPC, browser tests for the UI, and steps in `electron/smoke.mjs` (local: archive, relaunch, unarchive, send) and `electron/smoke-remote.mjs` (an archived remote "working" session and auto-reconnect). One commit, passing `typecheck`, `test`, `test:browser`, `package` and `test:app` (`xvfb-run -a` on Linux).
