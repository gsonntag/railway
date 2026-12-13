# Railyard

A desktop workspace for running local Pi coding sessions on macOS and Ubuntu Linux.

## Local Pi sessions

Install and sign in to [Pi](https://github.com/earendil-works/pi) separately; Railyard uses the Pi CLI and its existing provider credentials. Railyard requires Pi 1.9.1 or newer. Select a project folder, choose one of the models enabled in Pi's current scope and a supported thinking level, then send a task. The desktop app shows whether Pi is signed in with an account or using an API key; it never asks for or displays the credential itself. Use Pi's `/login` command or `pi auth login <provider>` to manage sign-in.

Railyard starts one Pi session per project conversation. The selected folder is Pi's working directory, **not a security sandbox**: Pi's built-in file and shell tools run as your operating-system user and can access anything that user can access. Only select project folders you trust before sending a task. Railyard disables Pi extensions, MCP servers, skills, and prompt templates for these sessions.

### Saved sessions

Railyard saves each conversation once its first message is accepted, in two places:

- **Pi's session folder**, `~/.pi/agent/sessions/<folder for that project>/`, holds the conversation Pi uses as the model's context. The file name contains the Railyard session ID, and the session is named after its first message. Railyard does not pass `--session-dir`, so a different location set with `PI_CODING_AGENT_SESSION_DIR` or Pi's `sessionDir` setting applies instead. Running `pi --resume` in the project folder lists Railyard's sessions there.
- **Railyard's data folder**, in `sessions/` under Electron's user data folder: `~/Library/Application Support/Railyard/sessions/` on macOS and `~/.config/Railyard/sessions/` on Ubuntu. It holds the sidebar list (`index.json`), each transcript as shown (`<session ID>.json`), and each session's last known state. It is a display copy; Pi's session file is what the model sees.

On relaunch the sidebar shows saved sessions without starting Pi. Sending in one resumes its Pi session in the same project folder. If that folder has been moved or deleted, Railyard says so and does not start Pi. Work that was running when Railyard quit or crashed is stopped, never re-sent automatically, and the session shows that it was interrupted. Queued messages and unsent drafts are not saved.

Saved sessions contain everything in the conversation: prompts, replies, tool arguments, command output, and file contents. To remove saved history, quit Railyard and delete the Railyard data folder above, and the matching project folders under `~/.pi/agent/sessions/` (or delete individual sessions from `pi --resume`). Opening the same session in a terminal with `pi --resume` while Railyard has it open is not supported: both would write to one Pi session file.

If Pi is not found when Railyard is launched from Finder or the desktop, set `RAILYARD_PI_PATH` to the **absolute path** of the Pi executable before launching Railyard. Common Pi install locations are checked automatically. Example when starting the packaged app from a terminal:

```sh
RAILYARD_PI_PATH="$HOME/.pi/agent/bin/pi" ./out/Railyard-darwin-arm64/Railyard.app/Contents/MacOS/Railyard
```

On Ubuntu, launch the unpacked build in the same way:

```sh
RAILYARD_PI_PATH="$HOME/.pi/agent/bin/pi" ./out/Railyard-linux-x64/Railyard
```

## Remote hosts

Railyard can also run Pi sessions on a Linux or macOS machine you reach over SSH. A small relay program on that machine runs Pi and keeps working while Railyard is closed, asleep, or offline. When you open the session again, Railyard catches up on everything that happened.

**Requirements on the remote machine**

- SSH access with a key or SSH agent. Railyard runs your system `ssh` in batch mode, so `ssh <host>` must already work in a terminal without a password or two-factor prompt. Railyard never copies SSH keys to the host, copies Pi credentials only when you start a copy (see [Copy a Pi setup](#copy-a-pi-setup)), and accepts the host's key only through your normal `known_hosts`.
- Node.js 22.13 or newer.
- Pi 1.9.1 or newer, installed **on that machine**. Pi on the host uses its own credentials there. Sign in there, or copy your Pi setup from this computer.
- Linux or macOS. Windows hosts are not supported.

Add a host under **Hosts** in the sidebar with an SSH alias from `~/.ssh/config` or `user@host`. Railyard connects once to check the machine and install the relay. If something is missing, it says what to run. Railyard connects to a host only when you open one of its sessions, connect by hand, or turn on "Reconnect automatically when sessions were working" for that host. It disconnects again when none of the host's sessions are open or working.

**What Railyard installs, and where**

Everything is in `~/.railyard/relay/` on the host, which is readable only by your user:

- `<version>/railyard-relay.cjs` and its launcher, with `current` pointing at the version in use. Each upload is checked against its SHA-256 before it is used.
- `relay.sock`, the Unix socket that Railyard's SSH connection talks to. The relay opens no network port.
- `sessions/<id>/`, the event log and state of each remote session. These hold everything in the conversation: prompts, replies, tool arguments, command output and file contents. Pi's own session files are under `~/.pi/agent/sessions/` on the host, as for local sessions.
- `relay.log`, which records starts, stops and errors but never prompts, replies or tool output. It is rotated at 5 MB.

The relay exits by itself after 30 minutes with no connected client, no working session and no open terminal. A newer Railyard installs its relay next to the old one. A relay that is still working finishes on its old version first.

**Removing it.** Removing a host in Railyard only forgets it on this computer. Nothing on the remote machine is changed. To remove the relay and its saved remote sessions, run this on the host once no Railyard session is working there:

```sh
kill "$(cat ~/.railyard/relay/relay.pid)" 2>/dev/null; rm -rf ~/.railyard
```

**Linux hosts that stop processes at logout.** Some Linux systems set `KillUserProcesses=yes` in systemd-logind, which stops every process of yours when your last session ends, including the relay. Railyard detects this and asks you to run `loginctl enable-linger` on the host. It never changes the setting itself. With linger on, the relay starts as a systemd user unit (`systemd-run --user`) so it survives logout.

**Remote work continues after you quit.** Quitting Railyard, closing the laptop, or losing the network does not stop a remote turn, and Railyard does not ask before quitting. The session shows "Last seen working" until Railyard reconnects and catches up. Use Stop while connected to end a turn.

**The remote folder is not a sandbox.** As on this computer, Pi's tools run as your user on the host and can reach anything that user can reach. Choose remote folders you trust.

To use a different SSH configuration file, for example in tests, set `RAILYARD_SSH_CONFIG` to its absolute path before launching Railyard. It is passed to `ssh -F`.

### Copy a Pi setup

A new host's Pi often has no API keys or models yet. Railyard can copy your Pi setup from this computer to a host, or import a host's setup to this computer. When adding or connecting a host stops because Pi isn't signed in or has no models, the message has a **Copy Pi setup from this computer…** button. The host panel also has **Copy Pi setup to this host…** and **Import Pi setup from this host…**.

**What is copied.** Three things from Pi's agent folder (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR` when set):

- API keys in `auth.json`.
- Custom providers in `models.json`.
- The model selection in `settings.json` (`enabledModels`, and the default provider, model and thinking level).

Nothing else moves: no sessions, extensions, skills or other settings.

**What is not copied, and why.**

- **Account sign-ins** (OAuth tokens). Providers often rotate refresh tokens, so a copied sign-in can sign one of the two machines out. For each one, Railyard shows the command to sign in on the destination, for example `ssh -t <host> pi auth login <provider>`, with a Copy button.
- **Keys from environment variables**, such as `OPENAI_API_KEY`, or a `models.json` key that names one. Railyard names the variable. Set it on the destination.
- **`!command` keys**, which run a command to get the key. The command may not exist or work on the other machine. Imports that contain one are refused.

**You choose what moves.** Railyard never copies on its own, also not on connect or reconnect. The dialog lists one row per provider:

- A provider missing on the destination starts checked. Uncheck it to leave out its key, its provider definition and its models.
- A provider that differs on the destination starts unchecked, labeled "Replace <host>'s <provider> key". It is left unchanged unless you tick it.
- A provider that is already the same has no checkbox.
- The model selection has its own row: "Add missing models", and "Replace the whole selection" when the destination's selection differs.

The Copy button says what will move, for example "Copy 2 API keys and 9 models". Unchecking a provider only leaves it out of this copy. It doesn't remove anything already on the destination. When importing, a provider whose `baseUrl` would change shows both URLs and is copied only after you confirm the new one, because a changed URL would send this computer's key somewhere else. After a copy, Railyard checks Pi on the destination again. A host's relay stops its idle Pi processes so the next prompt uses the new setup. Running turns are left alone.

**Backups.** Before changing a file, Railyard saves a copy next to it as `<file>.railyard-backup-<UTC timestamp>`, for example `auth.json.railyard-backup-20261213T101500123Z`. Backups are readable only by you (0600), and the newest three per file are kept. A file that didn't exist before gets no backup. The result lists the backups it made. To restore one, stop Pi and any Railyard session that uses this Pi folder, then copy the backup over the file:

```sh
cp -p ~/.pi/agent/auth.json.railyard-backup-<timestamp> ~/.pi/agent/auth.json
```

Rewriting `models.json` drops its comments. The backup keeps them.

**Trust the host first.** Copied API keys are saved in Pi's folder on the host, in files readable only by your user. Anyone who can sign in as you on the host, including its administrators, can read them. The dialog says this before every copy to a host. Imports from a host are treated as untrusted: they are shape-checked and size-limited before anything is written.

### Tested remote combinations

| Client | Host OS and architecture | Host Node | Host Pi | Criteria checked |
| --- | --- | --- | --- | --- |
| Ubuntu 24.04.4 arm64, packaged app (Electron 45.7.0) | Ubuntu 24.04.5 LTS aarch64, sshd test container with systemd-logind, `KillUserProcesses=no` | 22.22.2 | Railyard fake Pi (reports 1.9.1) | R3.1, R3.2, R4.1–R4.5, R6.1, R6.2, R6.4 |
| Ubuntu 24.04.4 arm64 (relay client scripts) | Ubuntu 24.04.5 LTS aarch64, sshd test container, `KillUserProcesses=yes`, with and without linger | 22.22.2 | Railyard fake Pi (reports 1.9.1) | R3.3, R4.5 (linger message) |

No macOS host and no non-container Linux host have been tested, and real Pi has not been run on a remote host. See the execution record in [`docs/remote-hosts-plan.md`](docs/remote-hosts-plan.md).

## Side panel: terminals and the Diff tab

Each session has a panel on the right of the chat, with a **Diff** tab and any number of terminal tabs. Both work wherever the session runs: on this computer, or on its remote host.

**Opening it**

- The **Terminal** and **Diff** buttons in the chat header show those tabs. **Terminal** shows the last terminal tab you used, and opens one only if there is none.
- <kbd>⌘/Ctrl</kbd>+<kbd>J</kbd> opens a new terminal tab. The **+** button in the tab bar does the same.
- <kbd>⌘/Ctrl</kbd>+<kbd>\\</kbd> shows or hides the panel.
- In a tab, <kbd>F2</kbd> or a double-click renames it, and <kbd>Delete</kbd> closes it. Closing the last tab hides the panel.
- Drag the panel's edge to resize it. The width is remembered. When the window is too narrow for the chat and the panel side by side, the panel opens over the chat. <kbd>Esc</kbd> closes it.

Each session keeps its own tabs. Switching sessions switches the panel, and the other sessions' terminals keep running. Tabs are not restored after a relaunch, except remote terminals (below).

**Terminals** start your login shell (`$SHELL -l`, or `/bin/sh`) in the session's project folder. A session needs a project folder before it can have a terminal. The terminal is your own shell as your user, the same as one you open yourself.

- **On this computer**, a terminal ends when you close its tab or quit Railyard. Railyard ends the shell and everything started from it. Closing a tab that is still running a program asks first.
- **On a remote host**, the terminal runs in the relay on that host. It keeps running when you quit Railyard or lose the connection. When you open the session again, its terminal tabs come back with their recent output (the last 256 KiB) and continue live. Renamed tabs come back as "Terminal N".
- **An open remote terminal keeps the relay running.** The relay does not shut down when idle while any terminal is open. The host panel lists each host's open terminals, so you can close forgotten ones there.
- Remote terminals need the `script` and `stty` commands on the host (`util-linux` on Linux). Railyard says so when they are missing.

<kbd>⌘/Ctrl</kbd>+<kbd>J</kbd>, <kbd>⌘/Ctrl</kbd>+<kbd>\\</kbd> and <kbd>⌘/Ctrl</kbd>+<kbd>N</kbd> stay Railyard shortcuts inside a terminal, so they don't reach the shell.

Terminal input and output are never written to Railyard's logs, the session's saved history or its cache. A remote terminal's recent output is kept only in the relay's memory.

**The Diff tab** shows the session folder's git changes in three sections:

- **Uncommitted:** the working tree and untracked files against `HEAD`.
- **Unpushed:** commits not on the upstream yet. With no upstream, every commit that is not on the base branch.
- **Branch vs the base branch**, for example "Branch vs main": the working tree against where the branch left the base.

The base is the remote's default branch (`origin/HEAD`), then `main`, `origin/main`, `master` and `origin/master`, whichever exists first. Pick another one in the Diff tab. The choice is remembered for the session. Each file expands to its diff. Binary files are marked, not shown, and very large diffs are cut short with a note. The tab refreshes when it opens, when a Pi turn settles, after a commit or push, when the window gets focus, and with its refresh button.

**Commit** commits everything uncommitted: changes, deletions and untracked files, honoring `.gitignore`. There is no staging of single files or lines. Write the message yourself, or use **Let AI write it**. The message is committed exactly as written. git needs your name and email (`user.name` and `user.email`); if they are missing, set them in a terminal tab.

**Push** sends the current branch to its upstream. When the branch has no upstream, the button reads, for example, "Publish feature to origin" and pushes with `-u` to `origin` under the same name. Push never forces and never pushes a detached HEAD. A push rejected because the remote has newer commits says so: update the branch in a terminal tab, then push again.

**Push credentials.** Railyard runs git without prompts, so a push that needs a password or passphrase fails with a message instead of waiting. Set up credentials in a terminal tab first, for example an SSH key or a git credential helper. On a remote host, push runs in the relay and uses that host's own SSH keys and credential helpers. Your SSH agent on this computer is not available there.

**AI commit messages.** **Let AI write it** runs Pi once, separately from the chat: no saved session, no tools, and the session's model. It sends the model provider the file names of the uncommitted changes and the uncommitted diff, cut at 64 KiB. For a remote session, Pi on the host does this with the host's own Pi sign-in. The message fills the box, where you can edit it before committing. You can cancel while it runs. Nothing is added to the chat, and the call creates no Pi session file. Diffs and commit messages are never written to Railyard's logs, the session's saved history or its cache.

## Develop and test

Requires Node.js 22.13 or newer and npm.

```sh
npm ci
npm run typecheck
npm test
npm run test:browser
```

`npm run dev` starts the browser preview. It is intentionally a mock workspace: it does not start Pi or run commands. `npm run desktop` builds the renderer and launches the local Electron app for development. `npm run package` creates an unpacked desktop app for the current operating system. On macOS, `npm run test:app` runs the packaged Electron smoke tests (local, then remote hosts with a fake `ssh` and fake Pi); on a headless Ubuntu machine with Xvfb installed, use `xvfb-run -a npm run test:app`.

## Scope and platform checks

The local runner targets Pi on macOS and Ubuntu Linux. It uses a small, validated Electron IPC bridge and Pi's stdio JSONL RPC protocol; no local HTTP listener is opened. The packaged app passed its fake-Pi end-to-end smoke test, including saved sessions across relaunches, on macOS arm64 and Ubuntu 24.04 arm64. Ubuntu x64 has not been tested; run the packaged smoke test there before treating it as supported. Remote Linux and macOS hosts over SSH are described above. Other harnesses, Windows, in-app credential setup, and signed installers are not included. Browser-preview screenshots and implementation/verification notes are in [`review/`](review/) and [`docs/implementation-plan.md`](docs/implementation-plan.md).
