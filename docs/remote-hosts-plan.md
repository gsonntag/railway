# Plan: remote hosts over SSH with a background relay

**Status:** Proposed, not started. Requires [`session-persistence-plan.md`](session-persistence-plan.md) G1 to G4 to be done first: this plan extends its session cache, host field and last-known state.

## Objective

Let a Railyard session run on another machine reached over SSH. A small program on that machine, the **relay**, runs the Pi sessions there and keeps them going when Railyard disconnects, the laptop sleeps or Railyard quits. Railyard shows remote sessions from its cache, and connects to a host only when the user opens one of its sessions, unless the user turns on auto-reconnect.

## Decisions

Made by the user:
- **SSH is the only transport** in this plan. A future hosted ("prod") setup is described under [Future: hosted accounts](#future-hosted-accounts), and this plan must not block it.
- **Railyard installs and updates the relay** on each host over SSH.
- **Remote hosts can be Linux or macOS.**
- **Pi is the only agent**, on remote hosts as locally.

Defaults chosen for this plan (change them before starting if needed):
- **SSH through the system `ssh` program**, so the user's `~/.ssh/config`, keys, agent and `known_hosts` apply. Railyard runs it non-interactively (`BatchMode=yes`). Password, two-factor and unknown-host prompts are not answered in the app: Railyard says to run `ssh <host>` once in a terminal. Railyard stores only the host alias or `user@host`, never a secret.
- **The relay is a Node.js program**, bundled into one JavaScript file with no runtime dependencies beyond Node's standard library. The remote machine needs Node.js 22.13 or newer on the PATH of a non-interactive SSH session; Railyard checks for it and explains how to fix it.
- **No network port on the remote machine.** The relay listens on a Unix socket only reachable by its user. Railyard reaches it by running `railyard-relay connect` over SSH, which bridges that SSH session's stdin/stdout to the socket.
- **Pi runs on the remote machine with that machine's own Pi sign-in.** Railyard never copies credentials or environment variables to a host.
- **One relay per user per host**, shared by every Railyard client connected to that host.
- **Queued messages stay in Railyard** for now: a queued message is only sent while Railyard is connected. Moving the queue into the relay is a follow-up.
- **Quitting Railyard doesn't stop remote work.** Only Stop does. Local sessions keep their current behavior: quitting stops them.

## Scope

In scope:
- The relay: install, start, background running, session runner, event log, catch-up and shutdown.
- An SSH transport and host management in Railyard.
- One backend interface for local and remote hosts.
- Remote sessions in the UI: adding hosts, choosing a host and remote folder for a new session, opening sessions last seen working, reconnecting, stopping.
- An auto-reconnect setting, off by default.

Out of scope (follow-ups):
- The hosted, account-based setup.
- Agents other than Pi.
- Windows remote hosts and Windows clients.
- Password or two-factor SSH login inside the app.
- Port forwarding, file sync, or a remote file browser beyond choosing a project folder.
- A relay-side message queue.
- Pruning old relay event logs (logs are kept until the session is deleted; deleting sessions is itself a follow-up of the persistence plan).

## Architecture

```
Railyard (Electron main)
  HostRegistry
    LocalHost  ── Pi child processes on this computer
    SshHost    ── ssh <host> ~/.railyard/relay/current/railyard-relay connect
                    │  JSON lines over the SSH session's stdin/stdout
                    ▼
                 relay daemon (on the remote machine, one per user)
                    ├─ Unix socket ~/.railyard/relay/relay.sock (0600, folder 0700)
                    ├─ Pi child per session, in the session's folder, --session-id <id>
                    └─ ~/.railyard/relay/sessions/<id>/  metadata + events.jsonl
```

- **Shared runner.** The Pi-specific code in `electron/local-server.cjs` (starting Pi, RPC, translating Pi events into Railyard events, stop, the auth check) moves into `runner/`, a plain Node module with no Electron imports. The local host and the relay both use it, so Pi handling is the same in both places.
- **Event log.** The relay appends every Railyard event of a session (`turn_started`, `text`, `activity`, `settled`, `exit`, state changes) to `events.jsonl`, each with a sequence number that increases by one per session. This log is how Railyard catches up after being away.
- **Protocol.** JSON lines, one message per line, in both directions. The connection starts with `hello` carrying a protocol version and the relay version. After that:
  - requests: `inspect`, `check_auth`, `thinking_levels`, `list_directories`, `list_sessions`, `start_session`, `prompt`, `stop`, `subscribe`, `unsubscribe`, `ping`;
  - responses: matched to requests by ID;
  - events: carry `sessionId` and `seq`.

  `subscribe { sessionId, afterSeq }` first replays every logged event after `afterSeq` in order, then streams live events. The protocol doesn't depend on SSH, so a later transport carries the same messages.
- **Daemon lifetime.** `railyard-relay connect` starts the daemon if no live daemon answers on the socket, then bridges. The daemon detaches from the SSH session (new session ID, standard streams to a log file), so it survives the SSH connection closing. It exits after 30 minutes with no connected clients and no working session. Pi children of idle sessions are stopped after 15 minutes idle, and resumed with `--session-id` on the next prompt, which works because Pi saves sessions (persistence plan G1).
- **Railyard cache.** Remote sessions use the same cache as local ones, with `host: { "kind": "ssh", "id": "<host id>" }` and an added `lastSeq`. The state field keeps its "last known" meaning: a remote session cached as `working` is shown as "was working when you left", never converted to `interrupted` at launch.
- **Folder paths for remote hosts.** The local rule that the renderer never sends a path stays for this computer. For a remote host, the renderer sends a path string that only the relay interprets. The relay resolves it on its own machine, requires a directory, and Railyard's main process never touches its own filesystem with it.

## Goals and acceptance

### R1: Extract the Pi runner into a shared module

Move Pi session handling out of `electron/local-server.cjs` into `runner/` (CommonJS, Node standard library only). `LocalServer` keeps its public methods and behavior and delegates to the runner.

**Acceptance**
1. `runner/` loads in plain Node with no Electron available.
2. Local behavior is unchanged: every existing test passes without being edited, apart from import paths.

**Verification**
- New test that `require`s `runner/` in a plain Node process and drives a fake-Pi session to settlement.
- `npm test`, `npm run test:browser`, `npm run package && npm run test:app` pass.

### R2: Build the relay daemon and protocol

Add `relay/` with the daemon, the `connect` bridge, the event log and the protocol above, and a build step that bundles it into `dist-relay/railyard-relay.cjs` with a version and SHA-256 checksum file.

**Behavior**
- The daemon listens only on `~/.railyard/relay/relay.sock`. It creates `~/.railyard/relay/` with mode 0700 and the socket with 0600, and refuses to start if the folder is owned by another user or is accessible to group or others.
- Every request is validated (types, lengths, ID format), as in the existing IPC handlers. Unknown request types get an error response, not a crash.
- Two clients may be connected at once. Both receive a session's live events. Only one prompt can be active per session, enforced by the relay.
- Each session folder stores `meta.json` (ID, title, cwd, model, effort, state, created/updated times, last seq) and `events.jsonl`.
- On daemon start, sessions whose state was `working` but whose Pi child no longer exists (daemon crash or machine reboot) become `interrupted`, recorded with an event.
- `hello` with an incompatible protocol version is rejected with a message that names both versions.

**Acceptance**
1. Through the local test transport (below), a client can start a session, send a prompt, and receive `text`, `activity` and `settled` events with gap-free sequence numbers.
2. A client that disconnects mid-turn and reconnects with `subscribe { afterSeq: N }` receives exactly the events after N, in order, then live events, with no duplicates or gaps, including events that happened while it was away.
3. A second client connected at the same time receives the same live events. A prompt to a session that is already working is rejected.
4. Killing the daemon mid-turn and starting it again marks that session `interrupted`.
5. The daemon exits after its idle timeout. It does not exit while a session is working, even with no clients.
6. The daemon refuses to run with an insecure folder, and no TCP port is opened. The test checks the open listening sockets with `lsof` on macOS and `ss` on Linux.

**Verification**
- Tests in `relay/*.test.cjs`, added to `npm test`, using a **local test transport** that runs `railyard-relay connect` as a child process, with no SSH involved. Use the existing fake Pi with a configurable delay. Make the timeouts configurable through environment variables so the tests run in seconds. Each test runs a daemon in a temporary home folder.

### R3: Keep the relay running in the background on Linux and macOS

**Behavior**
- `connect` starts the daemon fully detached: a new session ID, no controlling terminal, standard streams to `~/.railyard/relay/relay.log`, which is rotated at 5 MB.
- On Linux, where `systemd-logind` may stop a user's processes at logout (`KillUserProcesses=yes`), the relay detects it with `loginctl show-user` and reports it. Railyard then tells the user to run `loginctl enable-linger`. Railyard never changes this setting itself.

**Acceptance**
1. On a real Linux host and a real macOS host: start a long fake-Pi turn over SSH, close the SSH connection, wait past the turn's end, reconnect. All events arrive, the turn shows as finished, and the Pi session file holds the full exchange.
2. The same holds after the client machine sleeps or loses network during the turn.
3. On a Linux host with `KillUserProcesses=yes` and no linger, Railyard shows the linger instruction instead of silently losing work.

**Verification**
- Manual run on at least one Linux host (Ubuntu 24.04 or newer) and one macOS host, each recorded in the execution record with OS version and architecture. A Linux sshd test container may stand in for the Linux host in automated runs, but the execution record must still say whether a real host was tested.
- For criterion 3, a container or VM with `KillUserProcesses=yes`.

### R4: Add the SSH transport and relay installation to Railyard

Add `electron/ssh-host.cjs`, which spawns the system `ssh` with `-T -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3` and an explicit remote command. Arguments are passed as an array, never through a local shell. Host aliases are validated against `^[A-Za-z0-9._@:-]{1,253}$`.

**Install and update**
- On connect, a short check over SSH reports OS, architecture, Node version, Pi version and the installed relay version.
- If the relay is missing or a different version, Railyard streams the bundled relay file over SSH stdin to `~/.railyard/relay/<version>/railyard-relay.cjs.partial`, checks its SHA-256 on the host, renames it into place and points `~/.railyard/relay/current` at it.
- A relay that is running an older version with a working session is not stopped. The new version is used when the old daemon exits after going idle. Until then, Railyard connects to the old daemon if its protocol is compatible, or shows "This host's relay is finishing work on an older version" if not.
- Missing Node, an unsupported Node version, missing Pi, an unsupported Pi version, unsigned Pi, an unreachable host, a refused key and an unknown host key each produce a specific message that says what to run.

**Acceptance**
1. Adding a fresh host installs the relay and reaches `ready`, with no prompt in the app.
2. Reconnecting to a host with the current relay version uploads nothing.
3. A corrupted upload (checksum mismatch) is deleted and reported, and the previous `current` stays in place.
4. A busy relay of an older version is not stopped by an update.
5. Each failure listed above produces its own message, and no SSH output is shown raw in the UI.
6. A host alias containing shell metacharacters, such as `a;rm -rf ~`, is rejected before `ssh` runs.

**Verification**
- Unit tests with a **fake `ssh`** script on the PATH that runs the requested remote command locally against a temporary home folder, covering criteria 1 to 6. The fake records its arguments so tests can assert the exact SSH options.
- Real-SSH check against one Linux and one macOS host (the R3 hosts), recorded in the execution record.

### R5: Put local and remote hosts behind one backend interface

Add a `HostRegistry` in the main process with `LocalHost` (wrapping the existing local runner) and `SshHost`. Both provide `inspect`, `checkAuth`, `thinkingLevels`, `chooseFolder` or `listDirectories`, `startSession`, `prompt`, `stop`, `subscribe` and connection-state events.

**Behavior**
- Hosts are saved in `<userData>/hosts.json` (`version`, then `id`, `label`, `alias` and `autoReconnect` per host). Host IDs are generated by Railyard. The cache refers to hosts by ID.
- Bridge methods become host-aware: `hosts.list()`, `hosts.add(alias, label)`, `hosts.remove(id)`, `hosts.connect(id)`, `hosts.disconnect(id)`, `hosts.listDirectories(id, path)`, and every session method takes the session's host from the cache, or a `hostId` for a new session. All of them go through `assertWorkspaceFrame` and validate input.
- Railyard does not connect to any host at launch. The setting in R7 is the only exception.
- When a connection drops, the host's sessions show `disconnected`. If a session of that host is open in the window, Railyard retries with backoff (2 s doubling to 60 s), and stops retrying when no session of that host is open.
- `lastSeq` is saved in the cache as events arrive. Subscriptions always resume from it.
- Removing a host is refused while the cache has a session last seen `working` on it, unless the user confirms. Removing a host never uninstalls the relay or deletes anything on the remote machine.

**Acceptance**
1. Launching Railyard with saved remote hosts opens no SSH connection. A process check finds no `ssh` child.
2. Opening a remote session connects only that session's host.
3. After a drop and a reconnect, the session's transcript matches the relay's event log exactly. The test compares a hash of the turns rebuilt from the full log with the cached turns.
4. Local sessions behave exactly as before. The existing smoke test passes unchanged.

**Verification**
- Unit tests of `HostRegistry` with the fake `ssh` and fake Pi for criteria 1 to 3, including a forced connection drop mid-turn.
- `npm run test:app` for criterion 4.

### R6: Show remote hosts and sessions in the UI

**Behavior**
- **Hosts:** a sidebar section lists hosts with a connection mark (connected, connecting, disconnected, needs attention). "Add host" takes an SSH alias or `user@host` and an optional label, then connects once to check and install.
- **New session:** the header's machine control ("This computer" today) becomes a host picker. For a remote host, the folder control opens a remote folder chooser built on `listDirectories`, starting at the remote home folder. It lists folder names only, and also accepts a typed path.
- **Session rows:** each shows its host label when it isn't on this computer.
- **Session last seen working:** opening it shows the transcript from the cache with the notice "Pi was working on this when you left. Connecting to <host>…", then streams the catch-up and live events. If the host can't be reached, the notice says so and offers Retry, and the cached transcript stays visible.
- **Stop:** works on remote sessions while connected. While disconnected, Stop is disabled with an explanation.
- **Quitting:** quitting Railyard with remote sessions working shows no prompt. Those sessions are marked "last seen working".

**Acceptance**
1. Add a host, start a remote session in a remote folder, send a message, and get a streamed reply.
2. Quit Railyard during a remote turn and wait for it to finish on the host. Relaunch: the session shows "last seen working" and no connection is made. Open it: it connects, catches up, and shows the finished reply.
3. With the host unreachable, opening that session shows the cached transcript and a clear error with Retry.
4. Stop ends a remote turn and the relay reports `stopped`.
5. The layout fits at 850 × 560 with hosts and remote sessions in the sidebar.

**Verification**
- Extend `electron/smoke.mjs` to use the fake `ssh` and fake Pi for criteria 1 to 5, taking screenshots at 1280 × 800 and 850 × 560.
- One manual pass of criteria 1, 2 and 4 against a real Linux host and a real macOS host, recorded in the execution record.

### R7: Add per-host auto-reconnect

A per-host setting, off by default: "Reconnect automatically when sessions were working". When it is on, Railyard connects to that host at launch only if the cache has at least one of its sessions last seen `working`, catches those sessions up, and disconnects once none of the host's sessions are open or working.

**Acceptance**
1. With the setting off for every host, launch makes no connection (R5 criterion 1 still holds).
2. With it on and a working session on that host, launch connects to that host only, and catches up without the user opening the session.
3. With it on and no working sessions on that host, launch makes no connection.

**Verification**
- Smoke-test cases with the fake `ssh` for criteria 1 to 3.

### R8: Document remote hosts and record the platform matrix

- README: requirements on the remote machine (SSH key access, Node.js 22.13+, Pi installed and signed in there), what Railyard installs and where (`~/.railyard/relay/`), how to remove it, the linger note for Linux, that remote work continues after quitting, and that the remote project folder is not a sandbox.
- Record the tested combinations as a table of client OS, host OS with version and architecture, Node version, Pi version, and which acceptance criteria were checked on that combination. Name only combinations that were actually tested.

**Acceptance:** The README covers every item above, and the platform table matches the execution record.

**Verification:** Review against the R1 to R7 execution records.

## Suggested commits

One commit per goal, R1 to R8, each passing `npm run typecheck`, `npm test` and `npm run test:browser`. Run `npm run package && npm run test:app` before the R5, R6 and R7 commits. Add an execution record section to this file that lists each goal's acceptance criteria with passed, failed, or not run and why, plus the host matrix. The plan is complete when every criterion has passed or is explicitly recorded as not run with a reason.

## Security

- **Reach:** the relay is reachable only by the same user on the same machine, through a Unix socket with 0600 permissions in a 0700 folder. SSH provides identity and encryption, and there is no TCP listener.
- **Remote capabilities:** the relay and Pi run as the remote user with that user's full access, the same "not a sandbox" rule as locally. The relay exposes no generic shell, file read or file write request. `list_directories` returns folder names only.
- **SSH command line:** Railyard builds it from validated parts and never through a local shell. The remote command is fixed, and only validated arguments are passed to it.
- **Secrets and logs:** no SSH keys, passwords or provider credentials are stored or forwarded. Relay logs and Railyard logs leave out prompts, replies and tool output, as the local runner already does for Pi's stderr.

## Risks

- **Node on the remote PATH.** Non-interactive SSH sessions often don't load the files that set up a user's PATH, and so may not find a Node installed through nvm or similar. The connection check must report what it found, and the README must show how to fix it. A self-contained relay binary that doesn't need Node is a possible follow-up.
- **Processes killed at logout** on some Linux setups (see R3).
- **Two clients on one session.** Both see the same events and only one prompt runs at a time, but neither client's queue knows about the other's. Acceptable for v1, and fixed by a relay-side queue later.
- **Event log size** grows with long sessions until session deletion exists.

## Future: hosted accounts

Not built here. The intended later setup:
- **Accounts:** users have Railyard accounts and sign in from the app.
- **Enrolling a host:** run a command on the host with a one-time enrollment link, such as `railyard-relay enroll <link>`, which ties that relay to the user's account. The host then appears in that user's app without SSH.
- **Connection:** the relay makes an outbound connection to a Railyard service, so it needs no inbound port or SSH. The app reaches the relay through that service.

To keep this possible, this plan must:
- keep the relay protocol independent of the transport (no SSH assumptions inside protocol messages);
- leave identity and authentication to the transport layer;
- use a host record whose `kind` can grow beyond `ssh`, for example `cloud`, with a host ID that doesn't encode an SSH alias;
- keep the relay's session state on disk independent of how clients connect;
- version the protocol from the first release.

When that work starts, it needs its own plan covering account and host enrollment, token lifetime and revocation, whether the service can read session traffic (end-to-end encryption between app and relay is preferred), multi-device access and billing boundaries.

## References

- [`session-persistence-plan.md`](session-persistence-plan.md): session cache, host field, last-known state
- [`implementation-plan.md`](implementation-plan.md): local runner and bridge security rules
- Pi `docs/rpc.md`, `docs/rpc-commands.md`, `docs/sessions.md`, `docs/cli.md`
- `ssh(1)` and `ssh_config(5)`: `BatchMode`, `ServerAliveInterval`
- `loginctl(1)`: `enable-linger`; `logind.conf(5)`: `KillUserProcesses`
