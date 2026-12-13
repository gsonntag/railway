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
