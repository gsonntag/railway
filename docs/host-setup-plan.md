# Plan: hosts set themselves up

**Status:** Proposed, not started. Builds on [`side-panel-plan.md`](side-panel-plan.md), whose local terminal H5 uses, and on [`pi-setup-sync-plan.md`](pi-setup-sync-plan.md), whose copy H4 offers.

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
| Host key | Unknown host (first connection) | **One click:** fetch the key with `ssh-keyscan` and show its SHA256 fingerprint with "compare it with the host's". On accept, connect once with `StrictHostKeyChecking=accept-new`. |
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
  - npm: `npm pack @earendil-works/pi-coding-agent@1.10.0` into a staging folder, the tarball's sha512 checked against the pinned integrity, then `npm install -g --prefix <the prefix Pi is in> --ignore-scripts <tarball>`, run by the chosen Node.js with the npm in that prefix if there is one, else the chosen Node.js's npm. This is Pi's own npm update command with the pinned version and a checked tarball instead of "latest". Its dependencies are not pinned, as Pi's README says of npm installs; changing the user's npm install to a lockfile install would be a different install method.
  - If the update fails, Railyard installs its own Pi instead.
- **Install Railyard's own** otherwise: Pi's installer method, run by the H2 Node.js (it must be 22.19 or newer, Pi's own requirement): `npm ci --ignore-scripts --omit=dev --include=optional` with the pinned `package.json` and lockfile in `~/.railyard/pi/.stage-*`, npm's cache in `~/.railyard/pi/.npm-cache` (deleted afterwards, so nothing goes to `~/.npm`), the installed version checked twice (`package.json` and `pi --version`), then moved to `~/.railyard/pi/1.10.0/`. Only the newest other Railyard Pi is kept. About 170 MB; the check asks for 400 MB free.
- **Offline fallback: not built.** Unlike Node.js (one archive), Pi is 123 npm packages, some platform-specific, so this computer cannot download "the" archive and upload it. When npm on the host cannot reach the registry, the Pi step explains that and points at the host's network and `~/.npmrc` proxy or registry settings.
- **The relay** gets the Pi path as `RAILYARD_PI_PATH` and the chosen Node.js as `RAILYARD_RELAY_NODE` from the command that starts it, and puts that Node.js's folder first on Pi's PATH (so on `dev`, an npm Pi's `#!/usr/bin/env node` finds nvm's v22, not `/usr/bin/node` v18). A relay that is already running is told with the new `use_pi` request (feature `use_pi`), which stops idle Pi processes when the Pi changed or was updated.
- `~/.pi` is never written by Railyard. The real check below hashed it before and right after the Pi step.

**Real check** (`tests/real-ssh/pi-install-check.cjs` on `railyard-fresh1`, Ubuntu 24.04 arm64, Railyard Node.js v22.24.0, real npm registry): Pi 1.0.4 installed with npm in `~/.npm-global` was updated in place: "Updated Pi on railyard-fresh1 from 1.0.4 to 1.10.0." (14 s), `pi --version` 1.10.0. With no Pi: "Installed Pi 1.10.0 in ~/.railyard/pi." (8 s, 169 MB), `pi --version` 1.10.0, the relay daemon's environment has `RAILYARD_PI_PATH=~/.railyard/pi/1.10.0/node_modules/.bin/pi`. Both runs reached the Pi sign-in step and stopped there (`pi_no_models`: a fresh Pi has no sign-in). `~/.pi` was unchanged by the setup, and no `~/.npm` appeared. Pi itself creates `~/.pi/agent/auth.json` and `models-store.json` the first time it runs, as it does for any user. Reconnecting used the recorded Pi and installed nothing (1 s).

### H4: One-click fixes

**What Railyard does** (`electron/host-fixes.cjs`, `SshHost` in `electron/ssh-host.cjs`, IPC `hosts:scan-host-key`, `hosts:accept-host-key`, `hosts:cancel-host-key`, `hosts:enable-linger`, each by host ID only):
- **Host key.** ssh's own BatchMode output tells an unknown key ("No … host key is known", "Host key verification failed") from a CHANGED one ("REMOTE HOST IDENTIFICATION HAS CHANGED", "Host key for … has changed", "Offending … key"). The SSH options are unchanged: BatchMode, and whatever StrictHostKeyChecking the user's ssh_config sets.
  - Unknown: *Check and trust the host key…* connects once more to confirm the key is still unknown, reads `ssh -G <alias>` (host name, port, known_hosts files, jump host or proxy), runs `ssh-keyscan -T 10 -p <port> -- <host name>` and shows each key's SHA256 fingerprint, computed as `ssh-keygen -lf` does, with "compare the fingerprint with the host's". The window gets only types and fingerprints; main keeps the keys for 10 minutes. *Don't trust* drops them, and nothing is written. *Trust and connect* first connects with a private temporary known_hosts file (in the OS temp folder, deleted afterwards) holding exactly the shown keys under a fixed `HostKeyAlias`, with `StrictHostKeyChecking=yes`. If the host now presents another key, Railyard refuses and nothing is trusted. Then it connects once with `-v -o StrictHostKeyChecking=accept-new -o UpdateHostKeys=no`, so ssh itself writes the known_hosts file it is configured to use. Railyard checks that the "Server host key" fingerprint ssh accepted is one of those shown, then reconnects the host. Hosts reached through ProxyJump or ProxyCommand are not scanned (ssh-keyscan can't follow them). Railyard explains instead.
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

**Real check** (`node tests/real-ssh/assist-check.cjs railyard-fresh1 172.29.0.20`): a new user `pwuser` with a random password and no authorized key, and an sshd drop-in allowing passwords for that user only. With a temporary HOME, key pair, ssh config and known_hosts on this computer and no agent: the checks stopped at sign-in (`Permission denied (publickey,password)`), offering `ssh-copy-id -F <temp config> pw-fresh1`. The handler opened the real `ssh-copy-id` in a node-pty terminal; the check script, playing the user, typed the password at its prompt; it exited 0 and the key was in `~pwuser/.ssh/authorized_keys`. Setup then ran again by itself: sign-in passed, Railyard's Node.js and Pi were installed and the relay started, ending at Pi's sign-in step (`pi_no_models`, a fresh Pi). `~/.ssh` on this computer had the same hashes before and after; the user and the drop-in were removed afterwards. Not run for real: `sudo` linger, `pi auth login` and git installs in a terminal (their commands are unit-tested, and the terminal path is the same).
