# Plan: a side panel with terminals and a diff

**Status:** Proposed, not started. Builds on `remote-hosts-integration` after its review fixes. It does not depend on [`pi-setup-sync-plan.md`](pi-setup-sync-plan.md), so the two can be built in either order.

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
   │  IPC, by session ID only (no paths, no commands)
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
  - Terminals and git are reached by session ID.
  - The renderer sends keystrokes to terminals it opened and fixed git actions, never paths, command lines or git arguments beyond validated branch names.
  - All IPC stays behind `assertWorkspaceFrame`.
- **No shell for git:** git runs through `execFile` with fixed arguments. The commit message goes on stdin, and branch names are validated.
- **Push is never forced**, and it never prompts for credentials.
- **Not logged:** terminal input and output, diffs and commit messages are never written to logs, the session event log or Railyard's cache. Only remote terminals' 256 KiB scrollback is kept, in the relay's memory.
- **AI commit messages send the diff to the session's model provider**, as the chat already does with files Pi reads. The README says so.

## Risks

- **node-pty is a native module:** packaging must rebuild it for Electron on each platform, and the relay needs its own approach (T6 spike).
- **Very large repositories** can make `git status` and diffs slow. Every git call has a timeout (30 s) and reports it, and the views cap their size.
- **Forgotten remote terminals** keep a relay running indefinitely. The host panel's list of open terminals is the mitigation. An idle timeout for terminals is a possible follow-up.
