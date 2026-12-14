# Plan: hosts set themselves up

**Status:** Implemented on branch `host-setup-impl` (H0–H6), December 2026. See the [execution record](#execution-record). Builds on [`side-panel-plan.md`](side-panel-plan.md), whose local terminal H5 uses, and on [`pi-setup-sync-plan.md`](pi-setup-sync-plan.md), whose copy H4 offers.

## Objective

Adding or connecting a host should end with **Connected**, not with a message asking the user to go and fix something. Railyard checks everything a host needs and fixes as much as it can itself. It installs Node.js and Pi when they're missing or too old, and it handles every failure a fix exists for. It asks only when a choice needs the user's consent, opens a ready terminal only when a human has to type a secret, and explains only what can't be fixed from here.

## Decisions

Made by the user:
- **Resolve every failure case that can be resolved**, not just Node.js.
- **Install Pi by default** when it is missing or too old, the same way as Node.js.

Defaults chosen for this plan (change them before starting if needed):
- **Four kinds of resolution**, tried in this order:
  1. **Automatic:** the fix stays within the user's own account, needs no `sudo` and no secret, is checked (checksums, version checks) and can be undone. Railyard just does it and says what it did.
  2. **One click:** the fix is safe but needs consent, because it trusts something (a host key), moves credentials (Pi setup) or changes how the host behaves (linger). Railyard shows a button with what will happen.
  3. **Assisted:** a human must type a secret (a password, an account sign-in or `sudo`). Railyard opens a **terminal tab** with the exact command ready ([side panel](side-panel-plan.md) T2), and then retries the connection when the command exits. Before the side panel exists, it shows the command with a copy button.
  4. **Explain:** nothing can fix it from here (for example the host is unreachable). Railyard gives a specific message with the next step, as R4.5 already does.
- **Railyard never** runs `sudo` on its own. It never edits shell startup files (`.bashrc`, `.zshrc`, `.profile`) or replaces the system's Node.js or other system packages. It installs nothing outside `~/.railyard` except the Pi rules below.
- **Railyard-managed tools live in `~/.railyard`:**
  - Node.js in `~/.railyard/node/<version>/`
  - a Railyard-installed Pi in `~/.railyard/pi/<version>/`

  The relay records the absolute paths it uses, so the shell's PATH no longer matters. That rules out a repeat of `dev`, where non-interactive SSH found Ubuntu's Node v18 ahead of nvm's v22.
- **Pi:**
  - If a Pi of a supported version (1.9.1 or newer) is found anywhere (PATH, nvm/fnm/volta/asdf/mise global bins, `~/.pi/agent/bin`, `~/.local/bin`, Homebrew, `/usr/local/bin`), Railyard uses it.
  - If the Pi found is too old and was installed by a method that updates itself (`pi update --self` with Pi's managed install, or an npm global install), Railyard updates it and says so ("Updated Pi on dev from 1.0.4 to 1.10.0").
  - Otherwise Railyard installs its own Pi in `~/.railyard/pi`, using Pi's official installation method (confirmed in H3), run by the Node.js from H2.
  - Pi's own folder `~/.pi` (settings, sign-ins, sessions) is shared with any other Pi on that host. Railyard never deletes it.
  - Railyard never updates Pi while a Pi turn is running on that host.
- **Versions are pinned** in Railyard's source: Node.js (22 LTS) with each archive's SHA-256, and Pi's version with its package integrity hash. Updating them is a normal code change.
- **A host's setup is recorded** in `hosts.json`: the Node.js and Pi paths and versions in use, and whether Railyard installed them. The host panel shows this.
- **Remove Railyard from this host** is a host panel action. It stops the relay and deletes `~/.railyard` on the host: the relay, Railyard's Node.js and Railyard's Pi. It leaves `~/.pi` alone and says so.

## Every failure case and its resolution

| Check | Failure | Resolution |
|---|---|---|
| Reach | Host name doesn't resolve, connection timed out, refused | **Explain**, with a separate message for each. Retry with backoff (R7). |
| SSH sign-in | Key refused | **Assisted:** `ssh-copy-id <host>`, which asks for the password once. If the SSH agent has no keys loaded, say so and offer `ssh-add` (`--apple-use-keychain` on macOS). |
| SSH sign-in | Needs a password or 2FA every time (BatchMode can't) | **Assisted:** the same `ssh-copy-id`. If that's not possible, explain how to set up a key. |
| Host key | Unknown host (first connection) | **One click:** fetch the key with `ssh-keyscan` and show its SHA256 fingerprint with "compare it with the host's". On accept, connect once with `StrictHostKeyChecking=yes` and a temporary known_hosts holding only the shown keys, then Railyard appends the one verified key to the user's known_hosts (see Deviations, review fix). |
| Host key | **Changed** host key | **Never automatic.** Warn that this can mean an attack. If the user knows the host was rebuilt, **assisted:** `ssh-keygen -R <host>`, then the one-click accept above. |
| Platform | Not Linux or macOS, unsupported CPU, musl/Alpine | **Explain.** |
| Node.js | Missing, or older than 22.13 on PATH | **Automatic:** search nvm, fnm, volta, asdf, mise, Homebrew `node@22` and `/usr/local` for the newest Node.js that is 22.13 or newer. If none is found, install Railyard's own (H2). |
| Node.js | Can't download (no curl/wget, no internet) | **Automatic:** download on this computer, check the pinned SHA-256 and upload over SSH. |
| Pi | Missing | **Automatic:** install Railyard's Pi (H3). |
| Pi | Older than 1.9.1 | **Automatic:** update it in place if it updates itself, otherwise install Railyard's Pi. Wait while a turn is running. |
| Pi | Can't install Railyard's Pi: npm on the host can't reach the registry, a package fails its integrity check, no npm next to the Node.js used, that Node.js is older than Pi's 22.19, or not enough disk space | **Explain**, with a separate message for each (H3). Nothing half-installed is left. No upload fallback: Pi is 123 npm packages, not one archive. |
| Pi | Not signed in, or no models | **One click:** *Copy Pi setup from this computer…* ([pi-setup](pi-setup-sync-plan.md)). Account sign-ins are **assisted:** `ssh -t <host> pi auth login <provider>`. |
| Pi's environment | Settings Pi needs (for example `AZURE_OPENAI_BASE_URL`, or tools on PATH) are only set in interactive shell files, so Pi works in the user's terminal but not under the relay. Real case on `dev`: every turn failed with Azure's "base URL is required". | **Automatic:** the relay resolves the user's shell environment the way VS Code Remote does. It runs `$SHELL -ilc` with stdin from `/dev/null`, a 10 s timeout and markers around an `env -0` dump, and starts Pi with that environment. The environment is never logged and never sent to Railyard. It is resolved again when the relay starts and by a **Reload environment** host action. If it fails, the relay falls back to the plain SSH environment and **explains** why. |
| Pi works | Signed in, but a provider setting is missing or wrong, so Pi fails on the first prompt | **Explain:** show Pi's own error in the transcript and the banner (H0). A **Test Pi** host action sends a one-word prompt with the default model and shows the result. |
| Logout | logind kills user processes, linger off | **One click:** "Keep work running after you log out of <host>" runs `loginctl enable-linger`. If that's refused, **assisted:** `sudo loginctl enable-linger <user>`. Until then, the `systemd-run --user` fallback from R3 applies where it works. |
| Relay folder | Wrong permissions, but owned by the user | **Automatic:** `chmod 700` / `600` and say so. |
| Relay folder | Owned by someone else | **Explain** (possible tampering). Never touch it. |
| Relay install | Checksum mismatch | **Automatic:** retry the upload once, then **explain**. |
| Relay | Doesn't start | **Automatic:** start it once more. Then **explain**, showing the last lines of `relay.log`, which never contains prompts or replies. |
| Relay | An older version is busy | Existing behaviour: use it, and replace it when it goes idle. |
| Disk | Not enough space for Node.js or Pi | **Explain** with the space needed and the space free. Check before downloading. |
| Git (side panel) | `git` missing on the host | **Assisted:** the package manager command for the host's OS (`sudo apt install git`, `xcode-select --install`, …). |

Any failure not in this table is a bug: it gets a generic message plus a log line, and an entry here.

## Architecture

Setup is an ordered list of **steps**, run in main for each host:
1. reach
2. host key
3. sign-in
4. platform
5. Node.js
6. relay files
7. relay install
8. Pi
9. Pi sign-in
10. linger
11. relay start

Each step has three parts:
- `check`: read-only, returns `ok`, or the failure from the table.
- `fix`: automatic only.
- `action`: for one-click and assisted fixes, what the UI offers.

After a fix, the step's `check` runs again. Steps report progress events that the host row shows as a checklist.

Everything that runs on the host is a fixed script sent over stdin (like the R4 check), with validated values only.

## Goals and acceptance

### H0: Show Pi's own error

Today a failed turn shows only "This response did not finish". Pi's assistant message carries `stopReason: "error"` and an `errorMessage` (for example "Azure OpenAI base URL is required…"). Carry that message through the runner, the relay log event and the cache, and show it under the turn and in the banner, at most 500 characters. Both local and remote sessions need this.

**Acceptance**
1. A fake Pi turn that fails with an error message shows that message, locally and on a remote host, including after a relaunch from the cache.
2. Error text is never written to `relay.log` or console output.

### H1: The setup checklist

Build the step runner, the progress events and the host row's checklist UI. The checklist shows each step as ✓, a spinner, ⚠ with its action button, or ✕ with its message. Move the existing R4 checks into steps without changing their messages.

**Acceptance**
1. Every R4.5 case still gives its own message, now on the right step.
2. A fresh fake host shows the steps ticking in order, ending at Connected.
3. Every step's `check` is read-only. Running only the checks against a fixture host leaves its files byte-identical (hashed before and after).
4. The checklist fits at 850×560 and works with the keyboard alone.

### H2: Node.js

Search for a usable Node.js and install a private one when none is found, as described in the table. Record the path, and have the relay's launcher always use it.

**Acceptance**
1. With nvm's v22 present and v18 first on PATH (the real `dev` case), the host connects with no download and uses nvm's Node.js.
2. A host with no Node.js gets Railyard's Node.js (from a local fixture archive in tests) and connects. Reconnecting downloads nothing.
3. A corrupted archive is deleted and reported. With downloads blocked, the upload from this computer works.
4. The system Node.js and the shell startup files are untouched (hashed before and after).
5. Only the newest two Railyard Node.js versions are kept.

### H3: Pi

First, confirm Pi's official installation and update methods from Pi's own documentation or package source, and record them. Today this Mac uses Pi's managed install, and `dev` uses the npm package `@earendil-works/pi-coding-agent`. Then:
- search for Pi
- update it in place or install Railyard's own, as described in Decisions
- pin the version and integrity hash
- never update while a turn is running

**Acceptance**
1. A host with no Pi gets Railyard's Pi and reaches the Pi sign-in step.
2. A host with Pi 1.0.4 installed by npm is updated in place, and the result says so. One installed another way gets Railyard's Pi.
3. An update waits while a turn is running on that host, then runs.
4. A Pi of a supported version anywhere in the search list is used as is.
5. `~/.pi` is never deleted or rewritten by any of this.

### H4: One-click fixes

Add the one-click fixes: host key acceptance (unknown keys only, with the fingerprint shown), linger, and *Copy Pi setup from this computer…* hooked to the Pi sign-in step.

**Acceptance**
1. An unknown host key shows the right fingerprint. Accepting it adds the host to `known_hosts` and connects, and declining leaves `known_hosts` untouched.
2. A **changed** host key is never accepted by any button. Only the assisted `ssh-keygen -R` path is offered, with the warning.
3. Linger: enabling succeeds on the container, and a refusal falls back to the assisted `sudo` command.
4. A host whose Pi isn't signed in reaches Connected after the Pi setup copy, with no other step.

### H5: Assisted fixes

For each assisted case in the table, a button opens a local terminal tab running the exact command. When the command exits, Railyard runs the failed step again. Without the side panel, the command is shown with a copy button.

**Acceptance**
1. A refused key opens `ssh-copy-id <host>`. After it succeeds (fake ssh in tests, a password-only container user in the real check), the host connects.
2. Each assisted command is built from validated values only, and is shown exactly as it will run.
3. Railyard never types into the terminal on the user's behalf, and never reads or stores what the user types there.

### H6: The remaining cases, removal and documentation

Do the following:
- Add the explain-only messages (disk space, unsupported platform, relay folder owned by another user, relay that won't start, with its log lines).
- Add **Remove Railyard from this host**.
- Update the README and the Security section of `remote-hosts-plan.md`.
- Write an execution record.

**Acceptance**
1. Each explain-only case has its own message.
2. Removal stops the relay and deletes `~/.railyard` but not `~/.pi`. Adding the host again sets it up from scratch.
3. **End-to-end:** a fresh Ubuntu container with only `sshd`, `curl` and an authorized key (no Node.js, no Pi) reaches Connected. The only user actions are accepting the host key and copying the Pi setup. A real Pi prompt then gets a reply, using a throwaway or low-limit key, or is recorded as not run.
4. The same end-to-end run on macOS as a host, when one is reachable. Otherwise record it as not run.

## Verification

- Add a fake-ssh host for each table row (extend `tests/fake-ssh.cjs`'s alias prefixes): `nvmnode`, `nodl`, `noinet`, `oldpi-npm`, `nopi`, `insecure`, `foreign-owner`, `nospace`, `hostkey-new`, `hostkey-changed`, `password-only`, `lingerfix`, and so on. Unit tests cover each one, and H1's read-only check runs against all of them.
- Do the real checks on the sshd containers (fresh Ubuntu, plus an Alpine one for the musl message).
- Use the full gate as in the other plans: one commit per goal (H0 first), each passing `typecheck`, `test` and `test:browser`. Run `package` + `test:app` (`xvfb-run -a` on Linux) before the H2, H3, H4, H5 and H6 commits.

## Security

- **Automatic fixes stay within the user's account**, are checked by hash or version, and never use `sudo`, edit shell startup files or replace system packages.
- **Trust decisions are the user's:** host keys are accepted only by a click after seeing the fingerprint, and a changed key is never accepted by Railyard.
- **Secrets are typed by the human** in a terminal Railyard opens. Railyard never sees, logs or stores them.
- **Downloads are pinned and verified** (SHA-256 for Node.js, the integrity hash for Pi) before anything runs.
- **Nothing runs on the host except fixed scripts with validated values**, as in R4.

## Execution record

Built goal by goal on `host-setup-impl`, one commit per goal (H0 first; H6 in two parts, code then documentation and real checks). The subsections below record the environment, every acceptance criterion's result, the real checks, and the decisions this plan didn't cover.

### Platforms

Updated at the end of the final job ([`final-plan.md`](final-plan.md)).

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed | The user, on a real Mac, branch `macos-fixes-mac` (up to `c309653`): unit and browser tests and the packaged app's smoke tests (local, and remote hosts through the fake `ssh`), including the fake-ssh host tests (H1 to H6); the symlinked-home fix `34d6488` was found there |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`typecheck`, `test`, `test:browser`, `package`, `xvfb-run -a npm run test:app`), real `ssh` to Docker sshd containers, and real Pi 1.10.0 with Azure (below). |
| Linux x64 (Ubuntu packaged smoke under qemu) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

### Environment

- **This computer:** Ubuntu 24.04.4 LTS aarch64 (Oracle Cloud VM, 4 cores), Node.js v22.22.2, Electron 45.7.0, OpenSSH 9.6p1, Docker 29.4.2, Xvfb for the packaged app. Local Pi 1.10.0 (npm global).
- **Fake hosts:** `tests/fake-ssh.cjs` plays `ssh`, `ssh-keyscan`, `ssh-copy-id` and `ssh-add`. Each alias prefix is one case from the failure table (`nvmnode`, `nodl`, `noinet`, `oldpi-npm`, `nopi`, `insecure`, `foreign-owner`, `nospace`, `hostkey-new`, `hostkey-changed`, `password-only`, `lingerfix`, `shellenv`, …). The hosts run in temporary folders with a temporary HOME. Node.js and Pi come from local fixtures (`RAILYARD_TEST_NODE_DIST`, `RAILYARD_TEST_PI_DIST`, `file://` only), so tests never reach nodejs.org or npm. Pi is `tests/fake-pi.cjs`.
- **Real hosts:** sshd containers on the private Docker network `railyard-test-net`, reached with the system `ssh`, a throwaway key and a temporary `ssh_config` and `known_hosts`:
  - `railyard-host1` and `railyard-host3`: Ubuntu 24.04.5 LTS aarch64 with systemd and logind (`tests/real-ssh/Dockerfile`).
  - `railyard-fresh1` and, for the end-to-end run, a new `railyard-fresh2`: image `railyard-fresh-host:24.04`, Ubuntu 24.04.5 LTS aarch64 with only `openssh-server` and `curl`, no systemd, no Node.js, no Pi.
  - `railyard-alpine1`: Alpine 3.25 aarch64 with only `openssh`, built for the musl check.
  - `railyard-shells-h6`: a throwaway container with zsh and fish for the shell-environment tests.
  - Containers created for a check were removed afterwards.
- This computer's `~/.ssh` and `~/.pi` were never used or changed by tests. The real checks hashed them before and after.
- **Gates:** every goal commit passed `npm run typecheck`, `npm test` and `npm run test:browser`; `npm run package` and `xvfb-run -a npm run test:app` ran before the H2–H6 commits, as Verification asks. The H1 gate ran under heavy load and three tests failed there and passed alone (see Open problems).

### Results

| Criterion | Result | How it was verified |
|---|---|---|
| H0.1 Pi's error shown, locally, remotely, after relaunch | Passed | Unit tests (`runner/pi-runner.test.cjs`, `relay/relay.test.cjs`, `electron/hosts.test.cjs`, `electron/session-store.test.cjs`, `electron/local-server.test.cjs`), browser test `tests/pi-error.spec.ts`, packaged smoke (`electron/smoke.mjs` local with relaunch, `electron/smoke-remote.mjs` remote) with fake Pi's provider error. |
| H0.2 Error text never in `relay.log` or console | Passed | `relay/relay.test.cjs` reads `relay.log`; both packaged smokes check the console. The end-to-end run checked `relay.log` and the console for the marker key and the base URL. |
| H1.1 Every R4.5 case keeps its own message, on the right step | Passed | `electron/host-setup.test.cjs`, fake ssh. |
| H1.2 A fresh fake host ticks through the steps to Connected | Passed | `electron/host-setup.test.cjs`, `tests/host-checklist.spec.ts`, packaged smoke. Real: `railyard-fresh2` (end-to-end run). |
| H1.3 Checks are read-only (files hashed before and after) | Passed | `electron/host-setup.test.cjs` runs checks only against every fixture host and compares hashes. |
| H1.4 Checklist fits 850×560 and works with the keyboard | Passed | `tests/host-checklist.spec.ts` at 850×560, keyboard only; screenshot `review/host-checklist-850x560-*.png`. |
| H2.1 nvm's v22 used over `/usr/bin/node` v18, no download | Passed | `electron/host-node.test.cjs`, fake `nvmnode` host built like `dev`. The real `dev` was not used. |
| H2.2 No Node.js → Railyard's Node.js; reconnect downloads nothing | Passed | Fake ssh with the fixture archive. Real: `railyard-fresh1` and `railyard-fresh2` downloaded real v22.24.0 from nodejs.org; reconnecting on `railyard-fresh1` installed nothing. |
| H2.3 Corrupted archive deleted and reported; upload when downloads are blocked | Passed | Fake ssh (`nodl`, `noinet`, corrupted fixture). Real: an offline container got Node.js by upload from this computer. Corruption: fake ssh only. |
| H2.4 System Node.js and shell startup files untouched | Passed | `electron/host-node.test.cjs` hashes them. |
| H2.5 Only the newest two Railyard Node.js versions kept | Passed | `electron/host-node.test.cjs`, fake ssh. |
| H3.1 No Pi → Railyard's Pi, then the Pi sign-in step | Passed | Fake ssh (fixture Pi, real `npm ci` offline). Real: `railyard-fresh1` (8 s, 169 MB) and `railyard-fresh2`. |
| H3.2 npm Pi 1.0.4 updated in place, result says so; other kinds get Railyard's Pi | Passed | Fake ssh. Real: `railyard-fresh1`, "Updated Pi on railyard-fresh1 from 1.0.4 to 1.10.0." The other-kind case: fake ssh only. |
| H3.3 Update waits for a running turn, then runs | Passed | `electron/host-pi.test.cjs`, fake Pi turn held open with a file. |
| H3.4 A supported Pi anywhere in the search list is used as is | Passed | `electron/host-pi.test.cjs`, fake ssh. |
| H3.5 `~/.pi` never deleted or rewritten | Passed | Fake ssh hashes. Real: `railyard-fresh1`, `~/.pi` hashed before and right after the Pi step. |
| H4.1 Unknown key: right fingerprint; accept adds it and connects; decline writes nothing | Passed | `electron/host-fixes.test.cjs`, packaged smoke. Real: `railyard-fresh1` and `railyard-fresh2`, fingerprints equal to `ssh-keygen -lf` of the host's key files, temporary `known_hosts`. |
| H4.2 A changed key is never accepted; only `ssh-keygen -R` is offered | Passed | `electron/host-fixes.test.cjs`. Real: `railyard-fresh1`, temporary `known_hosts` stayed byte-identical. |
| H4.3 Linger enabled; a refusal falls back to the `sudo` command | Passed | Fake ssh. Real: `railyard-host3` enabled with polkitd; `railyard-host1` refused, and the `sudo` command (run as root in the container) worked. Later (2026-12-14) the assisted `sudo loginctl enable-linger` ran for real in a terminal on `railyard-linger1` and the host connected (*Assisted terminals for real*). |
| H4.4 Pi not signed in → Connected after the Pi setup copy only | Passed | `electron/host-fixes.test.cjs`, packaged smoke. Real: `railyard-fresh2` in the end-to-end run, with a marker key. |
| H5.1 Refused key → `ssh-copy-id`, then the host connects | Passed | `electron/host-assist.test.cjs` (real node-pty, fake `ssh-copy-id`), `tests/host-assist.spec.ts`, packaged smoke. Real: password-only user `pwuser` on `railyard-fresh1`. |
| H5.2 Commands built from validated values, shown exactly as run | Passed | `electron/host-assist.test.cjs` feeds every shown line through `sh` and gets the same array; hostile values are refused. |
| H5.3 Railyard never types into the terminal or reads it | Passed | `electron/host-assist.test.cjs`: host setup's only call on the terminal service is one `open`, and it gets only the exit code. |
| H6.1 Each explain-only case has its own message | Passed | `electron/host-maintenance.test.cjs`, fake ssh (disk space, unsupported OS and CPU, musl, foreign relay folder, relay that won't start with its log lines). Real: Alpine container, `unsupported_musl`. |
| H6.2 Removal stops the relay, deletes `~/.railyard`, keeps `~/.pi`; adding again starts from scratch | Passed | `electron/host-maintenance.test.cjs`, `tests/host-maintenance.spec.ts`, packaged smoke. Real: `railyard-fresh2` in the end-to-end run. |
| H6.3 Fresh Ubuntu → Connected with only the host-key accept and the Pi setup copy; a real prompt gets a reply | Passed | Real: `railyard-fresh2`, `tests/real-ssh/host-setup-e2e.cjs` (below, marker key). Real prompt (2026-12-14): `railyard-realpi1`, `tests/real-ssh/real-pi-e2e.cjs` with this computer's real Azure setup, `azure/gpt-6.2-sol` replied (see [Real Pi end-to-end check](#real-pi-end-to-end-check)). |
| H6.4 The same on a macOS host | Not run | No macOS sshd host available. The fake-ssh host tests ran on the user's Mac, where the relay runs on macOS. |

### Real end-to-end check (H6.3)

`node tests/real-ssh/host-setup-e2e.cjs railyard-fresh2 172.29.0.21`, run twice, each time on a new container (the first run's own `pi auth check` call lacked Node.js on PATH; the script was fixed). The second run is recorded here. It goes through Railyard's own `HostRegistry` (the code the host panel calls), with a temporary data folder.

- **The host.** A new container from `railyard-fresh-host:24.04`, with new host keys: Ubuntu 24.04.5 LTS aarch64, `curl` present, no `node`, no `pi`, a home with only `.bash_logout`, `.bashrc`, `.profile` and `.ssh`. The script made a new key pair and authorized it, a new throwaway `ssh_config` and an empty `known_hosts` under `/tmp`.
- **This computer's Pi setup.** A temporary `PI_CODING_AGENT_DIR` holding only an `azure` API key `sk-RAILYARD-MARKER-<random>`, not a real key. The registry got no `AZURE_*` or other variables from this computer.
- **Add host.** Stopped at the host key step with *Check and trust the host key…*. `known_hosts` stayed empty.
- **User action 1: Trust and connect.** The three fingerprints shown (ED25519, ECDSA, RSA) equalled `ssh-keygen -lf` of the container's key files. After the click, `ssh` wrote one `known_hosts` line, for the ED25519 key shown.
- **Automatic, about 11 s:** "Installed Node.js v22.24.0 in ~/.railyard/node." (from nodejs.org) and "Installed Pi 1.10.0 in ~/.railyard/pi." (real npm registry). Linger passed (the container has no systemd-logind), and so did the relay folder, relay install and relay start. The run stopped at Pi sign-in (`pi_no_models`) with *Copy Pi setup from this computer…*.
- **User action 2: Copy.** The plan had one row, `azure`, checked. After the copy the host was **Connected**, with all 11 checks passed and the shell environment loaded (bash). `pi auth check --provider azure` on the host said `ready`.
- **No other user action.** The script asserts the actions were exactly these two.
- **Test Pi** with the marker key: Pi's own error, "Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, …". This is the `dev` case.
- **Shell environment, for real.** `export AZURE_OPENAI_BASE_URL=https://example.invalid` was appended to the user's `~/.bashrc`, below Ubuntu's "not interactive → return" guard. A plain `ssh` command did not see the variable. After **Reload environment** the host panel said Pi uses the login shell's environment (bash). Test Pi's error became "Connection error.: getaddrinfo ENOTFOUND example.invalid", so Pi used the base URL from the shell. No environment value was printed. `.bashrc` was restored (same hash), and after a reload Test Pi again said the base URL is required.
- **Nothing leaked.** The marker key and the base URL were not in `relay.log`, `hosts.json` or the console output.
- **Remove Railyard from this host:** `~/.railyard` gone, the relay stopped, `~/.pi` unchanged (hashed). **Connect** then set the host up from scratch in 11 s (Node.js and Pi installed again) and reached Connected.
- The whole run took 45 s. This computer's `~/.ssh` and `~/.pi` setup files had the same hashes before and after. The container was removed afterwards.
- **A real prompt reply** was not run in this run (marker key). It was run later with a real key: see the next section.

### Real Pi end-to-end check

`node tests/real-ssh/real-pi-e2e.cjs railyard-realpi1 172.29.0.31`, 2026-12-14, on a new container from `railyard-fresh-host:24.04` on `railyard-test-net` (the first two runs found harness problems: a fresh real Pi says `pi_no_models`, not `pi_signin`, and the harness had no open session, so the 10 s idle disconnect closed the relay during `apt-get install git`; the script now calls `openSession` as the window does). The third run is recorded. It goes through Railyard's own `HostRegistry`, `RemoteTerminals`, `terminals:*`, `git:*`, `git:commit-message` and `hosts:open-fix-terminal` handlers, with a temporary data folder, a new key pair, a throwaway `ssh_config` and an empty `known_hosts` under `/tmp`.

- **This computer's real Pi setup is the source.** The copy's local end is the real `~/.pi/agent` (read only, through `localCopyEnd`), and the registry's environment has only `PATH`, a temporary `HOME`, the ssh config and `AZURE_OPENAI_API_KEY` / `AZURE_OPENAI_BASE_URL` (no `ANTHROPIC_*` or other variables). This computer's Pi 1.10.0 ran only inside the copy's own temporary folders. `auth.json`, `settings.json` and `models-store.json` in `~/.pi/agent` (there is no `models.json`) and `~/.ssh` had the same hashes before and after all runs.
- **Add host → Trust and connect** (fingerprints equal `ssh-keygen -lf` on the container) → automatic, 12 s: Node.js v22.24.0 and Pi 1.10.0 installed, relay started, stopped at Pi sign-in with **`pi_no_models`** (a fresh real Pi has no provider, so it lists no models) and *Copy Pi setup from this computer…*.
- **Copy.** Plan rows: `azure/key` will_add (checked), `azure/baseUrl` will_add (checked), `openai-codex` account (no checkbox); selection will_add, 3 models. Only the `azure` rows were applied. Result: added `azure`, selection `added`, refresh `connected`; all 11 steps passed, 20 s from Add host. The only user actions were the host-key accept and the copy.
- **On the host:** `auth.json` holds only `azure`, and its key equals this computer's (compared in memory, never printed); `models.json` has `providers.azure.baseUrl` equal to this computer's `AZURE_OPENAI_BASE_URL` and no model definitions; `settings.json` `enabledModels` is `azure/gpt-6.2-sol`, `azure/gpt-6-luna`. This computer's third entry, `azure/grok-4.7`, and its default `openai/gpt-5.5` were left out, since Pi there doesn't know them. The host's catalog (`inspect`, what the picker lists) is ready with 2 azure models, both selection entries are in it, and no entry names an unknown model. Modes 700 for the folder, 600 for every file. `pi auth check --provider azure`: ready.
- **Real prompt.** A remote session in a new folder `~/realpi-work-<tag>`, model `azure/gpt-6.2-sol`, thinking low: "Reply with the word ok and nothing else." settled without failure, reply 2 characters, "ok".
- **Nothing leaked.** The key and the base URL were not in `relay.log`, `hosts.json`, the captured console or the printed results.
- **Cleanup.** `~/.pi` (with the key) was deleted on the host, then the container (with its volumes) and `railyard-test-net` were removed.
- Side-panel steps of the same run (edit, Diff, AI message, commit, push, terminal across a restart): `side-panel-plan.md`, *End-to-end check with real Pi*. Real prompts in all runs: at most 5, each one line (run 1: none; run 2: 2, the second cut off by the idle disconnect; run 3: 3, including one AI commit message). Test Pi was not used.

### Assisted terminals for real (2026-12-14)

- **`pi auth login`.** On `railyard-realpi1` at `pi_no_models` the app offers no sign-in (it needs a provider name, which only `pi_signin` gives), so `hosts:open-fix-terminal` refused with "doesn't need this fix now". The script then built the command with the same code (`SshHost.assistedCommand('pi_login', …)` with the recorded Node.js and Pi paths, provider `openai-codex`, the account the copy dialog names) and opened it with `TerminalService.open` on this computer (node-pty, real `ssh -t`): `ssh -t <Railyard's options> -F <temp config> railyard-realpi1 env PATH=/home/railyard/.railyard/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin /home/railyard/.railyard/pi/1.10.0/node_modules/.bin/pi auth login openai-codex`. It showed "Open this URL to sign in:", an `https://auth.openai.com/oauth/authorize?…` URL, "A browser window should open. Complete login to finish.", the hint to use `--no-browser` for a device code, and "Complete login in your browser, or paste the authorization code / redirect URL here: (http://localhost:1455/auth/callback):". Nothing was typed; Ctrl-C ended it with exit code 1 and the host's `~/.pi` got no key.
- **`sudo loginctl enable-linger`** (`node tests/real-ssh/sudo-linger-check.cjs <folder> railyard-linger1`): a container from `tests/real-ssh/host.sh up railyard-linger1 172.29.0.32 kill` (`railyard-test-host:24.04`, KillUserProcesses=yes, no polkit), where root installed `sudo` 1.9.15p5 and added `railyard ALL=(root) NOPASSWD: /usr/bin/loginctl` (neither image has sudo). Add host stopped at `linger`; the one-click fix was refused and offered the sudo command; `hosts:open-fix-terminal` ran `ssh -t <Railyard's options> -F <temp config> railyard-linger1 sudo loginctl enable-linger railyard` in a node-pty terminal (it showed only "Connection to 172.29.0.32 closed."), exit 0. Setup then ran again by itself: linger and every later step passed, Connected, and logind recorded linger for `railyard`. Linger was disabled and the container removed afterwards.

### Alpine (musl)

A minimal image (`alpine:latest` plus `openssh`, a user with an authorized key) on `railyard-test-net` as `railyard-alpine1`. After a one-click host key accept with a temporary `known_hosts`, `SshHost.connect` stopped at the platform step: `unsupported_musl`, "railyard-alpine1 runs a musl-based Linux such as Alpine, which Node.js has no official build for, so Railyard can't install the Node.js its relay needs. Install Node.js 22.13 or newer there with its package manager (on Alpine: apk add nodejs npm), then retry." Nothing was written in the user's home there. The container and image were removed.

### H3: Pi install methods

Confirmed from Pi's own package and installer, not guessed. Sources: the Pi 1.9.1 package (`@earendil-works/pi-coding-agent`, unpacked from npm), Pi's installer script `https://pi.dev/install.sh` (read, never run), Pi's installer release files `https://pi.dev/api/installer/releases/{latest,1.10.0/package.json,1.10.0/package-lock.json}`, `npm view @earendil-works/pi-coding-agent`, and `pi --help` / `pi update --help` of Pi 1.10.0 (npm global on this computer; `pi update` was not run).

**Official installation methods** (`README.md` "Getting started", `docs/quickstart.md` "1. Install Pi"):
- **Pi's installer** (recommended): `curl -fsSL https://pi.dev/install.sh | sh`. "The installer pins all dependencies and updates Pi with `pi update`." `install.sh` downloads the release's `package.json` and `package-lock.json` (lockfile version 3) from `https://pi.dev/api/installer/releases/<version>/`, checks that they name that Pi version, and runs `npm ci --ignore-scripts --min-release-age=0 --omit=dev --include=optional --no-fund --no-audit` in a staging folder. It checks the staged `node_modules/.bin/pi --version`, then moves the release to `~/.pi/agent/install/releases/<version>/`, writes `~/.pi/agent/install/current-version`, the marker `~/.pi/agent/install/managed-install.json` (`{"kind":"pi-managed-install","schemaVersion":1,"layout":"releases-v1"}`) and the launcher script `~/.pi/agent/bin/pi`. The launcher reads `current-version`, puts `${XDG_DATA_HOME:-~/.local/share}/pi-node/current/bin` first on PATH when the installer installed Node.js there, exports `PI_MANAGED_INSTALL_ROOT=~/.pi/agent/install` and execs the release's `node_modules/.bin/pi` (`install.sh` `write_managed_install_launcher`).
- **npm**: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`, "which does not pin transitive dependencies". Pi "does not require dependency lifecycle scripts".
- **Nix**: `nix profile add github:earendil-works/pi/stable`; "`pi update` cannot update a Nix installation".
- Requirement: "Pi requires Node.js 22.19 or newer" (`package.json` `"engines": {"node": ">=22.19.0"}`). The npm package has no `npm-shrinkwrap.json` (checked in the 1.10.0 tarball), so only the installer's lockfile pins dependencies.

**Official update methods** (`docs/cli.md` "Update", `pi update --help`, `dist/config.js`, `dist/package-manager-cli.js`):
- `pi update` updates Pi only; `pi update --self`, `pi update self` and `pi update pi` are aliases. The target is pi.dev's latest release (`dist/utils/version-check.js`, `https://pi.dev/api/latest-version`), not a chosen version.
- Managed install (`PI_MANAGED_INSTALL_ROOT` set by the launcher, with a valid marker): `runManagedSelfUpdate` fetches that release's `package.json` and `package-lock.json` from pi.dev, runs `npm ci --ignore-scripts --omit=dev --include=optional` in `~/.pi/agent/install/staging/update-*`, checks `pi --version`, moves it to `releases/<version>` and rewrites `current-version`. It keeps the old release.
- npm global (`detectInstallMethod` → `npm` when Pi's path contains `/node_modules/`, and the package is under `npm root -g`, or `<prefix>/lib/node_modules` inferred from the path, and writable): `npm [--prefix <prefix>] install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent@<latest>`.
- pnpm, yarn and bun globals have their own commands; Nix, a bun binary and unknown installs cannot update themselves (`PI_SELF_UPDATE_COMMAND` or the `selfUpdateCommand` setting can name one).

**Pinned:** Pi **1.10.0**, the version current on npm (`dist-tags.latest`, published 2026-12-11) and at pi.dev's installer (`releases/latest`), and at least 1.9.1. npm `dist.integrity` `sha512-9300XHCA+1ZeRH8QeDhA2JVKhDhRAtyUZ5/goIzDMy0dfmNH+K4/wtLZczrSy10KyULW3c2a6E8XLmHqr6rArg==`, which matches the tarball downloaded with `npm pack`. Railyard ships Pi's installer `package.json` and `package-lock.json` for 1.10.0 in `electron/pi-release.json`. pi.dev's lockfile leaves out the integrity of the eight `@earendil-works/*` packages; Railyard fills them in from pi.dev's release metadata, each checked equal to `npm view <package>@1.10.0 dist.integrity`, so all 123 packages are checked by `npm ci`. `electron/host-pi.cjs` `PI_RELEASE` pins the version, the integrity and the SHA-256 of both files (`a0096b70…` package.json, `8c035c8b…` lockfile), checked before every use.

**What Railyard does** (`electron/host-pi.cjs`):
- **Search** (in the read-only host check): `command -v pi` on the SSH PATH (with Railyard's extra folders: `~/.pi/agent/bin`, `~/.local/bin`, `~/.bun/bin`, `~/.npm-global/bin`, `~/bin`, Homebrew, `/usr/local/bin`), then nvm, fnm, Volta, asdf and mise bins, `~/.pi/agent/bin`, `~/.local/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.railyard/pi/*/node_modules/.bin`. Symlinks are resolved. The version is read from Pi's `package.json` (npm layouts) or the managed install's `current-version`, and only otherwise by running `pi --version`, with Railyard's own Node.js last on that PATH so a `#!/usr/bin/env node` Pi answers on a host whose only Node.js is Railyard's.
- **Kind:** *managed* (the launcher and a valid marker), *npm* (`<prefix>/lib/node_modules/@earendil-works/pi-coding-agent`, but not under Homebrew's Cellar, Nix, Volta or mise's npm backend, which keep their own records), *railyard*, or *other*.
- **Use** a supported Pi (1.9.1 or newer) found anywhere: the one recorded in `hosts.json` if still there, else the SSH PATH's, else the newest. Its absolute path is recorded and the relay starts it by that path.
- **Update in place** an old Pi that updates itself and that the user can write to, after asking the host's relay whether a Pi turn is running (it waits while one is, and the Pi step shows "Waiting for the running Pi turn on <host> to finish before updating Pi."):
  - managed: Pi's own `pi update --self`. It goes to pi.dev's latest release, with pi.dev's lockfile, and writes only `~/.pi/agent/install`; Railyard cannot pin it. The result must be 1.9.1 or newer.
  - npm: *(review fix; first built as `npm pack` of the pinned tarball, integrity-checked, then `npm install -g` of it, which left its ~120 dependencies unpinned and dropped the release's `protobufjs` override.)* `npm ci --ignore-scripts --omit=dev --include=optional` of Pi's release `package.json` and lockfile (the same files and checks as Railyard's own install, so every package is integrity-checked and the override holds) in a staging folder next to Pi's folder in that npm prefix (`<prefix>/lib/node_modules/@earendil-works/.pi-coding-agent-update-<pid>`), run with the npm in that prefix if there is one, else the chosen Node.js's npm. The result is laid out as `npm install -g` lays it out: the Pi package with every other package of the lockfile in its own `node_modules`, keeping each package's place in the tree. A name that would need npm's own hoisting is refused before anything changes. The new Pi must run (`--version`) from there; then two renames swap it in, the old folder is deleted, and `<prefix>/bin` links that pointed into Pi's folder are pointed at the new bin files. Any refusal or failure leaves the npm Pi as it was and Railyard installs its own Pi instead.
  - If the update fails, Railyard installs its own Pi instead.
- **Install Railyard's own** otherwise: Pi's installer method, run by the H2 Node.js (it must be 22.19 or newer, Pi's own requirement): `npm ci --ignore-scripts --omit=dev --include=optional` with the pinned `package.json` and lockfile in `~/.railyard/pi/.stage-*`, npm's cache in `~/.railyard/pi/.npm-cache` (deleted afterwards, so nothing goes to `~/.npm`), the installed version checked twice (`package.json` and `pi --version`), then moved to `~/.railyard/pi/1.10.0/`. Only the newest other Railyard Pi is kept. About 170 MB; the check asks for 400 MB free.
- **Offline fallback: not built.** Unlike Node.js (one archive), Pi is 123 npm packages, some platform-specific, so this computer cannot download "the" archive and upload it. When npm on the host cannot reach the registry, the Pi step explains that and points at the host's network and `~/.npmrc` proxy or registry settings.
- **The relay** gets the Pi path as `RAILYARD_PI_PATH` and the chosen Node.js as `RAILYARD_RELAY_NODE` from the command that starts it, and puts that Node.js's folder first on Pi's PATH (so on `dev`, an npm Pi's `#!/usr/bin/env node` finds nvm's v22, not `/usr/bin/node` v18). A relay that is already running is told with the new `use_pi` request (feature `use_pi`), which stops idle Pi processes when the Pi changed or was updated.
- `~/.pi` is never written by Railyard. The real check below hashed it before and right after the Pi step.

**Real check** (`tests/real-ssh/pi-install-check.cjs` on `railyard-fresh1`, Ubuntu 24.04 arm64, Railyard Node.js v22.24.0, real npm registry): Pi 1.0.4 installed with npm in `~/.npm-global` was updated in place: "Updated Pi on railyard-fresh1 from 1.0.4 to 1.10.0." (14 s), `pi --version` 1.10.0. With no Pi: "Installed Pi 1.10.0 in ~/.railyard/pi." (8 s, 169 MB), `pi --version` 1.10.0, the relay daemon's environment has `RAILYARD_PI_PATH=~/.railyard/pi/1.10.0/node_modules/.bin/pi`. Both runs reached the Pi sign-in step and stopped there (`pi_no_models`: a fresh Pi has no sign-in). `~/.pi` was unchanged by the setup, and no `~/.npm` appeared. Pi itself creates `~/.pi/agent/auth.json` and `models-store.json` the first time it runs, as it does for any user. Reconnecting used the recorded Pi and installed nothing (1 s).

### H4: One-click fixes

**What Railyard does** (`electron/host-fixes.cjs`, `SshHost` in `electron/ssh-host.cjs`, IPC `hosts:scan-host-key`, `hosts:accept-host-key`, `hosts:cancel-host-key`, `hosts:enable-linger`, each by host ID only):
- **Host key.** ssh's own BatchMode output tells an unknown key ("No … host key is known", "Host key verification failed") from a CHANGED one ("REMOTE HOST IDENTIFICATION HAS CHANGED", "Host key for … has changed", "Offending … key"). The SSH options are unchanged: BatchMode, and whatever StrictHostKeyChecking the user's ssh_config sets.
  - Unknown: *Check and trust the host key…* connects once more to confirm the key is still unknown, reads `ssh -G <alias>` (host name, port, known_hosts files, jump host or proxy), runs `ssh-keyscan -T 10 -p <port> -- <host name>` and shows each key's SHA256 fingerprint, computed as `ssh-keygen -lf` does, with "compare the fingerprint with the host's". The window gets only types and fingerprints; main keeps the keys for 10 minutes. *Don't trust* drops them, and nothing is written. *Trust and connect* first connects with a private temporary known_hosts file (in the OS temp folder, deleted afterwards) holding exactly the shown keys under a fixed `HostKeyAlias`, with `StrictHostKeyChecking=yes`. If the host now presents another key, Railyard refuses and nothing is trusted. *(Review fix: this is now the only connection. Railyard reads which shown key ssh verified from `-v`'s "Server host key" line and appends exactly that key's line itself to `ssh -G`'s first UserKnownHostsFile, hashed when HashKnownHosts is on. The earlier second connection with `accept-new` let ssh write a key the host swapped in before Railyard compared it.)* Then it reconnects the host. Hosts reached through ProxyJump or ProxyCommand are not scanned (ssh-keyscan can't follow them). Railyard explains instead.
  - Changed: the step shows the warning (it can mean an attack) and only the assisted `ssh-keygen [-f <file>] -R <name>` for the file ssh uses, with a copy button (H5 opens it in a terminal). Scanning and accepting both refuse a changed key, and `accept-new` itself never replaces a known key. Once the user has removed the old key, the host key is merely unknown, and the one-click accept is offered.
- **Linger:** *Keep work running after you log out of <host>* runs a fixed script: `loginctl --no-ask-password enable-linger` (no sudo), then reads `Linger`. If linger is still off, the window shows `sudo loginctl enable-linger <user>` with a copy button. The user name is the one `id -un` gives, and it must be a plain name, else the user ID is used.
- **Pi sign-in:** the step's *Copy Pi setup from this computer…* (pi-setup) already re-checks Pi after the copy. Each one-click action now has a `description` saying what will happen.

**Real checks** (`tests/real-ssh/host-fix-check.cjs`):
- **Host key** on `railyard-fresh1` (172.29.0.20), with a new throwaway ssh config and an empty known_hosts under `/tmp`:
  - The three fingerprints shown (ED25519 `SHA256:9zVG9y87…`, ECDSA, RSA) equal `ssh-keygen -lf` of the container's `/etc/ssh/ssh_host_*_key.pub`.
  - Before the accept, known_hosts stayed empty. Accepting added one line, `172.29.0.20 ssh-ed25519 …`, written by ssh, and the key was then trusted.
  - Editing the temporary known_hosts to list another ED25519 key for the host gave `host_key_changed` with the warning and `ssh-keygen -f <temp>/known_hosts -R 172.29.0.20`. Scanning and accepting both refused, and the file stayed byte-identical. After that command ran, the key could be accepted again.
  - `~/.ssh/known_hosts` had the same hash before and after.
- **Linger** with logind `KillUserProcesses=yes`:
  - On `railyard-host3`, with polkitd installed for the check, enable-linger succeeded without sudo.
  - On `railyard-host1`, which has no polkit, logind refused ("Access denied"). The check got `sudo loginctl enable-linger railyard`, ran it as root in the container, and the step then passed.
  - Both containers were put back afterwards: linger off, no kill.conf, polkitd purged.

### H5: Assisted fixes

**What Railyard does** (`electron/host-assist.cjs`, `SshHost.assistedCommand` and `signInHelp` in `electron/ssh-host.cjs`, `HostRegistry.assistedCommand` and `afterAssist`, IPC `hosts:open-fix-terminal` by host ID and fix ID only):
- **Where the terminal runs.** Terminal tabs belong to a session, but these commands are not about a session's folder. Decision: main opens a local terminal with `TerminalService.open({ command, onExit })`, owned by the window like any terminal (so typing, resizing and closing use the existing `terminals:*` handlers), started in the user's home folder. The window shows it as a tab in the panel of whichever session is shown ("Key sign-in · dev"), not tied to that session's folder. The tab shows the command line with a copy button above the terminal, and after it ends, "The command finished. Railyard checks dev again."
- **No shell.** The command is an argument array, run by node-pty directly (the program is found on PATH as a shell would find it). The window is shown the same array as a shell would print it (`shellWord`: plain words as is, others in single quotes). A unit test feeds every displayed line back through `sh` and gets the same array.
- **Validated values only.** The window sends a host ID and one of seven fix IDs; main refuses a fix the host doesn't need now (for example `copy_ssh_key` unless its last failure was the sign-in). Values: the alias (`validateAlias`), the `-F` file Railyard's ssh uses and the known_hosts file and name from `ssh -G`, the linger user from the host's `id -un` (a plain name, else the user ID), Pi's provider from the host's `check_auth` (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`), and the Pi and Node.js paths recorded in `hosts.json`. Words that go to the host's shell through `ssh -t` must need no quoting at all, else the command is not offered.
- **Commands** (`<alias>` validated, `-F <file>` only when Railyard uses one):
  - Key refused, this computer has a key: `ssh-copy-id <alias>`. If the agent runs but holds no keys (`ssh-add -l` exits 1), also `ssh-add` (`--apple-use-keychain` on macOS), with "your SSH agent has no keys loaded". No key file at all (ssh -G's identity files, `~/.ssh/id_*`): `ssh-keygen -t ed25519`, after which Railyard offers ssh-copy-id.
  - The host takes no keys, or asks for a code after the key (its "Permission denied (…)" list has no `publickey`): **explain**, how to allow keys; no command.
  - Changed host key: `ssh-keygen [-f <file>] -R <name>` (H4's command, now opened in a terminal), then H4's one-click accept.
  - Linger refused: `ssh -t <alias> sudo loginctl enable-linger <user>`. H4 showed `sudo loginctl enable-linger <user>` to run on the host; from a terminal on this computer it needs `ssh -t`.
  - Pi not signed in: next to *Copy Pi setup*, `ssh -t <alias> env PATH=<node dir>:/usr/local/bin:/usr/bin:/bin <recorded Pi> auth login <provider>`, so an npm Pi's `#!/usr/bin/env node` finds the recorded Node.js. Without recorded paths: `pi auth login <provider>`.
  - git missing on a remote session's host (the Diff tab's "git is not installed" error): *Install git on the host…* runs `ssh -t <alias> sudo apt-get install git` (Debian, Ubuntu and relatives), `dnf` (Fedora, RHEL, Rocky, Alma, Amazon Linux 2023), `yum` (Amazon Linux 2), `pacman -S`, `zypper install`, `apk add`, or `xcode-select --install` on macOS, from the host check's OS. Unknown distributions are explained. Local sessions with git missing are not covered.
- **When it exits** main gets only the exit code (`onExit`), emits `host-fix`, and for setup fixes runs the host's setup again from the first step (the checks before the failed step are read-only and quick), so the failed step and the rest run. For git, the host's sessions' Diff tabs refresh.
- **Never typed, never read.** Host setup's code only calls `TerminalService.open`; the output goes only to the window that owns the terminal, as for any terminal. Nothing typed or printed is logged or stored.
- **Without terminals** (no bridge, or node-pty or the program missing) the step shows the command with a copy button and Check again, and the tab shows the error with the command to copy.

**Tests:** fake hosts `password-only*` (refuses keys until the fake `ssh-copy-id`, which asks for a password without echo, adds `~/.ssh/authorized_keys`) and `twofactor*`; fake `ssh-add` (`RAILYARD_FAKE_SSH_AGENT`). `electron/host-assist.test.cjs` runs the real `TerminalService` (node-pty) with the fake ssh-copy-id: the test types the password through `terminals:input`, the host then connects, and host setup's calls on the service are exactly one `open`. `tests/host-assist.spec.ts` covers the buttons and the tab; `electron/smoke-remote.mjs` does the same in the packaged app.

**Real check** (`node tests/real-ssh/assist-check.cjs railyard-fresh1 172.29.0.20`): a new user `pwuser` with a random password and no authorized key, and an sshd drop-in allowing passwords for that user only. With a temporary HOME, key pair, ssh config and known_hosts on this computer and no agent: the checks stopped at sign-in (`Permission denied (publickey,password)`), offering `ssh-copy-id -F <temp config> pw-fresh1`. The handler opened the real `ssh-copy-id` in a node-pty terminal; the check script, playing the user, typed the password at its prompt; it exited 0 and the key was in `~pwuser/.ssh/authorized_keys`. Setup then ran again by itself: sign-in passed, Railyard's Node.js and Pi were installed and the relay started, ending at Pi's sign-in step (`pi_no_models`, a fresh Pi). `~/.ssh` on this computer had the same hashes before and after; the user and the drop-in were removed afterwards. Not run for real in this check: `sudo` linger, `pi auth login` and git installs in a terminal (their commands are unit-tested, and the terminal path is the same). `sudo` linger and `pi auth login` (opened, then cancelled) were run for real later: see *Assisted terminals for real*. The git install was not.

### Deviations and decisions

Decisions the plan didn't cover, each the safest and easiest to undo:

**H0**
- Pi's `errorMessage` is carried as is, and cleaned the same way in the runner, the relay and main: ANSI codes stripped, control and bidi characters turned into spaces, at most 500 characters, never cut inside an emoji.
- A turn without a message keeps the old notice. A turn that ends with an error stays failed even if Pi's own retry succeeds later (unchanged).
- The turn shows "Pi reported: …", and the banner "Pi could not finish this response: …".

**H1**
- Step order changed from the plan's list: reach, host key, sign-in, platform, Node.js, Pi, linger, relay folder, relay install, relay start, Pi sign-in. Pi sign-in needs the relay, so it is last. Hosts that fail stay untouched, as before.
- A checks-only run marks relay install, relay start and Pi sign-in "unchecked" instead of starting anything.
- The relay folder step catches an unsafe folder before the install, with the same message.
- Passed steps fold into "N checks passed"; a connected host shows "Setup: all 11 checks passed".

**H2**
- Pinned Node.js v22.24.0. The SHA-256 of eight archives come from `SHASUMS256.txt`, GPG-verified against releaser key `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356`.
- Choice: the recorded Node.js if it is still fine, then the SSH PATH's if it is 22.13 or newer, then the newest candidate. On a tie the user's own wins.
- The relay launcher runs the absolute Node.js path (`sh -c 'exec "$1" …'`), and the daemon follows `process.execPath`.
- Refused up front: musl, an unsupported CPU, no `tar`, `xz` or `gzip`, less than 300 MB free. A checksum mismatch on the host is reported, not retried by upload. No `curl`/`wget` or a failed download: this computer downloads (cache in the user data folder's `node-cache`), checks and uploads, and the host checks again.
- `hosts.json` keeps `node: {path, version, source, railyard}`. New codes `node_unsupported`, `node_space`, `node_download`, `node_checksum`, `node_install` replace `node_missing` and `node_old`.
- Test override `RAILYARD_TEST_NODE_DIST`, `file://` only. Fixed a `set -f` glob bug in the check script.
- The manual-use wrapper `~/.railyard/relay/<version>/railyard-relay` still uses the PATH's Node.js.

**H3**
- Pinned Pi 1.10.0, installed like Pi's installer does, with Pi's lockfile. Eight missing integrity hashes were filled in from `npm view`, so all 123 packages are checked. The release files' SHA-256 are pinned.
- An old npm Pi: *(review fix)* updated in place with every package pinned: `npm ci` of the release lockfile in a staging folder inside that npm prefix, laid out as a global install, checked, then swapped in with two renames (see "H3: Pi install methods"). Chosen over `npm install -g` of the pinned tarball (dependencies unpinned) and over always installing Railyard's own Pi (the user's `pi` would stay old).
- An old Pi from Pi's own installer: `pi update --self`. A failed update installs Railyard's Pi instead. Homebrew Cellar, Nix, Volta and mise npm installs are never updated with npm.
- Railyard's Pi needs Node.js 22.19 or newer (Pi's own minimum); the relay's minimum stays 22.13.
- New relay request `use_pi` tells a running relay which Pi to use. The chosen Node.js is first on Pi's PATH.
- Busy check: an unclear answer from the relay counts as busy, so Railyard keeps waiting.

**H4**
- Default ssh options are unchanged (no `StrictHostKeyChecking=yes`), to respect the user's `ssh_config`.
- Railyard connects once with a private temporary `known_hosts` holding the shown keys and `StrictHostKeyChecking=yes`, `UpdateHostKeys=no`, `CheckHostIP=no`, so ssh refuses any other key and writes nothing of the user's. *Review fix, a deviation from "ssh writes it":* Railyard itself then appends the one key that connection verified (from `-v`) to `ssh -G`'s first UserKnownHostsFile, as `<name> <type> <key>` or, with HashKnownHosts yes, `|1|<salt>|<HMAC-SHA1>`. One `O_APPEND` write, after a newline if the file lacks one; an existing file keeps its mode, a new one is 0600 and a missing folder is made 0700. The earlier separate `accept-new` connection let ssh save a key swapped in between the two connections before Railyard compared it (reproduced with a real sshd).
- Fetched keys stay in main for 10 minutes; the window gets only types and fingerprints and accepts by host ID.
- Hosts behind ProxyJump or ProxyCommand are not scanned; Railyard explains instead.
- The linger `sudo` command uses the user name if it is a plain name, else the numeric user ID.

**H5**
- The fix terminal is a local terminal started by main in the home folder, with the command run directly by node-pty (no shell). It shows as a tab "Key sign-in · <host>" in the current session's panel, not tied to that session's folder.
- Commands are built only for fixes the host's current state needs. Words sent through `ssh -t` must need no quoting, or the fix isn't offered.
- When the command exits, setup runs again from the first step.
- The linger command became `ssh -t <alias> sudo loginctl enable-linger <user>`, because it runs from this computer.
- Sign-in fixes: `ssh-copy-id` when a key exists, `ssh-add` when the agent runs with no keys, and (added) `ssh-keygen -t ed25519` when there is no key. A host that lists no `publickey` method is explained only.
- Pi sign-in: `ssh -t <alias> env PATH=<node dir>:/usr/local/bin:/usr/bin:/bin <pi> auth login <provider>`, next to Copy Pi setup.
- Installing git is offered only for remote sessions. The package manager comes from the OS name; unknown distributions are explained.

**H6**
- Pi's environment: the shell's variables minus `PWD`, `SHLVL`, `_`, `PS*`, `TERM`, `SSH_*` (including `SSH_AUTH_SOCK`), `DISPLAY` and `BASH_FUNC_*`. `RAILYARD_*`, `HOME`, `USER`, `LOGNAME`, `SHELL` and `PI_CODING_AGENT_DIR` come from the relay. PATH: the chosen Node.js first, then the shell's PATH, the relay's PATH and Railyard's extra folders.
- The shell is `$SHELL`, else the user database's, else "no shell". The probe's process group is killed afterwards.
- Pi and git wait for the environment; terminals don't. Reload environment restarts idle Pi only.
- No new checklist step: the environment's status is in the host panel. Main gets only `{status, reason, shell}`.
- Removal keeps the host in `hosts.json` (`removed: true`, Node.js and Pi records dropped, automatic reconnect off), so its transcripts stay. Only Connect, Reload environment or Test Pi set it up again. The fixed script stops only the `relay.pid` process whose command line is the daemon (`TERM`, then `KILL` after 10 s), and refuses a `~/.railyard` that is a link or another user's. The IPC needs `confirm === true`.
- Test Pi uses the catalog's first model, Pi's own system prompt, no tools and `--no-session`, one at a time per host.
- CPU and musl are checked at the platform step only when no usable Node.js was found, so an Alpine host with its own Node.js passes. Codes `unsupported_cpu`, `unsupported_musl`, `unsupported_os`.
- A relay folder the user owns but others can open is fixed automatically (`chmod -R go-rwx`).
- A relay that won't start is started once more, then the step shows the last 20 lines of `relay.log` (at most 240 characters each, control characters stripped).
- zsh and fish were tested in the throwaway container `railyard-shells-h6`, since neither is installed here.

**Tests**
- Flaky tests fixed along the way: S3.3 and R4.4 hold a fake Pi turn open with a file instead of a timer; the 10,000-line diff timing measures the page's blocked main-thread time; the H0 relay test waits for its `relay.log` line.
- One real bug found that way: the Diff tab's temporary index copy got a new mtime, which hid same-size edits made in the same second. The copy now keeps the mtime, with a regression test.

### Review fixes

An independent review of H0–H6 found these. Each fix is its own commit, with a test that failed before the fix and passes after.

1. **A host key swapped during the accept could be saved** (high; reproduced with a real sshd) — `edb3b0e`. The check connection and the separate `accept-new` connection let ssh write a key that someone in the middle swapped in between them, before Railyard compared it. Now one connection with `StrictHostKeyChecking=yes` and a private temporary known_hosts holding only the shown keys verifies the key, and Railyard itself appends exactly that key's line to `ssh -G`'s first UserKnownHostsFile (hashed with HashKnownHosts yes; one `O_APPEND` write; mode kept, 0600 if new, folder 0700 if missing). A deviation from "ssh writes it" (H4 Deviations). Tests: fake ssh swapping the key after every possible connection, hashed and new files; `tests/real-ssh/host-key-race-check.cjs` (two real `sshd` behind a switching proxy, temporary known_hosts) passes now and failed on the old code (B's key written at N=2).
2. **Disconnect or Remove left host-side installs running** — `d323e48`. `run()` children are tracked and killed on cancel/close. sshd without a terminal keeps a command running after the client goes, so the install, update and remove scripts run a watcher that writes an empty line every second and sends TERM to the session's process group once the output is closed (checked with a real sshd: the work and its lock were gone 3 s after the client was killed). A host-side lock `~/.railyard/.setup.lock` (owner pid; a dead owner's lock is taken over; a live one is waited for up to 60 s, then `setup_busy` / `remove_busy`) and a per-host lock in main (setup runs, the Pi setup copy's `prepareRelay`, removal) allow one setup at a time. Tests (fake ssh, with and without the hang-up on close): Disconnect during an install then Connect → one install completes; Remove during an install → nothing recreated; the lock waits, reports busy and is taken over from a dead holder.
3. **Updating an old npm Pi left its dependencies unpinned** — `5efadb8`. See H3's npm row: `npm ci` of the release lockfile inside that npm prefix, laid out as a global install and swapped in; a layout that needs npm's own hoisting falls back to Railyard's Pi. Tests: the fake Pi release now has a pinned dependency Pi loads (found inside Pi's folder after the update); a corrupted dependency leaves the npm Pi untouched. Real: `railyard-fresh1` updated 1.0.4 → 1.10.0 (123 packages) with `tests/real-ssh/pi-install-check.cjs`.
4. **Assisted `ssh -t` commands ignored Railyard's ssh options** — `c020d99`. They now get every option of `SSH_OPTIONS` (no agent, X11 or port forwarding, `SetEnv` override, timeouts) except `-T` and `BatchMode=yes`; the shown command is still the argument array that runs, e.g. `ssh -t -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=20 -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o SetEnv=RAILYARD=1 <alias> sudo loginctl enable-linger <user>` (the shorter commands quoted above are the earlier form).
5. **Install scripts wrote through an unchecked `~/.railyard`** — `7b3bc11`. Before any write, the Node.js install and upload and the Pi install and update refuse a `~/.railyard`, `~/.railyard/node` or `~/.railyard/pi` that is a link, not a folder, or another user's (`not_folder` / `foreign_folder`, worded like the relay folder's messages, naming the folder); missing ones are created 0700. Tests with fake hosts (links, files, a host whose `id -u` is another user's, and the Pi script run as another user ID).

Reported by the review as plausible and **not fixed**:
- The busy check before a Pi update is weak: it is asked once per wait loop and misses a prompt that was accepted but hasn't started a turn yet, a commit-message run and Test Pi; an "unknown" answer waits forever; and the Pi setup copy's path (`prepareRelay`) can't cancel that wait.
- `PI_CODING_AGENT_DIR` set in the login shell is ignored (the relay's value wins).
- The shell-environment marker is visible to `.bashrc`, so a startup file could print it (only the first variable is dropped then).
- Processes that startup files start with `setsid` escape the environment probe's process-group kill.
- `pi update --self` (Pi's own installer) is unpinned and writes under `~/.pi/agent/install`.

### Plausible findings: final decision

| Finding | Decision |
| --- | --- |
| The busy check before a Pi update is weak | Fixed (101fe05). The relay answers `pi_busy` (a turn from the moment a prompt is accepted, a commit message, Test Pi, `/compact`) and grants `pi_hold` to one connection; while it is open, `start_session`, `prompt`, `session_command`, `commit_message` and `test_pi` are refused (`pi_updating`, "Pi is being updated on this host. Try again in a minute."). The update scripts take the hold right before changing anything (an older relay: the busy check again) and print `result=pi_busy` if Pi got busy, after which main waits again. Main's wait treats "unknown" as busy, gives up after 15 minutes with a message (`pi_busy`), and ends at once on `cancel()`, also on the Pi setup copy's `prepareRelay` path. Tests: `relay/side-panel.test.cjs` (two), `host-pi.test.cjs` (two). |
| `PI_CODING_AGENT_DIR` set in the login shell is ignored | Not fixed: the Pi setup copy (`railyard-relay pi-setup`) runs without the login shell and must read and write the folder Pi uses, so the relay's own value stays the one both use. |
| The shell-environment marker is visible to `.bashrc` | Fixed (4bbf4ae): the dump is bracketed by `<marker>{` and `}<marker>`, which printing the marker (echo, env) never produces. Test: `relay/shell-env.test.cjs`; checked in dash, bash, zsh, fish and csh. |
| Processes that startup files start with `setsid` escape the probe's kill | Not fixed: they leave the probe's process group and session, so the relay can't find them portably; the same files start them in every login shell of that user. |
| `pi update --self` is unpinned | Not fixed: Pi's own installer takes no version; Railyard checks the result is 1.9.1 or newer (see Open problems). |

### Not run

- **macOS as a host (H6.4).** No macOS sshd host available.
- **Linux x64, as a client or a host.** The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root.
- **macOS x64.** No Intel Mac.
- **The real `dev` host.** Its two cases (Node.js v18 first on PATH with nvm's v22, and Azure settings below the `.bashrc` guard) were rebuilt as fake hosts, and the `.bashrc` case also on `railyard-fresh2`.
- **Assisted git install in a real terminal.** Its command is unit-tested and the terminal path is the one `ssh-copy-id`, `sudo loginctl` and `pi auth login` used for real. `pi auth login` was opened and cancelled, not completed (no sign-in was made).
- **The assisted sign-in at `pi_no_models`.** A fresh real Pi stops there, not at `pi_signin`, so the app offers only *Copy Pi setup*; see Open problems.
- **Updating a Pi from Pi's own installer** (`pi update --self`) on a real host: fake ssh only.
- **A real host with too little disk space, a foreign-owned relay folder, or a relay that won't start:** fake ssh only.

### Open problems

- **No assisted sign-in on a fresh Pi.** Real Pi 1.10.0 with no provider lists no models, so setup stops at `pi_no_models`, which has no provider to name and so no *Sign in…* button; only *Copy Pi setup* is offered. A user with only an account sign-in (no API key here) has to run `pi auth login <provider>` on the host themselves. Offering the account providers from this computer's Pi setup there is a possible follow-up.

- **No offline install for Pi.** Pi is 123 npm packages, some for one platform, so there is no single archive to upload. A host whose npm can't reach the registry gets an explanation.
- **`pi update --self` can't be pinned.** It goes to pi.dev's latest release with pi.dev's lockfile. Railyard only checks the result is 1.9.1 or newer.
- **Linger on containers without polkit** is always refused without `sudo`, so the assisted command is the only path there.
- **Flakes.** Under heavy load (load average about 22, other agents running) S3.3, the git external-diff test and the 10,000-line diff timing failed and then passed alone. All three were fixed (above). No other flake was seen.
