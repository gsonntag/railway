# Plan: a side panel with terminals and a diff

**Status:** Implemented. T1 to T7 are on branch `side-panel-impl`, based on `remote-hosts-integration`. See the [execution record](#execution-record).

## Objective

Add a panel on the right of the chat with tabs:
- **Terminals:** as many as the user opens, each starting in the session's project folder.
- **Diff:** one tab showing uncommitted changes, unpushed commits and the whole branch against `main`. From the Diff tab the user can commit everything, with a message they write or one the AI writes, and then push.

Both work wherever the session runs: on this computer, or on a remote host through the relay.

## Decisions

Made by the user:
- **Terminal and Diff work for remote sessions too**, running on the session's host. This **changes a rule** in [`remote-hosts-plan.md`](remote-hosts-plan.md): "the relay exposes no generic shell" becomes "the relay runs terminals and git only when the user asks for them in the panel" (see Security).
- **Terminal lifetime:**
  - A tab lives until the user closes it.
  - **Local** terminals also end when Railyard quits.
  - **Remote** terminals live in the relay. They keep running after Railyard quits or disconnects, and reattach with their recent output when the session is opened again, for as long as the relay keeps running.
- **AI commit messages come from a separate one-off Pi call**: Pi with no saved session and no tools, the session's model, and the diff as input. The chat is not touched. The message lands in the box, and the user can edit it before committing.
- **A commit always includes everything uncommitted**: tracked changes, deletions and untracked files, honoring `.gitignore`. There is no per-file or per-hunk staging.

Defaults chosen for this plan (change them before starting if needed):
- **The panel belongs to the session.** Each session has its own open tabs. Switching sessions switches the panel, and the other sessions' terminals keep running.
- **Opening the panel:**
  - Two toolbar buttons in the chat header, **Terminal** and **Diff**.
  - Shortcuts: <kbd>⌘/Ctrl</kbd>+<kbd>J</kbd> opens a new terminal tab, and <kbd>⌘/Ctrl</kbd>+<kbd>\\</kbd> shows or hides the panel.
- **Tabs:**
  - The tab bar has the **Diff** tab, always first and closable, then the terminal tabs ("Terminal 1", "Terminal 2"…, renamed by double-click), and a **+** button.
  - A terminal tab shows a dot when it has new output while not visible.
  - Closing a terminal tab whose process is still running asks for confirmation.
- **Size:**
  - The panel is resizable with a drag handle and remembers its width per window, defaulting to 45% of the chat area.
  - The chat keeps at least 420px and the panel at least 360px. When the window is too narrow for both (for example at 850×560 with the sidebar open), the panel opens over the chat as a full-height sheet with a close button. The composer stays reachable by closing it or pressing <kbd>Esc</kbd>.
- **The terminal shell** is the user's login shell (`$SHELL -l`, falling back to `/bin/sh`), started in the session's project folder, with `TERM=xterm-256color`.
- **Remote terminals keep the relay alive.** An open remote terminal counts as work, like a working Pi session, so the relay's idle shutdown waits for it. The host panel lists each host's open terminals so forgotten ones can be closed.
- **The base for "branch vs main"** is chosen in this order:
  1. the remote's default branch (`origin/HEAD`)
  2. `main`
  3. `master`

  The Diff tab shows which base it used and lets the user pick another branch. The choice is remembered per session.
- **Push:**
  - It sends the current branch to its upstream.
  - If there is no upstream, it pushes with `-u` to `origin`, using the same branch name.
  - It never forces, and never pushes a detached HEAD.
  - Git runs non-interactively (`GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS` unset). A push that needs a password fails with a message to set up credentials in a terminal, which the user can do in a terminal tab.
- **Refresh:** the Diff tab refreshes when it opens, when a Pi turn in that session settles, after a commit or push, when the window gets focus, and with a refresh button. There is no file watching in this plan.

## Scope

In scope: the panel, local and remote terminals, the Diff tab's three views, commit (everything) with a written or AI-written message, and push.

Out of scope:
- staging, discarding changes and other file actions
- branches, pull, merge, rebase and stash
- inline comments, and sending a diff to the chat
- split terminals, and other panel tabs
- Windows

## Architecture

```
renderer: panel (tabs) ─ xterm.js per terminal tab ─ Diff tab
   │  IPC, by session ID (or host ID for a host page's terminals, E2); no paths, no commands
main: PanelService
   ├─ local:  runner/terminal.cjs (node-pty) · runner/git.cjs (git via execFile, no shell)
   └─ remote: hosts.cjs → relay requests: terminal_open / input / resize / close / attach,
              git_status / git_diff / git_commit / git_push  (relay uses the same runner modules)
```

- Terminals and git are always resolved by **session ID**. Main (or the relay) looks up the session's project folder. The renderer never sends a path, a git command line or a shell command, only keystrokes for a terminal it opened.
- Terminal data goes main ⇄ renderer in batches (every 16 ms or 32 KiB), with flow control so a flood of output can't freeze the window.
- **Remote terminals:** the relay owns the PTY. It keeps a ring buffer of recent output (256 KiB) per terminal, and an `attach` replays that buffer before live output. A terminal's output is **never** written to `relay.log` or to the session event log.

## Goals and acceptance

### T1: The panel and its tabs

Add the right panel, the tab bar, resizing, per-session tab state, the toolbar buttons and the shortcuts, using placeholder tabs.

**Acceptance**
1. The toolbar buttons and shortcuts open, add and close tabs as described. The Diff tab is always first.
2. Each session has its own tabs. Switching sessions shows that session's tabs.
3. The panel can be resized within the 420px and 360px minimums, and the width is remembered after a relaunch.
4. At 850×560 the panel opens as a sheet over the chat, and <kbd>Esc</kbd> closes it. At 1280×800 it sits next to the chat. Both are checked with screenshots in `review/`.
5. Every tab, the + button and the close buttons work with the keyboard alone and have accessible names.

**Verification:** browser tests (Playwright), plus screenshots.

### T2: Local terminals

Add the dependencies:
- **node-pty** in main, rebuilt for Electron through Forge's native-module support. Add its files to the `forge.config.cjs` allowlist, which missed new files before.
- **xterm.js** (`@xterm/xterm` and its fit add-on) in the renderer.

**Acceptance**
1. A new terminal tab starts the login shell in the session's project folder: `pwd` prints that folder, and `$SHELL` is the user's shell.
2. Typing, Ctrl-C, colors, a full-screen program (`top` or `vi`, then quit it) and resizing all work, and `tput cols` follows the panel width.
3. Three tabs run independent shells. Closing a tab ends its process group, including children such as `sleep 1000 &`. Closing a busy tab asks first.
4. Quitting Railyard ends every local terminal process, with no orphans left (checked with `ps` after quit).
5. `yes | head -c 50000000` streams without freezing the window. The composer still accepts typing meanwhile.
6. Terminal input and output appear in no log and no Railyard file.

**Verification:** unit tests for the terminal service, and a packaged smoke step (`npm run test:app`) on macOS and Linux.

### T3: Git operations

Add `runner/git.cjs`, used by main and the relay. Every command runs `git` through `execFile` with fixed arguments: no shell, and nothing from the renderer except validated values (branch names checked with `git check-ref-format --branch`). The commit message is passed on stdin (`git commit -F -`).

Operations:
- **status:** branch, upstream, ahead/behind, the chosen base, and whether it is a git repository at all.
- **diff:**
  - `uncommitted`: the working tree and untracked files against `HEAD`.
  - `unpushed`: commits in `@{upstream}..HEAD`, or every commit not on the base when there is no upstream.
  - `branch`: the working tree against `merge-base(base, HEAD)`.

  Each returns files with status, additions, deletions and unified hunks. Binary files are marked, not shown. A file over 5,000 diff lines, or a response over 4 MiB, is cut short with a note.
- **commit:** `git add -A`, then `git commit -F -`. If nothing is uncommitted, it reports that.
- **push**, as described under Decisions.

**Acceptance**
1. With temporary repositories (a working clone plus a bare `origin`), every view matches `git` run by hand. That includes renames, deletions, untracked files, a binary file, an empty repository, a folder that is not a repository, a detached HEAD and a branch with no upstream.
2. A commit includes every change, untracked files included, and nothing ignored by `.gitignore`. The message is byte-for-byte what was entered, including quotes, `$()` and newlines.
3. Push sets the upstream when it is missing, never forces, and reports rejected (non-fast-forward), auth-needed and no-remote failures with their own messages. It never hangs on a password prompt.
4. A branch name like `--upload-pack=x` or `a..b` is rejected before git runs.

**Verification:** unit tests over temporary repositories.

### T4: The Diff tab

The Diff tab has three sections: **Uncommitted**, **Unpushed** and **Branch vs <base>**.
- Each section shows its file list (with change counts), and each file expands to a unified diff with line numbers.
- **Uncommitted** has a **Commit** button that opens the commit box, with two choices: **Write message** and **Let AI write it** (T5).
- **Commit** is disabled until the message is non-empty.
- After a commit, the Unpushed section shows a **Push** button. It reads "Push to origin/<branch>" or "Publish <branch> to origin" when there is no upstream.
- Errors from git are shown in the tab, never as raw stderr longer than a line or two.
- The tab says "Not a git repository" when that's the case.

**Acceptance**
1. With a change made by Pi in a session, the Uncommitted section shows it after the turn settles, with no manual refresh.
2. Commit with a typed message, then Push. Uncommitted becomes empty, Unpushed lists the commit and then empties after the push, and Branch vs main lists it.
3. A large diff (10,000 changed lines) renders without freezing, and the cut-short note appears.
4. Layout at 850×560 (sheet) and 1280×800 is checked with screenshots, and the tab works with the keyboard alone.

**Verification:** browser tests for the states, plus a packaged smoke step with a temporary repository and a bare origin.

### T5: AI-written commit messages

**Let AI write it** runs Pi once:
- like the catalog process: `--no-session`, no tools
- with the session's model and low thinking
- with the uncommitted diff, capped at 64 KiB with a note when cut, and a fixed instruction to write a conventional, imperative commit message: a subject of at most 72 characters, a blank line, and an optional body

The result fills the message box, editable. The user can cancel while it runs, and a failure leaves the box empty with a message.

**Acceptance**
1. With the fake Pi, the generated message appears in the box, and editing then committing uses the edited text.
2. The call creates no Pi session file and adds nothing to the chat transcript.
3. Cancel stops the Pi process.
4. A remote session's message is generated by Pi on that host, through the relay.

**Verification:** unit tests with the fake Pi (taught a commit-message reply), plus a smoke step.

### T6: Terminals and Diff on remote hosts

The relay gets these requests:
- **terminals:** `terminal_open | input | resize | close | attach | list`
- **git:** `git_status | git_diff | git_commit | git_push`
- **commit message:** `commit_message` (T5)

They are resolved by the session's recorded folder, like Pi sessions.

**Start with a short spike on the relay's PTY** and record the decision. The relay is a single JavaScript file with no native dependencies, so it can't simply load node-pty. Candidates:
- (a) node-pty's N-API prebuilt binaries for linux-x64, linux-arm64, darwin-x64 and darwin-arm64, uploaded with a checksum next to the relay (as R4 does)
- (b) the system `script` command as the PTY, with `stty` for resizes
- (c) anything better found

The decision must keep the install check-summed and support resizing.

**Acceptance**
1. A remote session's terminal starts in that session's folder on the host, and criteria 1, 2 and 5 of T2 pass on the host.
2. Quit Railyard with a remote terminal running `for i in $(seq 1000); do echo $i; sleep 1; done`, reopen the session a minute later, and the tab is back, showing recent output and still counting.
3. An open remote terminal keeps the relay from shutting down when idle. Closing the last one lets it shut down as before. The host panel lists the open terminals.
4. T3's criteria pass against a repository on the host, and push uses the host's own git credentials.
5. Neither terminal data nor diff content appears in `relay.log`, the session event log or Railyard's cache.
6. Two Railyard windows on the same remote terminal both see its output, and input from either reaches it.

**Verification:** unit tests with the fake ssh, the real-SSH container (Linux), and macOS as a host when one is reachable (record it as not run otherwise). Add a remote step to `electron/smoke-remote.mjs`.

### T7: Document it

Make the following updates:
- **README:** the panel, terminals (where they run and how long they live), the Diff tab, AI commit messages and what they send to the model, and push credentials.
- **`remote-hosts-plan.md` Security:** the changed rule.
- **This plan:** an execution record.

**Acceptance:** each item above is covered, and the execution record lists every criterion as passed, failed or not run with a reason.

## Suggested commits

One commit per goal, T1 to T7, each passing `npm run typecheck`, `npm test` and `npm run test:browser`. Run `npm run package && npm run test:app` (`xvfb-run -a` on Linux) before the T2, T4, T5 and T6 commits.

## Security

- **Same user, same reach:** a terminal is the user's own shell as the user, locally or on a host the user can already reach with `ssh`. Nothing becomes reachable that wasn't already. The relay still listens only on its 0600 Unix socket.
- **The renderer stays narrow:**
  - Terminals are reached by session ID, or by host ID for a terminal in the host's home folder (item E2, a host page's terminals). The folder is always resolved by main (this computer: `os.homedir()`) or by the relay (a remote host: the relay's own home), never sent by the renderer. git is reached by session ID only.
  - The renderer sends keystrokes to terminals it opened and fixed git actions, never paths, command lines or git arguments beyond validated branch names.
  - All IPC stays behind `assertWorkspaceFrame`.
- **No shell for git:** git runs through `execFile` with fixed arguments. The commit message goes on stdin, and branch names are validated.
- **Push is never forced**, and it never prompts for credentials.
- **Not logged:** terminal input and output, diffs and commit messages are never written to logs, the session event log or Railyard's cache. Only remote terminals' 256 KiB scrollback is kept, in the relay's memory.
- **AI commit messages send the diff to the session's model provider**, as the chat already does with files Pi reads. The README says so.
- **Pi's templates, skills and extensions (slash commands, item K3):** session workers now load Pi's prompt templates and skills (no `--no-prompt-templates` or `--no-skills`). A project's own (`.pi`, `.agents/skills`) load only under Pi's own trust rules: Railyard never passes `--approve` and never writes Pi's `trust.json`; in RPC mode Pi skips an unapproved folder's resources, and Railyard lists those by name only as "needs approval in Pi". Extensions stay off (`--no-extensions`) unless the user turns on "Load Pi extensions on <host>" (This computer: the app's `settings.json`; a remote host: `hosts.json`; set through IPC by host ID only); then workers and the model catalog load them. MCP stays off. The model catalog, commit messages and Test Pi keep every `--no-*` flag. Extension dialogs are cancelled at once. The window gets command names, one-line descriptions and sources, never paths.

## Risks

- **node-pty is a native module:** packaging must rebuild it for Electron on each platform, and the relay needs its own approach (T6 spike).
- **Very large repositories** can make `git status` and diffs slow. Every git call has a timeout (30 s) and reports it, and the views cap their size.
- **Forgotten remote terminals** keep a relay running indefinitely. The host panel's list of open terminals is the mitigation. An idle timeout for terminals is a possible follow-up.

## Execution record

Implemented on branch `side-panel-impl`, based on `remote-hosts-integration`, December 2026. One commit per goal, T1 to T6, then this documentation (T7).

### Platforms

Updated at the end of the final job ([`final-plan.md`](final-plan.md)).

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed up to `c309653` | The user, on a real Mac, branch `macos-fixes-mac` (up to `c309653`): unit and browser tests and the packaged app's smoke tests (local, and remote hosts through the fake `ssh`): T1 to T5, T2's local terminals with node-pty, and T6 with the fake `ssh`, where the relay ran on the Mac and found that BSD `script` can't run terminals (`5a124b2`). The final fixes (C1, C2, the A3 fixes, T6.6 in the packaged app) came later and were not run on a Mac |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`typecheck`, `test`, `test:browser`, `package`, `xvfb-run -a npm run test:app`), real `ssh` to `railyard-host3`, and real Pi 1.10.0 with Azure (*End-to-end check with real Pi*). |
| Linux x64 (Ubuntu packaged smoke under qemu) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

### Environment

- Client: Ubuntu 24.04.4 LTS arm64 (aarch64), Node 22.22.2, git 2.43.0.
- Electron 45.7.0, node-pty 1.1.0 (rebuilt for Electron with `@electron/rebuild` 4.2.1), `@xterm/xterm` 6.0.0 and `@xterm/addon-fit` 0.11.0.
- Packaged smoke tests: `npm run package`, then `xvfb-run -a npm run test:app`, with the fake Pi and, for remote hosts, the fake ssh.
- Local Pi: 1.10.0 (npm global). It was run once to check the flags of the commit-message call. Pi 1.9.1's package source was searched for the same flags. Tests never used the real `~/.pi`: they used temporary folders through `PI_CODING_AGENT_DIR`.
- Real-SSH host: `railyard-host3`, the Ubuntu 24.04.5 LTS aarch64 sshd container from [`remote-hosts-plan.md`](remote-hosts-plan.md), with Node 22.22.2, util-linux 2.39.3 and git 2.43.0 (installed in the container for this check). It ran the fake Pi, because real Pi there is not signed in.
- Git tests used temporary repositories with a bare `origin`, and a temporary `HOME` where needed. The real git configuration and `~/.ssh` were not changed.

### Results

| Criterion | Result | How |
| --- | --- | --- |
| T1.1 buttons and shortcuts open, add and close tabs; Diff first | Passed | Browser tests (`tests/side-panel.spec.ts`) |
| T1.2 each session has its own tabs | Passed | Browser tests |
| T1.3 resize within 420px and 360px; width kept after relaunch | Passed | Browser tests, by pointer and keyboard |
| T1.4 sheet at 850×560 that Esc closes; side by side at 1280×800 | Passed | Browser tests, screenshots `review/side-panel-850x560-linux.png` and `review/side-panel-1280x800-linux.png` (not committed, per repo convention) |
| T1.5 keyboard only, accessible names | Passed | Browser tests |
| T2.1 login shell in the session folder | Passed on Linux | Unit tests (`runner/terminal.test.cjs`); packaged smoke on Linux (`pwd`, login shell). Also passed on the user's Mac (unit tests and packaged smoke, up to `c309653`) |
| T2.2 typing, Ctrl-C, colors, full-screen program, resize, `tput cols` | Passed on Linux, except `top` | Unit tests and packaged smoke on Linux: Ctrl-C, colors, `vi` and quit, `tput cols` following the panel width. **`top` was not run locally** (it was run on the host in T6.1). Also passed on the user's Mac (unit tests and packaged smoke, up to `c309653`) |
| T2.3 three independent shells; close ends the process group; busy close asks | Passed | Unit tests (`sleep 1000 &` ended with its group); browser tests and packaged smoke (busy close asks) |
| T2.4 quit ends every local terminal process | Passed on Linux | Packaged smoke: every shell and child PID gone after quit, checked with `ps`. Also passed on the user's Mac (unit tests and packaged smoke, up to `c309653`) |
| T2.5 a 50 MB flood without freezing; composer takes typing | Passed on Linux | Unit tests (flood paused and delivered complete); packaged smoke (`yes \| head -c 50000000`, the composer took typing within 5 s). Also passed on the user's Mac (unit tests and packaged smoke, up to `c309653`) |
| T2.6 terminal data in no log and no Railyard file | Passed | Unit test (the service logs nothing it carries); packaged smoke scanned the profile for a marker |
| T3.1 every view matches git by hand, including the edge cases | Passed | Unit tests over temporary repositories (`runner/git.test.cjs`): renames, deletions, untracked, binary, empty repository, not a repository, detached HEAD, no upstream |
| T3.2 commit includes everything but ignored files; message byte-for-byte | Passed | Unit tests (quotes, `$()`, newlines, `#` lines) |
| T3.3 push sets the upstream, never forces, own messages, never hangs | Passed | Unit tests: non-fast-forward rejected, an https remote asking for a password fails at once, no remote, unreachable remote, ssh in batch mode |
| T3.4 `--upload-pack=x` and `a..b` rejected before git runs | Passed | Unit tests (`runner/git.test.cjs`, `electron/git-handlers.test.cjs`) |
| T4.1 a Pi change shows after the turn settles | Passed | Browser tests; packaged smoke (fake Pi edits a file in a temporary repository) |
| T4.2 commit, push; sections update; Branch vs base lists it | Passed | Browser tests; packaged smoke (commit, publish to a bare origin, Branch vs `origin/main`) |
| T4.3 a 10,000-line diff renders without freezing, with the note | Passed | Browser tests; packaged smoke |
| T4.4 layout at 850×560 and 1280×800; keyboard only | Passed | Browser tests; screenshots `review/diff-850x560-linux.png`, `review/diff-1280x800-linux.png` and `review/diff-smoke-1280x800-linux.png` |
| T5.1 the message fills the box; the edited text is committed | Passed | Unit tests, browser tests and packaged smoke, with the fake Pi |
| T5.2 no Pi session file; nothing added to the chat | Passed | Unit tests (the fake Pi saves a session unless given `--no-session`; transcript and cache unchanged); packaged smoke (no `sessions` folder). Flags checked against real Pi 1.10.0 (run) and 1.9.1 (searched) |
| T5.3 cancel stops the Pi process | Passed | Unit tests (`runner/commit-message.test.cjs`, `electron/git-handlers.test.cjs`); browser tests |
| T5.4 a remote session's message comes from Pi on the host | Passed | Relay unit tests, browser tests and the real-SSH check, through the relay with the fake Pi. Real Pi on a host (2026-12-14, `tests/real-ssh/real-pi-e2e.cjs`): one `commit_message` call through the relay, `azure/gpt-6.2-sol`, first line "docs: shorten the README greeting" |
| T6.1 terminal in the session folder on the host; T2.1, T2.2 and T2.5 there | Passed | Fake ssh unit tests, packaged smoke and real SSH on `railyard-host3` (including `top`). See [T6 verification](#t6-verification) |
| T6.2 quit with a counter, reopen, tab back with recent output | Passed | Fake ssh, packaged smoke, and real SSH: 65 s closed, the tab came back with recent output and was still counting |
| T6.3 idle shutdown held while open; released after; host panel list | Passed | Fake ssh, packaged smoke and real SSH |
| T6.4 T3 criteria on the host; push with the host's credentials | Passed | Fake ssh, packaged smoke and real SSH (push over ssh with the host's own key) |
| T6.5 no terminal data or diff in `relay.log`, event log or cache | Passed | Fake ssh, packaged smoke and real SSH (marker scans) |
| T6.6 two windows on one terminal both see output and type | Passed | Unit tests, real SSH (two Railyard registries on one terminal) and packaged smoke. Railyard opens one window and has no single-instance lock, so the smoke runs two packaged instances at once, each with its own `--user-data-dir`, both clients of the same fake-ssh host's relay: A opens the session's terminal, B opens the session and reattaches it from `terminal_list`; text typed in either shows in both; closing it in A closes B's tab. That step found a bug, fixed: a closed terminal reached the other window as exit code 129 (the hung-up shell's own exit), so its tab stayed with "Exited with code 129". The relay now reports a terminal it closes as closed (no code, SIGHUP) to every client |
| T6 on a macOS host | Not run on a real macOS machine over sshd (none available) | The fake-ssh tests and remote smoke ran on the user's Mac, with the relay on macOS; that run found BSD `script` can't run the relay's terminals, fixed with node-pty's macOS module (`5a124b2`) |
| T7 README, `remote-hosts-plan.md` Security, this record | Passed | README "Side panel: terminals and the Diff tab"; the changed rule in `remote-hosts-plan.md` Security; this section. `npm run typecheck` passed after the docs change. `npm test` passed three times after one run with a single unidentified failure (see Open problems) |

### Deviations and decisions

**T1: the panel and its tabs**
- The **Terminal** button shows the active or most recent terminal tab, and opens one only if there is none. <kbd>⌘/Ctrl</kbd>+<kbd>J</kbd> and **+** always add one.
- Terminal numbers are never reused within a session.
- <kbd>⌘/Ctrl</kbd>+<kbd>\\</kbd> with no tabs opens the Diff tab. It starts no process.
- Closing the last tab hides the panel, and focus returns to the composer.
- In a tab, <kbd>Delete</kbd> closes it and <kbd>F2</kbd> renames it (as well as double-click).
- Close buttons sit beside their tabs inside the tablist. An accessibility checker may flag this.
- The width is kept in `localStorage` (`railyard.sidePanel.width`). All windows share it, so it is not strictly per window. Tabs are not kept across a relaunch.
- The sheet covers the chat area, not the sidebar, and makes the chat inert. Dialogs were moved out of `<main>` so they still work over it.
- When the chat area is under 640px wide, the Terminal and Diff buttons show icons only. Their accessible names stay.

**T2: local terminals**
- A session with no folder gets no terminal. Railyard never falls back to `HOME`.
- The CSP gains `style-src-elem 'self' 'unsafe-inline'`, because xterm.js adds `<style>` elements. `default-src 'none'` still blocks loading anything.
- Forge's `prePackage` hook rebuilds node-pty in place with `@electron/rebuild` (on macOS this needs the Xcode command line tools). The asar unpacks `node-pty/build/Release/*`. The allowlist covers only node-pty's runtime files.
- "Busy" means a foreground program other than the shell (from `ps` `tpgid`). If the check fails, the tab counts as busy.
- Closing sends SIGHUP to the shell's descendants, its process groups and anything on its terminal, then SIGKILL after 0.5 s. When the shell exits, its groups get SIGKILL.
- Terminals belong to their window. They close when the window is destroyed or reloaded. They survive a session switch and a hidden panel.
- <kbd>⌘/Ctrl</kbd>+<kbd>J</kbd>, <kbd>\\</kbd> and <kbd>N</kbd> stay app shortcuts inside a terminal, so on Linux they don't reach the shell. <kbd>Esc</kbd> goes to the terminal.

**T3: git operations**
- git runs detached, in its own process session with no terminal to prompt on. A timeout kills the whole group. A push still running at quit finishes on its own.
- `GIT_SSH_COMMAND='ssh -o BatchMode=yes'` is set only when the user has no `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand` of their own.
- Prompts are switched off: `GIT_ASKPASS` and `SSH_ASKPASS` removed, `-c core.askPass=`, `SSH_ASKPASS_REQUIRE=never`, `GCM_INTERACTIVE=never`, `GIT_EDITOR=true`. Also `GIT_OPTIONAL_LOCKS=0` and `LC_ALL=C`. Inherited `GIT_DIR`, `GIT_INDEX_FILE` and `GIT_TRACE*` are dropped.
- Commit uses `--cleanup=verbatim`, so the message is kept byte for byte, including `#` lines.
- Push uses an explicit refspec, `refs/heads/<branch>:<merge ref>`, so `push.default` and configured refspecs don't apply. It passes `--no-recurse-submodules`. An upstream of `.` counts as no remote.
- Untracked files appear in diffs through intent-to-add on a temporary copy of the index. The real index is untouched. Nested repositories are skipped.
- The base fallback is `origin/HEAD`, `main`, `origin/main`, `master`, `origin/master`. A chosen base that is missing gives `status.baseError` and the diff error `base_not_found`.
- Limits: the unpushed list stops at 500 commits, subjects at 300 characters, raw git output at 32 MiB.
- Extra error codes: `unreachable`, `remote_rejected`, `identity_missing`, `no_base`, `no_merge_base` and `no_commits`.

**T4: the Diff tab**
- The chosen base is kept in the renderer's `localStorage` (`railyard.diffBase.<sessionId>`), so it survives a relaunch. Commit drafts are kept in memory only.
- One commit or push runs at a time per folder. Another one gets "Another commit or push is running."
- A hidden Diff tab doesn't refresh. Showing it does. Refresh requests that overlap are merged.
- Errors show as one line that can be dismissed. Success notices clear after 5 s.
- Large diffs draw 1,000 lines at a time with "Show more". File lists show 300 rows at a time.
- `electron/session-folder.cjs` finds the session folder for both terminals and git.
- T1 left the session title overlapping "This computer" in the chat header at the widest panel (1280×800). T4 fixed it: the title now truncates.

**T5: AI-written commit messages**
- The instruction and the diff go to Pi on stdin, as an RPC `prompt`. Only a fixed system prompt is on the command line. Pi's arguments are `--mode rpc --no-session --no-tools --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --system-prompt`. All exist in Pi 1.9.1, and they were checked by running 1.10.0.
- Pi runs in an empty, owner-only temporary folder, so no project context files are read. The folder is deleted afterwards.
- The model is the session's saved model, checked against Pi's catalog and set through the RPC `set_model`. A session with no saved model is refused. Thinking is low, falling back to minimal, then off.
- "Conventional" was read as Conventional Commits.
- The prompt lists at most 200 file names. The diff is cut at 64 KiB on a line boundary. The reply is cleaned, the subject is cut to 72 characters at a word, and the whole message is capped at 16 KiB.
- The renderer makes the request ID, which main validates. One call per session, at most 8 at once, with a 120 s timeout. Cancel sends SIGTERM, then SIGKILL after 1 s. Quitting cancels them all.
- The box is read-only while Pi writes. **A failure leaves the box as it was**, not empty as the plan said, so a draft is never lost.

**T6: terminals and Diff on remote hosts**
- The PTY decision and the relay protocol additions are in [T6 PTY decision](#t6-pty-decision) and [T6 notes](#t6-notes-and-decisions-not-in-the-plan) below. In short: the system `script` with `stty`, protocol still 1 with `features: ['terminals', 'git']`, and the extra requests `terminal_ack`, `terminal_detach` and `terminal_busy`.
- A window that shows a remote terminal tab keeps its host connected.
- Shell output that arrived before the relay answered `terminal_open` was lost. It is now buffered (a bug found and fixed in T6).
- The real check used the fake Pi on the host, and git was installed in the container for it.

### T6 PTY decision

**Decision: (b), the system `script` command as the relay's PTY, with `stty` for resizes.** It is `scriptBackend()` in `runner/terminal.cjs`, used by `relay/terminals.cjs`. The relay stays one bundled JavaScript file with no native code, installed and checksummed exactly as before (R4): nothing new is uploaded.

**Revised for macOS hosts (found on a real Mac): node-pty's macOS prebuilds.** BSD `script` exits at once with "tcgetattr/ioctl: Operation not supported on socket" when its input is a pipe, as the relay's always is, so no terminal could start on a macOS host. node-pty 1.1.0 ships pure N-API prebuilds for darwin-arm64 and darwin-x64 (built for N-API 8; Railyard's minimum Node.js 22.13 has N-API 9). `npm run build:relay` copies node-pty's runtime JavaScript, its package.json and both macOS prebuilds (`pty.node`, `spawn-helper`) into `dist-relay/node-pty`, with their SHA-256s in `railyard-relay.json`; the pack's SHA-256 is part of the relay version (`electron/relay-pty.cjs`). A macOS host gets that pack uploaded next to the relay (`~/.railyard/relay/<version>/node-pty`), checked as a whole and file by file before the relay is switched to, with `spawn-helper` made executable. The relay there uses `nodePtyBackend({ modulePath })` (`relay/terminals.cjs` `relayTerminalBackend`). Linux hosts keep `script` and get no upload (node-pty has no Linux prebuilds).

How it works:
- Linux (util-linux, also busybox-compatible flags except `-e`): `script -qfec <bootstrap> /dev/null`. macOS/BSD: `script -q /dev/null /bin/sh -c <bootstrap>`. The arguments differ, so the backend picks them by platform.
- The bootstrap is a fixed `/bin/sh` string that runs `stty cols "$RAILYARD_PTY_COLS" rows "$RAILYARD_PTY_ROWS"` on the new PTY, unsets its variables and `exec`s the login shell (`$SHELL -l`). Sizes and the shell path travel in the environment, so nothing is ever built into a command line.
- `script` runs in its own process group (`detached`), so closing a terminal never signals the relay. The shell's PID and PTY device are found with `ps -A -o pid=,ppid=,tty=` (the child of `script` that has a terminal), and closing ends that process group as for local terminals.
- A resize runs `stty -F /dev/pts/N cols C rows R` (Linux) or `stty -f /dev/ttysN …` (macOS) on the device. The kernel sends SIGWINCH to the foreground process group, as a terminal emulator's resize does.
- Flow control: pausing the pipe from `script` stops it reading the PTY, so the shell blocks. That works the same as node-pty's `pause()`.

Options tried on `railyard-host3` (Ubuntu 24.04 aarch64, util-linux 2.39.3, Node 22.22, no python3):
- **(a) node-pty N-API binaries.** node-pty 1.1.0 ships prebuilds only for darwin-x64/arm64 and win32, with **none for Linux**. Railyard would have to build and sign `pty.node` for linux-x64 and linux-arm64 (and keep glibc/libstdc++ compatible), plus `spawn-helper` on macOS, and upload and checksum a native file per platform. A copy of this machine's arm64 `pty.node` did load on the container (`tput cols` gave 80, then 120 after `resize`), so it *works*. But it adds a per-platform build matrix and a native upload to the install for no gain in behaviour. Rejected.
- **(b) `script` + `stty`.** A spike script (`/tmp/ry-spike/script-pty.cjs`, not kept) on the container:
  - `pwd` was the cwd, `$SHELL` was `/bin/bash`, and the initial `tput cols`/`lines` was 80/24.
  - After `stty -F /dev/pts/0 cols 132 rows 40` a `trap … WINCH` fired, and `tput cols` followed (100 after a second resize).
  - Ctrl-C (`\x03`) stopped `sleep 100` (exit status 130).
  - `yes | head -c 50000000` arrived complete in 15 s. 0 bytes arrived during a 1 s `pause()`.
  - The exit code passed through (`exit 7`, then code 7).
  - Accepted.
- **(c) python3 `pty` module** is not on the test host (or on many minimal hosts). Perl's `IO::Pty` is not in core Perl. Not pursued.

Evidence after building it:
- `runner/terminal.test.cjs` ("script backend" tests): folder and login shell; resize reaching `tput` and SIGWINCH; Ctrl-C, colors, `vi` on the alternate screen; closing ends the shell, its children and `script`; exit codes; a 10 MB flood paused at the high-water mark and then delivered complete.
- `tests/real-ssh/side-panel-check.cjs` on the container: see below.
- **Limits:**
  - macOS hosts were **not run** at this point. Later, the fake-ssh tests on the user's Mac showed the BSD form can't work with the relay's piped input, so macOS hosts now use node-pty (the revision above). A real macOS host over sshd is still not run.
  - A host without `script`, `stty` or `ps` gets "Terminals need the script and stty commands on this host (util-linux on Linux)."
  - Busybox `script` lacks `-e`, so on such hosts the exit status would not pass through. This is untested.

### T6 notes and decisions not in the plan

- **Protocol:** it stays **1**. The new requests are additions: `terminal_open | attach | detach | input | resize | ack | busy | close | list`, `git_status | git_diff | git_branches | git_commit | git_push`, and `commit_message` and `commit_message_cancel`.
  - `hello` now returns `features: ['terminals', 'git']`. Railyard checks it before any panel request. An older relay, still running because it was busy when Railyard installed the new one, gets "The relay running on X is an older version without terminals or the Diff tab. It updates itself once nothing is running there: let Pi finish, then disconnect and reconnect X."
  - The relay version changes with every bundle (hash), so the normal install and upgrade flow installs it.
  - `terminal_ack`, `terminal_detach` and `terminal_busy` are additions the plan did not list. They carry flow control, a window letting go without closing, and the busy check before closing.
- **Idle and upgrades:** open terminals and running commit-message calls count as work. They hold idle shutdown, and also the "replace an idle relay with the new version" restart, so an upgrade waits until the last terminal is closed.
- **Flow control:** the relay pauses a PTY while any attached client is more than 256 KiB behind. With no client attached it runs freely into the ring buffer. Main forwards each window's acknowledgements, and the slowest window wins.
- **Ring buffer:** 256 Ki characters (UTF-16 units) per terminal, kept in the relay's memory only. When it is cut, the cut moves to the next line break within 4 KiB, so a replay rarely starts inside an escape sequence.
- **Limits:**
  - At most 32 terminals per relay.
  - `terminal_input` is limited to 64 Ki characters. Main splits a larger paste.
  - A remote commit message is limited to 100,000 characters (the line limit), against 1 MiB locally.
- **Reattach:** after a relaunch, opening a remote session (once its host is connected) lists its terminals and recreates a tab per terminal not already shown ("Terminal N"; renames are not kept). The panel opens on the first of them. When a host connection drops and comes back, main reattaches every terminal a window shows, and the window redraws from the replay.
- **Push on a host** runs with the relay daemon's environment. That has no `SSH_AUTH_SOCK`, because the daemon outlives the SSH session. Push therefore uses the host's own keys and credential helpers, not this computer's agent.
- **Errors** from a host's relay are shown as one sanitized line (at most 300 characters, control characters removed).

### T6 verification

| Criterion | Fake ssh / local relay (`npm test`) | Packaged smoke (`smoke-remote.mjs`) | Real SSH, `railyard-host3` (Linux aarch64) | Real macOS host over sshd |
|---|---|---|---|---|
| 1. Terminal in the session folder; T2 criteria 1, 2, 5 on the host | passed (`relay/side-panel.test.cjs` T6.1; `electron/remote-terminals.test.cjs` T6.1) | passed (`pwd`, `$HOME`, `tput cols`) | passed: pwd, `$SHELL` (login), Ctrl-C, colors, `top` and quit, resize 100→57×20, a 50 MB flood (all 25,000,000 lines, 10.8 s and 14.9 s in two runs), shell answering after | not run (none available) |
| 2. Quit with a counter, reopen, tab back with recent output, still counting | passed (replay ≤ 256 KiB, then live with no gap or repeat) | passed (quit, 5 s, relaunch, tab back, counted on) | passed (65 s closed: tick 3 at quit, replay up to tick 68 with 256 KiB, still counting) | not run |
| 3. Idle shutdown held while open, released after the last closes; host panel lists them | passed (T6.3, and a newer relay version does not replace one with a terminal open) | passed (host panel list, close via the tab, "No terminals are open") | passed (relay alive past a 5 s idle timeout for 65 s; listed; exited after the close) | not run |
| 4. T3 criteria against a repository on the host, push with the host's credentials | passed (status, diffs, commit byte-for-byte with `$()` and quotes, `.gitignore`, push with `-u`, non-fast-forward rejected, bad base rejected; AI message by Pi on the host, cancel) | passed (Diff shows the change; commit, then push to the bare origin) | passed (host git 2.43.0; push over ssh to the host itself with the host's own key; AI message via the relay with the fake Pi) | not run |
| 5. No terminal data, diff or message in relay.log, event log or cache | passed | passed (profile and relay folder scanned for markers) | passed | not run |
| 6. Two Railyard windows on one terminal, both see output, both type | passed (two relay clients; two windows in main; two registries) | passed later (A4, `c5346b0`: two packaged instances on one terminal) | passed (two Railyard registries on the same terminal) | not run |

### Review fixes

A reviewer subagent read the whole side-panel diff. It found no shell, path or git-argument injection, no ownership bypass and nothing logged. Its confirmed findings were fixed, each with a test that fails without the fix:

1. **Push to an upstream with another name** (fc9d930). A branch made with `git checkout -b my-feature origin/main` pushed onto `origin/main`, which plain `git push` refuses. Push now refuses with `upstream_mismatch`, and the Unpushed section shows why instead of a Push button.
2. **Nested repositories were hidden but committed** (f927dc3). They are now listed as "Repository" entries, committed as a link.
3. **A carriage return before `diff --git` cut a file's diff short** (9d053dc). The patch is now split only after a newline.
4. **A malformed git reply from a host could unmount the app** (acef1ee). Main checks each reply field by field, and each panel tab has an error boundary.
5. **Output from closed terminals piled up in the renderer** (f31dbba). Closed IDs are remembered and their output dropped; the early buffer is bounded; nothing is sent once closing starts.
6. **Emoji cut in two** in large remote pastes and at the ring buffer's start (32762c0).

Plausible findings, not fixed:
- **The enclosing repository is used.** A session folder inside a home-folder "dotfiles" repo shows that repo's untracked files, and "Let AI write it" would send their contents (up to 64 KiB) to the model provider. It needs such a repo and a click.
- **An early cancel can be lost.** Cancelling within milliseconds of "Let AI write it" may leave Pi running until it finishes or times out (120 s). The result is discarded.
- **Output can be lost on reattach.** Live lines arriving with the `terminal_attach` reply may be dropped from the redraw.
- **Relay terminals need `ps`.** On a host without procps every terminal fails after 5 s with a generic message.

### Final fixes

1. **An exited terminal tab never starts a new shell** (C2, 6f40c44). A user's `relay.log` showed a reattached remote terminal end after `exit`, then "terminal opened" for the same session 5 s later, which left a shell that kept the relay from shutting down when idle. It did not reproduce: the packaged app on a fake host went through relaunch, reattach, `exit`, hiding and showing the panel, switching sessions, an ssh drop with reconnect, and the Terminal button, and opened nothing. A relay only opens a terminal for a tab with no terminal ID that starts from the idle state, so the trigger stays unproven. Every path found that could open or re-attach a terminal for an ended tab is closed. The renderer remembers ended and closed terminals and tabs (bounded): a closed tab never gets a new registry entry, an ended terminal is never restored from a host's list reply that raced its exit, and a tab never attaches to a terminal that already ended. Main remembers ended terminals: it refuses to attach them without asking the host, drops them from list replies, and an exit that arrives while a window attaches no longer leaves main tracking a dead terminal. That stale record had kept the host connected, which kept the relay from going idle, and was re-attached on every reconnect. The relay already refused to attach an ID it no longer has. Tests: a Playwright test with a stale list after two exits, session switches and hiding the panel; a fake-ssh test (reattach after a relaunch, `exit`, late attach, reconnect, with no `terminal_open` or `terminal_attach` sent and no terminal left on the relay); a unit test for the attach race; a packaged-app step on the fake host (reattach, `exit`, an ssh drop, session switches, then no new "terminal opened" in `relay.log`).
2. **A terminal tab closes when its shell exits** (C1, 1c707b3). `exit`, Ctrl-D or a shell that dies closes the tab, local or remote, even in a session that isn't shown. When it was the panel's last tab, the panel hides, and focus that was in it goes back to the composer (or to the next tab). Decision on exit codes: a code of 0, or no code (killed, or closed from the host panel), closes the tab. A **non-zero** code keeps the tab with "[Process exited with code N]", plus an "Exited with code N." bar with a **Close** button. Railyard can't tell a typed `exit` from a crash: bash's `exit` and Ctrl-D return the last command's status, so `false` followed by `exit` keeps the tab too. That was judged better than closing a tab whose error the user may want to read. Assisted-fix command tabs (H5) never close by themselves and keep "The command finished…". Tests: unit tests for the rule and for exit codes 0 (exit, Ctrl-D) and 7 through node-pty and the relay's `script`; Playwright tests (exit 0 closes, the last tab hides the panel with focus in the composer, a hidden session's tab closes, non-zero keeps the code and Close works, an assisted tab keeps its result); packaged-app steps (`exit` closes a local tab; a reattached remote tab closes on `exit`).

### Plausible findings: final decision

All four were fixed, each with a test that failed first:

1. **The enclosing repository is used** (0d01f3f). A repository whose top folder is the home folder or one of its parents (a dotfiles repo) is left alone: `status` answers `{ repo: false, homeRepo: true }`, the Diff tab says "The Diff tab is off for this folder", and diff, branches, commit, push and "Let AI write it" refuse it (`home_repo`). There is no opt-in: making the project its own repository (`git init`) is the way to use the Diff tab there. A repository with `status.showUntrackedFiles=no` gets no untracked files in its status or diffs, and its commit adds tracked changes only (`git add -u`). Tests: `runner/git.test.cjs` (two), `git-handlers.test.cjs`, `diff.spec.ts`.
2. **An early cancel can be lost** (7fe6a2c, d0d0e9d). `askPi` checks the signal after making Pi's folder and after adding its listener; the relay registers a `commit_message` before it awaits anything (the environment, the session folder). Tests: `commit-message.test.cjs` (a cancel during the folder's creation), `relay/side-panel.test.cjs` (a cancel sent right after the request).
3. **Output can be lost on reattach** (44f35d4). The relay client emits an `attached` mark where an attach reply sits in the stream; main holds that terminal's output after the mark until the reply is handled, so it follows the replay (a second window, and the redraw after a reconnect). Tests: two in `remote-terminals.test.cjs`.
4. **Relay terminals need `ps`** (32924c0). The script backend looks for `ps` first and refuses at once: "Terminals need the ps command on this host (procps on Linux)." Test: `runner/terminal.test.cjs`.

Two more found during this work:

5. **A refused navigation closed the window's terminals** (22ddc3e). Main closed them on `did-start-loading`, which Chromium also emits for a navigation that is then refused. They now end on a main-frame `did-navigate` (a reload, or the guard restoring the page), `render-process-gone` or `destroyed` (`onPageGone` in `electron/navigation-guard.cjs`). Test: `navigation-guard.test.cjs` with the fake webContents.
6. **Test runs left fake-host terminals running** (edda04f, 61d300b). A remote terminal's `script` and shell run in their own process groups, and a shell busy with a command never reads the end of input that `script` passes on when the relay is killed, so fixture cleanup (which killed only `relay.pid`) left them. Cleanup now kills every process naming the fixture's folder (command line, working folder or environment) with its group, and a watchdog per fixture does the same when the test process ends without cleaning up (a failed cleanup step, a killed or hung test, Ctrl-C). Test: `tests/fixture-cleanup.test.cjs` runs a child `node --test` that fails with a busy terminal open (three ways) and checks nothing of its fixture is left.

### End-to-end check with real Pi

**Passed** (2026-12-14), `node tests/real-ssh/real-pi-e2e.cjs railyard-realpi1 172.29.0.31`, on a fresh container set up end to end and given this computer's real Azure Pi setup by the Pi setup copy (`host-setup-plan.md`, *Real Pi end-to-end check*). Through Railyard's own `HostRegistry`, `RemoteTerminals`, `terminals:*`, `git:*` and `git:commit-message` handlers, session model `azure/gpt-6.2-sol`, thinking low:

- **A Pi edit.** In the session's folder, a git repository (host git 2.43.0, installed by root with `apt-get`) with `README.md` "hello from the host" and a bare origin `~/realpi-origin-<tag>.git` on the host. One prompt, "In README.md, change the word hello to hi. Change nothing else, then reply with the word ok.": the file became "hi from the host", Pi replied "ok".
- **Diff tab data** via the relay: `git:status` repo, branch `main`, upstream `origin/main`, 1 change; `git:diff uncommitted` listed `README.md` with both lines.
- **Let AI write it:** one `git:commit-message` call, written by Pi on the host: "docs: shorten the README greeting" (one line). **Commit** with it (`committed`, `git log -1` matches), `git:diff unpushed` 1 commit, **Push** `pushed`, origin's `main` equals `HEAD`.
- **Terminal across a restart.** A remote terminal in the session ran a 1 s counter; at tick 3 the window stopped and the registry closed (quit). 10 s later a new registry on the same data folder connected, `terminals:list` listed it, `terminals:attach` replayed up to tick 13, and live output reached tick 15: still counting. The terminal was closed afterwards.
- **Nothing leaked:** the key and base URL were not in `relay.log`, `hosts.json`, the console or the results. The key was deleted with `~/.pi` on the host, and the container removed.

### Not run

- **A real macOS machine as a host over sshd.** None was available. (macOS hosts now use node-pty, not BSD `script`; the fake-ssh tests ran that path on the user's Mac.)
- **`top` in a local terminal.** `vi` was checked instead. `top` was run in a remote terminal on `railyard-host3`.
- **The final fixes on macOS** (C1, C2, the A3 fixes, T6.6 in the packaged app, E2 host terminals): they came after the user's Mac run at `c309653`. T2 itself passed on the Mac.
- **Linux x64 and macOS x64:** see Platforms.

### Open problems

- **Renamed remote terminal tabs** come back as "Terminal N" after a relaunch. The relay does not keep names.
- **A forgotten remote terminal keeps its relay running** indefinitely. The host panel's list is the only mitigation. An idle timeout for terminals is a possible follow-up.
- **The CSP allows inline styles in `<style>` elements** (`style-src-elem 'self' 'unsafe-inline'`), which xterm.js needs. Scripts and loads are still blocked.
- **<kbd>⌘/Ctrl</kbd>+<kbd>J</kbd>, <kbd>\\</kbd> and <kbd>N</kbd> never reach a terminal program.** On Linux that hides Ctrl-J (line feed), Ctrl-\\ (SIGQUIT) and Ctrl-N (next line, for example in shell history) from the shell.
- **Close buttons inside the tablist** may be flagged by an accessibility checker.
- **The panel width is shared by all windows**, not kept per window.
- **Busybox `script`** lacks `-e`, so a remote terminal's exit status would not pass through there. Untested.
- **Flakes.** `electron/pi-setup-copy.test.cjs` "S3.3" failed once during T4 and passed in three reruns. During T7, one unit test failed once in `npm test` (171 of 172 passed; the output did not say which). The next three runs passed. Neither was reproduced.
