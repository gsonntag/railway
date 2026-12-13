# Plan: copy a Pi setup between this computer and a host

**Status:** Proposed, not started. Requires [`remote-hosts-plan.md`](remote-hosts-plan.md) R1 to R8 and the review fixes on `remote-hosts-integration` to be done first.

## Objective

When a new host's Pi isn't signed in, or has no models, Railyard offers to copy the Pi setup from this computer: API keys, custom providers and the model selection. The same feature works the other way, importing a host's Pi setup to this computer. Nothing is copied without the user choosing what moves, in which direction.

## Decisions

Made by the user:
- **Copy API keys, custom providers and the model selection.** Account sign-ins (OAuth: an access and refresh token) are **never copied**. Providers often rotate refresh tokens, so a copy on two machines can sign one of them out. For each account sign-in, Railyard shows the command to sign in on the destination instead.
- **Everything copyable starts selected, and the user can deselect any provider.** For example, uncheck Azure to keep its API key off this host.
- **Conflicts are decided per provider.** Railyard copies what is missing and skips what is identical. For each provider that differs, it asks: keep the destination's, or replace it. The default is keep. A backup of every file it changes is kept.

This **changes a rule** in `remote-hosts-plan.md`: "Railyard never copies credentials to a host" becomes "Railyard copies credentials only when the user starts a copy and chooses what moves". Copies are never automatic, including on connect and on reconnect. The Security section of that plan and the README are updated in S5.

Defaults chosen for this plan (change them before starting if needed):
- **A Pi setup** means three things in Pi's agent folder (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR` when set, on each machine):
  - `auth.json`: per-provider credentials. Only API key entries are copied.
  - `models.json`: custom providers (`baseUrl`, `api`, `apiKey`, `models`).
  - `settings.json`: the model selection (`enabledModels`) and, if present, the default provider, model and thinking level.

  Nothing else is copied: no sessions, extensions, packages, skills, memory, keybindings or caches. Railyard runs Pi with `--no-extensions --no-skills --no-mcp` anyway.
- **One-shot transport.** The host side is a new subcommand of the relay file Railyard already installs, `railyard-relay pi-setup <summary|export|apply>`. It is run over SSH with its payload on stdin and its result on stdout. It needs no running daemon, so it works before Pi is signed in (when `connect` stops at `pi_signin` or `no-models`).
- **Secrets stay in Electron's main process.** The renderer only sees a summary: provider names, kinds, model counts and a same/different/missing status per provider. It never sees key values, `baseUrl` secrets or tokens.

## Scope

In scope: reading, comparing and applying a Pi setup on this computer and on SSH hosts, in both directions, and the UI to do so.

Out of scope:
- Copying account sign-ins.
- Copying environment variables (for example a key set in `OPENAI_API_KEY` on this computer). Railyard says when a provider's key comes from an environment variable and must be set on the destination.
- Keeping two setups in sync over time. Each copy is a one-time action.
- Hosted accounts (see `remote-hosts-plan.md`, Future).

## Architecture

```
renderer ──IPC (summary only)──▶ main: runner/pi-setup.cjs (read, compare, apply)
                                   │
                                   ├─ this computer: ~/.pi/agent/{auth,models,settings}.json
                                   └─ host: ssh <alias> railyard-relay pi-setup <op>
                                            stdin: JSON request   stdout: JSON result
                                            same runner/pi-setup.cjs, bundled into the relay
```

The flow is the same in both directions:
1. Read a summary from the source and from the destination.
2. Show the plan.
3. Export the chosen items from the source, in main only.
4. Apply them on the destination.
5. Re-check Pi on the destination.

## Goals and acceptance

### S1: Read and compare a Pi setup

Add `runner/pi-setup.cjs`, shared by main and the relay (the R1 pattern).

**First, confirm Pi's formats on Pi 1.9.1** from Pi's own documentation or package source, and record them in the execution record:
- the `type` values in `auth.json`
- how `models.json` resolves `apiKey`: literal key, environment variable name, or a `!command`
- which `settings.json` keys select the models and set the defaults

Don't guess: an entry of an unknown type is reported as "not copied (unknown type)".

`summary(agentDir, nonce)` returns, per provider:
- its **kind**: `api_key` | `account` | `env` (a `models.json` key that names an environment variable) | `command` (a `!command` key) | `unknown`
- whether it has a custom provider definition, and its model count
- a **fingerprint**: an HMAC-SHA256 of the provider's canonical JSON, keyed with a random `nonce` chosen by Railyard per comparison. Equal fingerprints mean the provider is identical on both sides, and a fingerprint can't be matched against a key later.

It also returns the model selection and its fingerprint.

**Acceptance**
1. The summary has the right kind for each fixture entry: an API key, an account sign-in, an `env` key, a `!command` key and an unknown type.
2. No summary contains any secret: a marker key `sk-RAILYARD-MARKER-…` placed in every secret field of the fixtures never appears in it.
3. Identical providers on two machines get equal fingerprints. Any change to a key, `baseUrl` or the model list makes them differ. The same provider summarized with two nonces gives different fingerprints.
4. Missing files, an empty folder and malformed JSON each produce a clear status, and never a crash. `$PI_CODING_AGENT_DIR` is respected.

**Verification:** unit tests over temporary agent folders. Tests never read or write the real `~/.pi`.

### S2: Apply a setup safely

`exportItems(agentDir, choices)` returns only the providers the user left checked, and the model selection limited to those providers. It **leaves out**:
- account sign-ins
- `env` and `command` keys
- every unknown type

`apply(agentDir, items, decisions)` makes the following changes:
- It writes missing providers.
- It skips identical ones.
- For a provider that differs, it applies the per-provider decision (`keep` | `replace`); `keep` is the default.
- It handles the model selection the same way, with one extra option, `add`: add the missing models only.
- It adds only model entries whose provider is usable at the destination after the copy.

Every write:
- re-reads the file immediately before merging, since Pi may have refreshed a token in the meantime
- writes a temporary file in the same folder with mode 0600, then renames it into place
- keeps one backup per changed file, `<file>.railyard-backup-<UTC timestamp>` (0600), and the newest three backups
- creates the agent folder as 0700 if it is missing

**Imported setups are untrusted** (a host could be compromised). Before applying anything to this computer:
- the incoming data is shape-checked: known fields only, string lengths capped, 1 MiB total
- `command` keys are refused
- a provider whose `baseUrl` differs from this computer's is shown with both URLs and needs its own confirmation, because a changed `baseUrl` would send this computer's key for that provider somewhere else

**Acceptance**
1. Missing providers are added, identical ones are untouched, and `keep` and `replace` both work. Every changed file has a backup, and only the newest three backups are kept.
2. An account sign-in's refresh-token marker never appears in the export, the SSH stdin capture, the destination files or any log.
3. Files written are 0600, and a created agent folder is 0700. Other entries in `auth.json` survive byte-for-byte as JSON values.
4. If the rename fails (simulated), the original file stays intact and no partial file is left behind.
5. A malformed, oversized or `!command` import is refused with a message. A changed `baseUrl` is held until confirmed.
6. After an apply, `pi auth check --provider <p>` on the destination reports `ready` for each copied API key provider. Run this with the fake Pi in tests, and with real Pi in the real check.

**Verification:** unit tests over temporary agent folders, plus a fake Pi that reads them.

### S3: Transport and refresh

- Add `railyard-relay pi-setup summary|export|apply`. Each reads one JSON request from stdin and writes one JSON result to stdout. Secrets never travel in arguments or environment variables. The subcommand writes nothing about keys to `relay.log`.
- Railyard runs it with the same SSH options and alias checks as `connect`, after making sure the relay is installed. Installing doesn't need Pi to be signed in.
- After an apply on a host, the running relay daemon (if any) stops its idle Pi processes so the next prompt reads the new setup. Working sessions are left alone. Railyard then reconnects, so `verifyPi` runs again.
- After an import to this computer, the local runner drops its cached model catalog and inspects Pi again. Open local sessions pick up the change the next time their Pi starts. If Pi 1.9.1 reloads `auth.json` without restarting, record that.

**Acceptance**
1. A host at `pi_signin` that has the relay installed can be summarized and applied without connecting to the daemon.
2. After applying to a host, the host reaches `connected` and a prompt runs, with no restart of Railyard.
3. A turn that is running on the host during an apply finishes normally.
4. After an import, this computer's model picker shows the imported models without restarting Railyard.
5. The marker key appears in none of: the `ssh` arguments (from the fake ssh's argument log and `ps` during a copy), `relay.log`, Railyard's console output and the IPC payloads sent to the renderer.

**Verification:** unit tests with the fake ssh, plus a check on the real-SSH container (R3/R4 hosts) with real Pi: copy an API key provider and the model selection, then send a real prompt.

### S4: Show the copy in the app

- When adding or connecting a host stops at `pi_signin` or `no-models`, the host's message gets a **Copy Pi setup from this computer…** button.
- The host panel gets **Copy Pi setup to this host…** and **Import Pi setup from this host…** actions.
- The copy dialog lists everything Railyard would copy as **checked rows**, one per provider. For example, "Azure: API key and 7 models" is checked. **Unchecking a row leaves that provider out entirely:** its key, its custom provider definition and its models in the model selection.
- Rows by status:
  - *Will be added* (missing on the destination): checked.
  - *Different* on the destination: unchecked, labeled "Replace <host>'s Azure key", so nothing is overwritten unless the user checks it (the per-provider conflict decision).
  - *Already the same*: shown without a checkbox.
  - *Sign in on the destination* (account sign-ins) and *set on the destination* (`env` keys): shown without a checkbox.
- The model selection is its own row, checked as "Add missing models" when anything is missing. It has a "Replace the whole selection" option.
- The Copy button names what will move ("Copy 2 API keys and 9 models") and is disabled when nothing is checked.
  - Each account sign-in row shows the exact command, for example `ssh -t dev-box pi auth login openai-codex`, with a copy button.
  - Before copying to a host, the dialog says: "API keys will be saved in Pi's folder on <host>. Anyone who can sign in as you there can read them."
  - An import with a changed `baseUrl` shows both URLs and needs that provider's row confirmed.
- The result shows what was copied, kept and skipped, and where the backups are.
- The dialog fits at 850×560 and works with the keyboard alone.

**Acceptance**
1. With the fake ssh and a `nosignin` host: Add host → **Copy Pi setup from this computer…** → Copy reaches `Connected`, and a prompt gets a reply.
2. Every missing provider starts checked, and every *different* one starts unchecked. Unchecking one provider (say Azure) leaves its key, its provider definition and its models out of the destination, while the other checked providers are copied.
3. Import from a host adds its models to this computer's picker, using a temporary local agent folder.
4. The dialog never contains the marker key: check the DOM and the accessibility tree.
5. Layout at 850×560 is checked with a screenshot in `review/`.

**Verification:** a new step in `electron/smoke-remote.mjs` with `PI_CODING_AGENT_DIR` pointing at temporary folders on both sides, plus browser tests for the dialog states.

### S5: Document it

Make the following updates:
- **README:** what is copied, what is not and why (account sign-ins, environment variables), backups and how to restore one, and the trust warning.
- **`remote-hosts-plan.md` Security:** the changed rule.
- **This plan:** an execution record.

**Acceptance:** each item above is covered, and the execution record lists every criterion as passed, failed or not run with a reason.

## Suggested commits

One commit per goal, S1 to S5, each passing `npm run typecheck`, `npm test` and `npm run test:browser`. Run `npm run package && npm run test:app` (`xvfb-run -a` on Linux) before the S3, S4 and S5 commits.

## Security

- **Consent:** credentials move only when the user starts a copy, in the direction the user picked, and only the items shown as copied.
- **Where secrets go:** a source file, main's memory for the duration of one copy, the stdin of one `ssh` command, and the destination file. Secrets never go to the renderer, logs, command-line arguments, environment variables or Railyard's own data folder.
- **Account sign-ins are never copied.**
- **Imports are untrusted:** shapes are checked, `!command` keys are refused, and a `baseUrl` change needs its own confirmation.
- **Files:** 0600 files in a 0700 folder, atomic replacement, and backups.

## Risks

- **Pi's file formats can change** between Pi versions. S1 checks them against Pi 1.9.1. Unknown entries are reported as not copied, never rewritten.
- **Pi writing at the same time** (a token refresh): the re-read before the merge and the atomic rename make this window small, though not zero. If Pi 1.9.1 has a lock file for `auth.json`, use it, and record that.
- **A host account shared with other people** exposes the copied keys to them. The dialog warns about this.
