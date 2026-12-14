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

## Execution record

A1 was built in one commit, `9195935`, on `session-archive-impl`, and is part of `macos-fixes-mac`. Decisions beyond the plan are in its commit message: only saved sessions can be archived; opening an archived session doesn't connect its host and hides the side panel; remote terminals are closed only on a connected host; <kbd>Ctrl/⌘</kbd>+<kbd>Shift</kbd>+<kbd>A</kbd> toggles.

### Platforms

Updated at the end of the final job ([`final-plan.md`](final-plan.md)).

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed | The user, on a real Mac, branch `macos-fixes-mac` (up to `c309653`): unit and browser tests and the packaged app's smoke tests (local, and remote hosts through the fake `ssh`); screenshot `review/archive-850x560-darwin.png`. |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`typecheck`, `test`, `test:browser`, `package`, `xvfb-run -a npm run test:app`). |
| Linux x64 (Ubuntu packaged smoke under qemu) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

### Results

| Criterion | Result | How |
| --- | --- | --- |
| A1.1 Archive and Unarchive, both kept after a relaunch | Passed | `tests/archive.spec.ts`; `session-store.test.cjs` (A1); packaged smoke (still archived after a relaunch, unarchive) |
| A1.2 Pi's session file, the cached transcript and the relay log unchanged | Passed | `local-server.test.cjs` (A1); packaged smoke, local (Pi's session file and cached transcript) and remote (relay log and cached transcript) |
| A1.3 A working session: Stop and archive after one confirmation; Cancel changes nothing | Passed | `tests/archive.spec.ts`; packaged smoke |
| A1.4 Undo within 8 seconds | Passed | `tests/archive.spec.ts` |
| A1.5 Sending unarchives, then runs the message | Passed | `tests/archive.spec.ts`; packaged smoke |
| A1.6 An archived remote "working" session doesn't reconnect at launch; unarchiving does | Passed | `hosts.test.cjs` (A1); remote packaged smoke |
| A1.7 Archiving closes the session's terminals (asking first), and the relay then goes idle | Passed | `tests/archive.spec.ts`; `remote-terminals.test.cjs` (A1); packaged smoke, local and remote |
| A1.8 Keyboard only, accessible names, 850×560 with 30 archived | Passed | `tests/archive.spec.ts` |

Not run: Linux x64, macOS x64 and a real macOS host (see Platforms). Archiving remote sessions was checked with the fake `ssh` only, not on a real host.
