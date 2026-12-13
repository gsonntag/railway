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

- SSH access with a key or SSH agent. Railyard runs your system `ssh` in batch mode, so `ssh <host>` must already work in a terminal without a password or two-factor prompt. Railyard never copies keys or credentials to the host, and accepts the host's key only through your normal `known_hosts`.
- Node.js 22.13 or newer.
- Pi 1.9.1 or newer, installed and signed in **on that machine**. Pi on the host uses its own credentials there.
- Linux or macOS. Windows hosts are not supported.

Add a host under **Hosts** in the sidebar with an SSH alias from `~/.ssh/config` or `user@host`. Railyard connects once to check the machine and install the relay. If something is missing, it says what to run. Railyard connects to a host only when you open one of its sessions, connect by hand, or turn on "Reconnect automatically when sessions were working" for that host. It disconnects again when none of the host's sessions are open or working.

**What Railyard installs, and where**

Everything is in `~/.railyard/relay/` on the host, which is readable only by your user:

- `<version>/railyard-relay.cjs` and its launcher, with `current` pointing at the version in use. Each upload is checked against its SHA-256 before it is used.
- `relay.sock`, the Unix socket that Railyard's SSH connection talks to. The relay opens no network port.
- `sessions/<id>/`, the event log and state of each remote session. These hold everything in the conversation: prompts, replies, tool arguments, command output and file contents. Pi's own session files are under `~/.pi/agent/sessions/` on the host, as for local sessions.
- `relay.log`, which records starts, stops and errors but never prompts, replies or tool output. It is rotated at 5 MB.

The relay exits by itself after 30 minutes with no connected client and no working session. A newer Railyard installs its relay next to the old one. A relay that is still working finishes on its old version first.

**Removing it.** Removing a host in Railyard only forgets it on this computer. Nothing on the remote machine is changed. To remove the relay and its saved remote sessions, run this on the host once no Railyard session is working there:

```sh
kill "$(cat ~/.railyard/relay/relay.pid)" 2>/dev/null; rm -rf ~/.railyard
```

**Linux hosts that stop processes at logout.** Some Linux systems set `KillUserProcesses=yes` in systemd-logind, which stops every process of yours when your last session ends, including the relay. Railyard detects this and asks you to run `loginctl enable-linger` on the host. It never changes the setting itself. With linger on, the relay starts as a systemd user unit (`systemd-run --user`) so it survives logout.

**Remote work continues after you quit.** Quitting Railyard, closing the laptop, or losing the network does not stop a remote turn, and Railyard does not ask before quitting. The session shows "Last seen working" until Railyard reconnects and catches up. Use Stop while connected to end a turn.

**The remote folder is not a sandbox.** As on this computer, Pi's tools run as your user on the host and can reach anything that user can reach. Choose remote folders you trust.

To use a different SSH configuration file, for example in tests, set `RAILYARD_SSH_CONFIG` to its absolute path before launching Railyard. It is passed to `ssh -F`.

### Tested remote combinations

| Client | Host OS and architecture | Host Node | Host Pi | Criteria checked |
| --- | --- | --- | --- | --- |
| Ubuntu 24.04.4 arm64, packaged app (Electron 45.7.0) | Ubuntu 24.04.5 LTS aarch64, sshd test container with systemd-logind, `KillUserProcesses=no` | 22.22.2 | Railyard fake Pi (reports 1.9.1) | R3.1, R3.2, R4.1–R4.5, R6.1, R6.2, R6.4 |
| Ubuntu 24.04.4 arm64 (relay client scripts) | Ubuntu 24.04.5 LTS aarch64, sshd test container, `KillUserProcesses=yes`, with and without linger | 22.22.2 | Railyard fake Pi (reports 1.9.1) | R3.3, R4.5 (linger message) |

No macOS host and no non-container Linux host have been tested, and real Pi has not been run on a remote host. See the execution record in [`docs/remote-hosts-plan.md`](docs/remote-hosts-plan.md).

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

The local runner targets Pi on macOS and Ubuntu Linux. It uses a small, validated Electron IPC bridge and Pi's stdio JSONL RPC protocol; no local HTTP listener is opened. The macOS arm64 packaged app passed its fake-Pi end-to-end smoke test. An Ubuntu x64 package was cross-built on macOS, but has not yet been launched on Ubuntu; run the packaged smoke test there before treating Ubuntu runtime support as verified. Remote Linux and macOS hosts over SSH are described above. Other harnesses, Windows, in-app credential setup, and signed installers are not included. Browser-preview screenshots and implementation/verification notes are in [`review/`](review/) and [`docs/implementation-plan.md`](docs/implementation-plan.md).
