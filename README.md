# Railyard

A desktop workspace for running local Pi coding sessions on macOS and Ubuntu Linux.

## Local Pi sessions

Install and sign in to [Pi](https://github.com/earendil-works/pi) separately; Railyard uses the Pi CLI and its existing provider credentials. Railyard requires Pi 1.9.1 or newer. Select a project folder, choose one of the models enabled in Pi's current scope and a supported thinking level, then send a task. When Pi has no working sign-in or API key for the chosen model (not signed in, a missing or rejected key, or a failed check), the composer shows a warning; click it to check again. Nothing shows when Pi is ready. The app never asks for or displays the credential itself. Use Pi's `/login` command or `pi auth login <provider>` to manage sign-in.

Railyard starts one Pi session per project conversation. The selected folder is Pi's working directory, **not a security sandbox**: Pi's built-in file and shell tools run as your operating-system user and can access anything that user can access. Only select project folders you trust before sending a task. Sessions load Pi's prompt templates and skills, as Pi in a terminal does: your own (in Pi's agent folder) always, and a project's own (its `.pi` folder, or `.agents/skills`) only once you have approved that folder in Pi. Railyard never approves a folder for you. MCP servers stay off. Pi extensions stay off unless you turn on **Load Pi extensions on <host>** on that host's page: extensions run code with your account's access, and some need Pi's terminal UI, which Railyard does not show (their dialogs are cancelled).

### Saved sessions

Railyard saves each conversation once its first message is accepted, in two places:

- **Pi's session folder**, `~/.pi/agent/sessions/<folder for that project>/`, holds the conversation Pi uses as the model's context. The file name contains the Railyard session ID, and the session is named after its first message, or with the name you give it in Railyard. Railyard does not pass `--session-dir`, so a different location set with `PI_CODING_AGENT_SESSION_DIR` or Pi's `sessionDir` setting applies instead. Running `pi --resume` in the project folder lists Railyard's sessions there.
- **Railyard's data folder**, in `sessions/` under Electron's user data folder: `~/Library/Application Support/Railyard/sessions/` on macOS and `~/.config/Railyard/sessions/` on Ubuntu. It holds the sidebar list (`index.json`), each transcript as shown (`<session ID>.json`), and each session's last known state. It is a display copy; Pi's session file is what the model sees.

On relaunch the sidebar shows saved sessions without starting Pi. Sending in one resumes its Pi session in the same project folder. If that folder has been moved or deleted, Railyard says so and does not start Pi. Work that was running when Railyard quit or crashed is stopped, never re-sent automatically, and the session shows that it was interrupted. Queued messages and unsent drafts are not saved.

To rename a session, click its title in the chat header (or press Enter or F2 on it), or double-click its row in the sidebar (or press F2 on it). Enter or leaving the field saves, Esc cancels, and an empty name keeps the old one. A name you give is never replaced by the first message's, and Pi gets it too, so `pi --resume` shows it. A remote session's name goes to its host and every Railyard connected there; while the host is disconnected or runs an older relay, the name is kept on this computer and Railyard says so beside the title.

### Slash commands

Type `/` at the start of a message to see the commands for the session, filtered as you type. <kbd>↑</kbd>/<kbd>↓</kbd> move, <kbd>Tab</kbd> or <kbd>Enter</kbd> completes, <kbd>Esc</kbd> closes the list; a command typed in full runs with <kbd>Enter</kbd>. Each entry shows where it comes from. Railyard's own commands run through Pi's RPC and are never sent to the model as text:

| Command | What it does |
|---|---|
| `/compact [instructions]` | Pi summarizes the conversation so far to free up context (Pi's `compact`). Messages sent meanwhile wait in the queue. |
| `/model <provider/id>` | Switches the model picker (and Pi, if it runs for the session). Completes from Pi's model list. |
| `/thinking <level>` | Switches Effort (and Pi, if it runs). Completes from the model's levels. |
| `/name <title>` | Renames the session, as above. |
| `/new` | Opens the window's draft on the same host, in the same folder. |
| `/stats` | Shows the session's tokens and cost (Pi's `get_session_stats`). |
| `/export` | Saves the session as a web page (Pi's `export_html`): on this computer you choose the file in a save dialog; for a remote session Pi writes `pi-session-<time>.html` in the session's folder on that host, and Railyard shows the path. |
| `/copy` | Copies Pi's last reply to the clipboard. |

Once a session's Pi has started, the list also offers Pi's own commands, as Pi listed them when it started (read again each time Pi starts): your prompt templates and skills (`/skill:<name>`), and commands from extensions when the host's extensions setting is on. They run by sending `/name args` as an ordinary message, so they show in the transcript like one, and Pi expands them. A project's own template or skill that Pi has not been allowed to load is shown as "needs approval in Pi" and cannot be chosen: run `pi` in that folder in a terminal and approve it there; the session offers it the next time its Pi starts (for example after relaunching Railyard). An extension command that Pi handles by itself ends at once without a reply.

A draft offers only Railyard's commands until its Pi starts. Any other `/word` is sent to Pi as an ordinary message only after you confirm ("Send '/foo' to Pi as text?"), because Pi's terminal-only commands (`/settings`, `/login`, …) do nothing in Railyard.

Saved sessions contain everything in the conversation: prompts, replies, tool arguments, command output, and file contents. To remove saved history, quit Railyard and delete the Railyard data folder above, and the matching project folders under `~/.pi/agent/sessions/` (or delete individual sessions from `pi --resume`). Opening the same session in a terminal with `pi --resume` while Railyard has it open is not supported: both would write to one Pi session file.

If Pi is not found when Railyard is launched from Finder or the desktop, set `RAILYARD_PI_PATH` to the **absolute path** of the Pi executable before launching Railyard. Common Pi install locations are checked automatically. Example when starting the packaged app from a terminal:

```sh
RAILYARD_PI_PATH="$HOME/.pi/agent/bin/pi" ./out/Railyard-darwin-arm64/Railyard.app/Contents/MacOS/Railyard
```

On Ubuntu, launch the unpacked build in the same way (the folder is `Railyard-linux-arm64` or `Railyard-linux-x64`, after the machine's CPU):

```sh
RAILYARD_PI_PATH="$HOME/.pi/agent/bin/pi" ./out/Railyard-linux-arm64/Railyard
```

## Remote hosts

Railyard can also run Pi sessions on a Linux or macOS machine you reach over SSH. A small relay program on that machine runs Pi and keeps working while Railyard is closed, asleep, or offline. When you open the session again, Railyard catches up on everything that happened.

**Requirements on the remote machine**

- SSH access. Railyard runs your system `ssh` in batch mode, so in the end `ssh <host>` must work without a password or two-factor prompt. If it doesn't yet, host setup opens a terminal with `ssh-copy-id` for you (see [Host setup](#host-setup)).
- Linux (glibc, x64 or arm64) or macOS. Windows hosts and musl-based Linux such as Alpine are not supported, unless the host already has Node.js 22.13 or newer.
- Nothing else. Railyard uses a Node.js 22.13 or newer and a Pi 1.9.1 or newer that it finds on the host, and installs its own otherwise. Pi on the host uses its own sign-ins there. Sign in there, or copy your Pi setup from this computer.

Add a host under **Hosts** in the sidebar with an SSH alias from `~/.ssh/config` or `user@host`. Railyard connects once, checks the machine step by step and sets it up (see [Host setup](#host-setup)). Railyard connects to a host only when you open one of its sessions, connect by hand, or turn on "Reconnect automatically when sessions were working" for that host. It disconnects again when none of the host's sessions are open or working.

The Hosts list starts with **This computer**. Each row shows the version of Pi on that machine once it is known (a remote host's after it connects), or "Pi not ready". Click a row to open that host's page in place of the chat (choosing a session goes back to the chat). The page shows the host's status and setup checklist, its Pi, its sessions (click one to open it), its terminals, and its settings and tools: auto-reconnect, Test Pi, Reload environment, copying a Pi setup, Connect or Disconnect, and Remove host. **New session on <host>** opens the draft with that host chosen. This computer's page has Pi's status and **Check again**, and no Connect, Disconnect or Remove. When Pi on this computer is missing or not ready, a warning at the bottom of the sidebar opens This computer's page, which says what is wrong. When Pi is ready, the bottom of the sidebar is empty.

**What Railyard installs, and where**

Everything is in `~/.railyard/` on the host, which is readable only by your user. The relay is in `~/.railyard/relay/`:

- `<version>/railyard-relay.cjs` and its launcher, with `current` pointing at the version in use. Each upload is checked against its SHA-256 before it is used.
- `relay.sock`, the Unix socket that Railyard's SSH connection talks to. The relay opens no network port.
- `sessions/<id>/`, the event log and state of each remote session. These hold everything in the conversation: prompts, replies, tool arguments, command output and file contents. Pi's own session files are under `~/.pi/agent/sessions/` on the host, as for local sessions.
- `relay.log`, which records starts, stops and errors but never prompts, replies or tool output. It is rotated at 5 MB.

When the host needs them, Railyard also installs:

- **Node.js** in `~/.railyard/node/<version>/`, for example `~/.railyard/node/v22.24.0/`. Only the newest two are kept.
- **Pi** in `~/.railyard/pi/<version>/`, for example `~/.railyard/pi/1.10.0/`. The newest older one is kept too.

The relay exits by itself after 30 minutes with no connected client, no working session and no open terminal. A newer Railyard installs its relay next to the old one. A relay that is still working finishes on its old version first.

**Removing it.** **Remove Railyard from this host…** in the host page stops the relay there, with its terminals and any Pi work, and deletes `~/.railyard`: the relay, its saved remote sessions, and Railyard's Node.js and Pi. It leaves `~/.pi` (Pi's settings, sign-ins and sessions) alone and says so. The host stays in the list, so its transcripts stay readable here. **Connect** sets it up again from scratch. Removing a host from the list only forgets it on this computer and changes nothing on the host.

**Linux hosts that stop processes at logout.** Some Linux systems set `KillUserProcesses=yes` in systemd-logind, which stops every process of yours when your last session ends, including the relay. Host setup offers **Keep work running after you log out of <host>**, which runs `loginctl enable-linger` without `sudo`. If the host refuses, it opens a terminal with `ssh -t <host> sudo loginctl enable-linger <user>` for you to run. With linger on, the relay starts as a systemd user unit (`systemd-run --user`) so it survives logout.

**Remote work continues after you quit.** Quitting Railyard, closing the laptop, or losing the network does not stop a remote turn, and Railyard does not ask before quitting. The session shows "Last seen working" until Railyard reconnects and catches up. Use Stop while connected to end a turn.

**The remote folder is not a sandbox.** As on this computer, Pi's tools run as your user on the host and can reach anything that user can reach. Choose remote folders you trust.

To use a different SSH configuration file, for example in tests, set `RAILYARD_SSH_CONFIG` to its absolute path before launching Railyard. It is passed to `ssh -F`.

### Host setup

Adding or connecting a host shows a checklist in the host row. Each step shows ✓ when it passed, a spinner while it runs, ⚠ with a button when it needs you, or ✕ with a message. Passed steps fold into "N checks passed". The steps, in order:

1. Reach the host
2. Host key
3. SSH sign-in
4. Platform
5. Node.js
6. Pi
7. Keep work running after logout
8. Relay folder
9. Install the relay
10. Start the relay
11. Pi sign-in

Railyard fixes what it can, in this order:

- **Automatic.** The fix stays in your own account, needs no `sudo` and no secret, and is checked. Railyard does it and says what it did:
  - Finds a Node.js 22.13 or newer (nvm, fnm, Volta, asdf, mise, Homebrew, `/usr/local`), or installs its own. When the host can't download it, this computer downloads it, checks it and uploads it.
  - Finds a Pi 1.9.1 or newer, updates an old one in place when it updates itself (an npm install, or Pi's own installer), or installs its own. It never updates Pi while a Pi turn runs on that host.
  - Fixes the permissions of a relay folder you own, uploads a damaged relay again, and starts the relay a second time.
  - Loads your shell's environment for Pi (below).
- **One click.** The fix is safe but needs your consent. A button says what will happen:
  - **Check and trust the host key…** for a host you haven't connected to before (below).
  - **Keep work running after you log out of <host>** (linger).
  - **Copy Pi setup from this computer…** when Pi on the host isn't signed in (see [Copy a Pi setup](#copy-a-pi-setup)).
- **Assisted.** A person must type a secret: a password, an account sign-in or `sudo`. Railyard opens a terminal tab with the exact command, for example `ssh-copy-id dev`, `ssh -t dev sudo loginctl enable-linger me` or `ssh -t dev … pi auth login <provider>`. The command line is shown above the terminal with a copy button. Railyard never types into that terminal and never reads or stores what you type. When the command ends, Railyard checks the host again. Without terminals, the step shows the command with a copy button. Installing git on a host for the Diff tab works the same way (`sudo apt-get install git` and so on).
- **Explained.** Nothing can fix it from here, for example an unreachable host, an unsupported platform, too little disk space, or a relay folder owned by another user. The step says what is wrong and what to do next.

Railyard never runs `sudo` by itself, never edits your shell startup files (`.bashrc`, `.zshrc`, `.profile`) and never replaces system packages.

**Pinned versions.** Railyard's Node.js is **v22.24.0**. Every archive's SHA-256 is pinned in Railyard's source and checked before it is unpacked. Railyard's Pi is **1.10.0**, installed the way Pi's own installer does it: `npm ci` with Pi's lockfile, so all 123 packages are checked against their integrity hashes. An old npm Pi is updated to the same pinned 1.10.0 package. An old Pi from Pi's own installer is updated with its own `pi update --self`, which goes to Pi's latest release and can't be pinned. Updating the pinned versions is a normal code change. The checklist's Node.js and Pi steps say which ones a host uses, and whether Railyard installed or updated them.

**Host keys.** The first time, the host key step offers **Check and trust the host key…**. It shows the SHA256 fingerprint of each of the host's keys. Compare it with the host's own, for example `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host. Nothing is trusted until you click **Trust and connect**. Then `ssh` itself adds the key to the `known_hosts` file it uses, and Railyard checks that it is the key you saw. If the host shows another key by then, nothing is trusted. A **changed** host key is never accepted by any button: it can mean an attack. Only if you know the host was reinstalled, run the `ssh-keygen -R <host>` command Railyard shows, then check the new key. Hosts reached through `ProxyJump` or `ProxyCommand` can't be checked this way. Connect once with `ssh <host>` in a terminal instead.

**Shell environment.** Pi on a host often needs settings that live in your shell startup files, for example `AZURE_OPENAI_BASE_URL`, or tools added to `PATH`. Many `.bashrc` files stop early when the shell is not interactive, so a plain SSH command never sees them. The relay therefore reads your login shell's environment the way VS Code Remote does: it runs `$SHELL -ilc` with no input and a 10 second limit, and starts Pi, git and the commit-message helper with that environment. Railyard's Node.js stays first on `PATH`. The environment is never logged and never sent to Railyard. The host page only says whether it was loaded, with which shell, and why not if it failed. Pi then uses the plain SSH environment. After you change a startup file, use **Reload environment** in the host page. It restarts Pi processes that are idle; working sessions pick the change up when their Pi next starts. Terminals always start your own login shell and don't need it.

**Test Pi.** **Test Pi** in the host page sends Pi on the host a one-word prompt with its default model, without tools and without saving a session. It shows Pi's reply, or Pi's own error, for example "Azure OpenAI base URL is required". The result is shown only in the window, never logged or stored. A turn that fails in a session also shows Pi's own error under the turn and in the banner.

### Copy a Pi setup

A new host's Pi often has no API keys or models yet. Railyard can copy your Pi setup from this computer to a host, or import a host's setup to this computer. When adding or connecting a host stops because Pi isn't signed in or has no models, the message has a **Copy Pi setup from this computer…** button. The host page also has **Copy Pi setup to this host…** and **Import Pi setup from this host…**.

**What is copied.** Three things from Pi's agent folder (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR` when set):

- API keys in `auth.json`, a `models.json` `apiKey`, or a built-in provider's environment variable such as `AZURE_OPENAI_API_KEY`. A copied key is always written to the destination's `auth.json`.
- Custom providers and models in `models.json`.
- A base URL that only an environment variable sets on the source, such as `AZURE_OPENAI_BASE_URL`. It is written as the provider's `baseUrl` in the destination's `models.json`. That URL is the only environment value that leaves its machine.
- The model selection in `settings.json` (`enabledModels`, and the default provider, model and thinking level). Models the destination's Pi won't know after the copy are left out, and the result names them.

Nothing else moves: no sessions, extensions, skills or other settings.

**What is not copied, and why.**

- **Account sign-ins** (OAuth tokens). Providers often rotate refresh tokens, so a copied sign-in can sign one of the two machines out. For each one, Railyard shows the command to sign in on the destination, for example `ssh -t <host> pi auth login <provider>`, with a Copy button.
- **Keys from environment variables that aren't set**, such as a `models.json` key that names a variable this machine doesn't have. Railyard names the variable. Set it on the destination.
- **Providers that only a Pi extension provides**, such as `claude-bridge`. Railyard runs Pi without extensions, so they show as "Needs a Pi extension, not copied".
- **`!command` keys**, which run a command to get the key. The command may not exist or work on the other machine. Imports that contain one are refused.

**You choose what moves.** Railyard never copies on its own, also not on connect or reconnect. The dialog lists each provider's parts as separate rows: its key, its models, and a base URL from an environment variable.

- A part missing on the destination starts checked, for example "azure: add 7 models" or "azure: API key". Uncheck it to leave out only that part.
- A part that differs on the destination starts unchecked, labeled "Replace <host>'s azure key" or "Replace <host>'s azure models". It is left unchanged unless you tick it.
- A part that is already the same has no checkbox.
- The model selection has its own row: "Add missing models", and "Replace the whole selection" when the destination's selection differs.

The Copy button says what will move, for example "Copy 2 API keys and 9 models". Unchecking a part only leaves it out of this copy. It doesn't remove anything already on the destination. When importing, a provider whose `baseUrl` would change shows both URLs and is copied only after you confirm the new one, because a changed URL would send this computer's key somewhere else. After a copy, Railyard checks Pi on the destination again. A host's relay stops its idle Pi processes so the next prompt uses the new setup. Running turns are left alone.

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
| Ubuntu 24.04.4 arm64 (Railyard's host code, `tests/real-ssh/host-setup-e2e.cjs`) | Ubuntu 24.04.5 LTS aarch64, fresh container with only sshd and curl, no systemd | none: Railyard installed v22.24.0 | none: Railyard installed real Pi 1.10.0 | H6.3 end to end, up to `pi auth check` ready (marker key, no prompt) |
| Ubuntu 24.04.4 arm64 (Railyard's host code, `tests/real-ssh/real-pi-e2e.cjs`) | Ubuntu 24.04.5 LTS aarch64, fresh container with only sshd and curl, no systemd | none: Railyard installed v22.24.0 | none: Railyard installed real Pi 1.10.0, then the Pi setup copy gave it this computer's real Azure key and models | H6.3 and S3.2 with a real prompt reply (`azure/gpt-6.2-sol`), T5.4 AI commit message, Pi edit, Diff, commit, push, a terminal across a restart |
| Ubuntu 24.04.4 arm64 (Railyard's host code, `tests/real-ssh/sudo-linger-check.cjs`) | Ubuntu 24.04.5 LTS aarch64, sshd container with systemd-logind, `KillUserProcesses=yes`, `sudo` | 22.22.2 | Railyard fake Pi | H4.3 assisted `sudo loginctl enable-linger` in a terminal |
| Ubuntu 24.04.4 arm64 (Railyard's host code) | Alpine 3.25 aarch64, sshd only | none | none | H6.1 musl message |
| macOS arm64, packaged app and tests (on the user's Mac) | The Mac itself, through the test suite's fake `ssh` (the relay runs on macOS, with node-pty's macOS module for terminals) | the Mac's Node.js | Railyard fake Pi | The remote smoke and unit tests, at `c309653` |

Not tested as a remote host: a real macOS machine over sshd (none was available), a Linux x64 host, and a non-container Linux host. Real Pi has answered real prompts on a remote host (the `real-pi-e2e.cjs` row). See the execution records in [`docs/remote-hosts-plan.md`](docs/remote-hosts-plan.md) and [`docs/host-setup-plan.md`](docs/host-setup-plan.md).

## Side panel: terminals and the Diff tab

Each session has a panel on the right of the chat, with a **Diff** tab and any number of terminal tabs. Both work wherever the session runs: on this computer, or on its remote host.

**Opening it**

- The **Terminal** and **Diff** buttons in the chat header show those tabs. **Terminal** shows the last terminal tab you used, and opens one only if there is none.
- <kbd>⌘/Ctrl</kbd>+<kbd>J</kbd> opens a new terminal tab. The **+** button in the tab bar does the same.
- <kbd>⌘/Ctrl</kbd>+<kbd>\\</kbd> shows or hides the panel.
- The arrow keys, <kbd>Home</kbd> and <kbd>End</kbd> move between tabs and keep the keyboard on the tab bar. A click, <kbd>Enter</kbd> or <kbd>Space</kbd> on a terminal tab, or a new terminal tab, puts the keyboard in its terminal.
- In a tab, <kbd>F2</kbd> or a double-click renames it, and <kbd>Delete</kbd> closes it. Closing the last tab hides the panel.
- Drag the panel's edge to resize it. The width is remembered. When the window is too narrow for the chat and the panel side by side, the panel opens over the chat. <kbd>Esc</kbd> closes it.

Each session keeps its own tabs. Switching sessions switches the panel, and the other sessions' terminals keep running. Tabs are not restored after a relaunch, except remote terminals (below).

**Terminals** start your login shell (`$SHELL -l`, or `/bin/sh`) in the session's project folder. A session needs a project folder before it can have a terminal. The terminal is your own shell as your user, the same as one you open yourself.

- **When the shell exits** (`exit`, <kbd>Ctrl</kbd>+<kbd>D</kbd>, or the shell dies), its tab closes, and if it was the last tab the panel hides. A shell that exits with a non-zero code keeps its tab, showing the code, with a **Close** button. Bash's `exit` returns the last command's status, so `exit` right after a failed command keeps the tab too. A host setup command's tab stays open with its result.
- **On this computer**, a terminal ends when you close its tab or quit Railyard. Railyard ends the shell and everything started from it. Closing a tab that is still running a program asks first.
- **On a remote host**, the terminal runs in the relay on that host. It keeps running when you quit Railyard or lose the connection. When you open the session again, its terminal tabs come back with their recent output (the last 256 KiB) and continue live. Renamed tabs come back as "Terminal N".
- **Host terminals.** A host's page has its own terminal tabs, not tied to a session. Its **+** button (or <kbd>⌘/Ctrl</kbd>+<kbd>J</kbd> on the page) opens your login shell in that host's home folder: this computer's home, or your home on the remote host, as the relay there knows it. Use one to clone a repository, then **New session on <host>** and choose the clone. Several can be open per host. They behave like a session's terminals: this computer's end with their tab or with Railyard; a remote host's keep running on the host when you quit and come back on its page.
- **An open remote terminal keeps the relay running.** The relay does not shut down when idle while any terminal is open. A host's page shows its host terminals as tabs and lists the terminals open in its sessions, so you can close forgotten ones there.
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

## Renaming

The product name users see comes from `productName` in `package.json`. The renderer reads it through `src/product.ts`, and the main process, runner and relay through `product.cjs`. `scripts/build-relay.cjs` writes it into the relay bundle, and `forge.config.cjs` names the packaged app after it. To rename the app, change `productName` (and `name` and `appBundleId` if you want those to match). `tests/product-name.test.ts` fails if a string in `src/`, `electron/`, `runner/` or `relay/` spells out the name instead of using `PRODUCT_NAME`.

These names do not follow `productName`. Changing one strands data or running work, so each needs a migration:

| Name | Where | What a change would need |
| --- | --- | --- |
| User data folder `Railyard` (`~/Library/Application Support/Railyard`, `~/.config/Railyard`) | `USER_DATA_FOLDER` in `electron/main.cjs` | Move the old folder (saved sessions, `hosts.json`, the cached Node.js archive, the window's storage) on first launch. |
| `railyard-preview` browser partition and the `railyard://workspace/` page origin | `electron/main.cjs`, `electron/navigation-guard.cjs` | The page's `localStorage` belongs to this partition and origin. Copy it over, or accept losing the keys below. |
| `localStorage` keys `railyard.sidePanel.width` and `railyard.diffBase.<session ID>` | `src/side-panel.tsx`, `src/diff-view.tsx` | Read the old key once and write the new one. |
| `~/.railyard` on each host (`relay/`, `node/`, `pi/`, `.setup.lock`) | `electron/host-*.cjs`, `electron/ssh-host.cjs`, `relay/` | Relays already running there keep their sessions and terminals in the old folder. Keep reading it until they exit, or remove it with **Remove … from this host** and set the host up again. |
| The relay file `railyard-relay.cjs` and `railyard-relay.json` | `scripts/build-relay.cjs`, `dist-relay/` | Hosts look up installed relays by this name. A new name installs a second relay beside the old one. |
| `RAILYARD_*` environment variables (`RAILYARD_PI_PATH`, `RAILYARD_SESSION` and the test ones) | `electron/`, `runner/`, `relay/`, `tests/` | Users' launch scripts and shell profiles set `RAILYARD_PI_PATH`. Accept the old name as a fallback. |
| `com.railyardworkspace.preview` (macOS bundle ID) and the npm package name `railyard-workspace` | `forge.config.cjs`, `package.json` | macOS keeps preferences and permissions under the bundle ID. A new one starts fresh. |

## Develop and test

Requires Node.js 22.13 or newer and npm.

```sh
npm ci
npm run typecheck
npm test
npm run test:browser
```

npm 11 runs dependencies' install scripts only for packages approved in `package.json`'s `allowScripts`. This repository approves `electron`, `esbuild`, `node-pty` and `fsevents` (pinned to the versions in the lockfile, as `npm install-scripts approve electron esbuild node-pty fsevents` writes them). After upgrading one of them, run that command again; `npm install-scripts ls` lists unapproved ones. npm 10 ignores the field and runs them all. The project's own `postinstall` (`scripts/fix-spawn-helper.cjs`) makes node-pty's prebuilt macOS `spawn-helper` executable, which node-pty 1.1.0 ships without the executable bit.

`npm run dev` starts the browser preview. It is intentionally a mock workspace: it does not start Pi or run commands. `npm run desktop` builds the renderer and launches the local Electron app for development. `npm run package` creates an unpacked desktop app for the current operating system. On macOS, `npm run test:app` runs the packaged Electron smoke tests (local, then remote hosts with a fake `ssh` and fake Pi); on a headless Ubuntu machine with Xvfb installed, use `xvfb-run -a npm run test:app`.

## Scope and platform checks

The local runner targets Pi on macOS and Ubuntu Linux. It uses a small, validated Electron IPC bridge and Pi's stdio JSONL RPC protocol; no local HTTP listener is opened. Remote Linux and macOS hosts over SSH, and how Railyard sets them up, are described above. Other harnesses, Windows, in-app credential setup, and signed installers are not included. Browser-preview screenshots are in [`review/`](review/); each plan in [`docs/`](docs/) has an execution record.

What has been checked, and where:

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed | The user, on a real Mac, branch `macos-fixes-mac` (up to `c309653`): the unit and browser tests, and the packaged app's smoke tests (local, and remote hosts through the fake `ssh`). Real Pi with Azure through the packaged app for saved sessions. Screenshots `review/*-darwin.png`. See [`docs/session-persistence-plan.md`](docs/session-persistence-plan.md) and the macOS commits. The work after `c309653` (the final job, [`docs/final-plan.md`](docs/final-plan.md)) has not been run on a Mac. |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`typecheck`, `test`, `test:browser`, `package`, and `xvfb-run -a npm run test:app`), real `ssh` to Docker sshd containers, and real Pi 1.10.0 with Azure. |
| Linux x64 (Ubuntu packaged smoke under qemu) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

Run the packaged smoke test on a platform marked "Not run" before treating it as supported.
