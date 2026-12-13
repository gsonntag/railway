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

## Develop and test

Requires Node.js 22.13 or newer and npm.

```sh
npm ci
npm run typecheck
npm test
npm run test:browser
```

`npm run dev` starts the browser preview. It is intentionally a mock workspace: it does not start Pi or run commands. `npm run desktop` builds the renderer and launches the local Electron app for development. `npm run package` creates an unpacked desktop app for the current operating system. On macOS, `npm run test:app` runs the packaged Electron smoke test; on a headless Ubuntu machine with Xvfb installed, use `xvfb-run -a npm run test:app`.

## Scope and platform checks

The local runner targets Pi on macOS and Ubuntu Linux. It uses a small, validated Electron IPC bridge and Pi's stdio JSONL RPC protocol; no local HTTP listener is opened. The macOS arm64 packaged app passed its fake-Pi end-to-end smoke test. An Ubuntu x64 package was cross-built on macOS, but has not yet been launched on Ubuntu; run the packaged smoke test there before treating Ubuntu runtime support as verified. Remote machines, other harnesses, in-app credential setup, and signed installers are not included in this first version. Browser-preview screenshots and implementation/verification notes are in [`review/`](review/) and [`docs/implementation-plan.md`](docs/implementation-plan.md).
