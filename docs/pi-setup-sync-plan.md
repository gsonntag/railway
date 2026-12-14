# Plan: copy a Pi setup between this computer and a host

**Status:** Done. S1 to S5 are implemented on branch `pi-setup-impl`. See the [execution record](#execution-record).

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

  Nothing else is copied: no sessions, extensions, packages, skills, memory, keybindings or caches. Railyard runs Pi with `--no-mcp`, and with `--no-extensions` unless the host's "Load Pi extensions" setting is on (item K3).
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
- (final fix) changes all files at once: every temporary file and backup is made first, then all are renamed into place, and a failed rename puts the files already renamed back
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

## Execution record

Implemented on branch `pi-setup-impl`, based on `remote-hosts-integration`, December 2026. One commit per goal, S1 to S4, then this documentation (S5).

### Platforms

Updated at the end of the final job ([`final-plan.md`](final-plan.md)).

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed up to `c309653` | The user, on a real Mac, branch `macos-fixes-mac` (up to `c309653`): unit and browser tests and the packaged app's smoke tests (local, and remote hosts through the fake `ssh`), including S4 in the remote smoke. The final fixes (`3510218`, `9860f77`) came later and were not run on a Mac |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`typecheck`, `test`, `test:browser`, `package`, `xvfb-run -a npm run test:app`), real `ssh` to Docker sshd containers, and the real Azure copy with a real prompt (S3.2). |
| Linux x64 (Ubuntu packaged smoke under qemu) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

### Environment

- Client: Ubuntu 24.04.4 LTS arm64, Node 22.22.2.
- Local Pi: 1.10.0. Tests never read or wrote the real `~/.pi`; every test used temporary agent folders through `PI_CODING_AGENT_DIR`.
- Pi 1.9.1 was installed in a scratch prefix (`/tmp/pi-191`) to check its formats in the package source, and was copied into the real-SSH container for the S2.6 and S3 real checks.
- "Container" below means the Ubuntu 24.04.5 LTS aarch64 sshd container from `remote-hosts-plan.md` (`railyard-host3`, Node 22.22.2), this time with real Pi 1.9.1 instead of the fake Pi.

### Pi 1.9.1 formats

Paths are in the `@earendil-works/pi-coding-agent` 1.9.1 package, except `pi-ai/…`, which is `@earendil-works/pi-ai`.

- **Agent folder:** `$PI_CODING_AGENT_DIR` if non-empty (with `~` and `file://` expanded), else `~/.pi/agent`. `--agent-dir` sets the variable. Files are `<dir>/auth.json`, `<dir>/models.json` and `<dir>/settings.json` (`dist/config.js` `getAgentDir`; `dist/utils/paths.js`; `docs/configuration.md` "Agent directory").
- **`auth.json`:** an object keyed by provider ID, one credential each, plain JSON without comments (`dist/core/auth-storage.js` `parseStorageData`, `ReadOnlyAuthStorage.load`). There are exactly two `type` values, and Pi throws on any other (`pi-ai/dist/auth/types.d.ts`):
  - `api_key`, with `key?: string` and `env?: Record<string, string>`. `key` resolves like a `models.json` `apiKey`, with `env` checked before the process environment (`auth-storage.js` `read`; `docs/providers.md`).
  - `oauth`, with `access`, `refresh`, `expires` and any extra fields (`OAuthCredentials`).
  - Pi writes it with mode 0600 in a 0700 folder (`AUTH_FILE_WRITE_OPTIONS`, `ensureParentDir`).
- **Precedence:** `--api-key`, then `auth.json`, then `models.json` `apiKey`, then the environment (`docs/models.md`).
- **`models.json` `apiKey`** (`dist/core/resolve-config-value.js`; `docs/models-configuration.md`): a value starting with `!` is a shell command whose trimmed output is the key. Anything else is a template: `$NAME` or `${NAME}` reads an environment variable, `$$` is a literal `$`, and `$!` a literal `!`. A template with no variable is a literal key. A template whose variable is unset or empty gives no key. `headers` values resolve the same way. Pi's own labels are `models_json_command`, `environment` and `models_json_key` (`dist/core/provider-composer.js`).
- **`models.json` shape:** `{ "$schema"?, "providers": { <id>: { name, baseUrl, apiKey, api, oauth, headers, compat, authHeader, models[], modelOverrides } } }`. It allows `//` comments and trailing commas (`dist/core/model-config.js` `ModelConfig.load`, `ProviderConfigSchema`; `dist/utils/json.js` `stripJsonComments`).
- **`settings.json`:** `enabledModels` (patterns, as for `--models`), `defaultProvider`, `defaultModel` and `defaultThinkingLevel` (`off` to `max`, default `medium`) (`docs/settings.md` "Model and thinking"; `dist/core/settings-schema.js`). `modelThinkingLevels` exists but is not copied.
- **Reloading:** Pi's `AuthStorage` re-reads `auth.json` when it changes, so a running Pi picks up a new key. `models.json` is read only at start, so a new custom provider needs a new Pi process.
- **Lock files:** `auth.json` is locked with `proper-lockfile` on its real path, as the folder `<realpath(auth.json)>.lock`, stale after 30 s (`auth-storage.js` `FileAuthStorageBackend.withLock`). `settings.json` is locked as `settings.json.lock` (`dist/core/settings-manager.js` `acquireLockSyncWithRetry`). `models.json` has no lock. Railyard uses the same two locks.

### Results

| Criterion | Result | How |
| --- | --- | --- |
| S1.1 right kind for each fixture entry | Passed | Unit tests over temporary agent folders (`runner/pi-setup.test.cjs`) |
| S1.2 marker key never in a summary | Passed | Unit tests |
| S1.3 fingerprints equal when identical, differ on change and per nonce | Passed | Unit tests |
| S1.4 missing files, empty folder, malformed JSON, `$PI_CODING_AGENT_DIR` | Passed | Unit tests |
| S2.1 add, skip, `keep`, `replace`; backups, newest three kept | Passed | Unit tests |
| S2.2 refresh-token marker never leaves | Passed | Unit tests (export, stdin capture, destination files, logs) |
| S2.3 0600 files, 0700 folder, other `auth.json` entries survive | Passed | Unit tests |
| S2.4 failed rename leaves the original and no partial file | Passed | Unit tests (simulated rename failure) |
| S2.5 malformed, oversized and `!command` imports refused; `baseUrl` change held | Passed | Unit tests |
| S2.6 `pi auth check` reports `ready` after an apply | Passed | Fake Pi in unit tests; real Pi 1.9.1 on the container: `pi auth check --json --provider openai` reported `ready`, `api_key` after a copy (`not_ready` before) |
| S3.1 summarize and apply at `pi_signin` without the daemon | Passed | Fake ssh tests |
| S3.2 host reaches `connected` and a prompt runs | Passed | Fake ssh tests. On the container the host went from needs attention (`pi_signin`) to `connected` after the copy (marker key). Real (2026-12-14, `tests/real-ssh/real-pi-e2e.cjs`): this computer's real Azure setup copied to a fresh host per part (`azure/key` and `azure/baseUrl` will_add, `openai-codex` account without a checkbox), `pi_no_models` → `connected`; the host's key and base URL equal this computer's (compared, not shown); the selection kept `azure/gpt-6.2-sol` and `azure/gpt-6-luna` and dropped `azure/grok-4.7` and the `openai/gpt-5.5` default, so the picker lists 2 known models; a prompt to `azure/gpt-6.2-sol` replied "ok". See `host-setup-plan.md`, *Real Pi end-to-end check* |
| S3.3 a running turn finishes during an apply | Passed | Fake ssh tests |
| S3.4 imported models appear in the local picker without a restart | Passed | Fake ssh tests |
| S3.5 marker key absent from ssh arguments, `relay.log`, console and IPC | Passed, except `ps` | Fake ssh argument log and IPC payloads in tests. On the container: `relay.log`, the plan and result payloads, and the console were clean. **A `ps` capture during a copy was not run**; the payload goes over stdin by design |
| S4.1 `nosignin` host: copy reaches `Connected` and a prompt replies | Passed | Packaged smoke test (`electron/smoke-remote.mjs`, fake ssh, fake Pi) |
| S4.2 missing rows checked, different rows unchecked, unchecked provider left out | Passed | Packaged smoke test and browser tests |
| S4.3 import adds a host's models to the local picker | Passed | Packaged smoke test with a temporary local agent folder |
| S4.4 marker key not in the DOM or accessibility tree | Passed | Packaged smoke test and browser tests |
| S4.5 850×560 layout | Passed | Screenshot `review/pi-setup-850x560-linux.png` (not committed, per repo convention) |
| S5 README, `remote-hosts-plan.md` Security, this record | Passed | README "Copy a Pi setup"; the changed rule in `remote-hosts-plan.md` Decisions and Security; this section |

### Deviations and decisions

**S1: read and compare**
- A fifth kind, `none`, covers a provider with no key at all, such as a local model server.
- An account sign-in's fingerprint covers only `{ "type": "oauth" }`, so token refreshes don't make two machines look different, and no token goes into a hash.
- Environment variable names in a summary are limited to `[A-Z][A-Z0-9_]{0,63}`. Other names are not shown.
- Provider IDs that don't match the allowed pattern are counted in `skippedProviders` and not otherwise reported.
- Parse error messages are never passed on, since they can quote file contents.
- A summary contains no `baseUrl`, headers or command text.

**S2: export and apply**
- Shapes: `choices` is `{ providers[], selection? }`; `items` is `{ version, providers: { <id>: { auth?, models? } }, selection }`; `decisions` is `{ providers: { <id>: keep | replace }, selection: keep | replace | add, confirmedBaseUrls[] }`.
- Export is strict: a provider whose `apiKey` or headers read an environment variable counts as `env` and is left out, even when `auth.json` also has a key for it.
- `apply` runs the import check again in both directions, not only for imports.
- A `baseUrl` change is held, and listed in `held`, unless it is confirmed. A new provider that brings its own key is exempt. Differing credential environment variable names are also flagged.
- `replace` never deletes. It overwrites only the parts that come in.
- A provider counts as usable at the destination after the copy when it has an `api_key` or `oauth` entry in `auth.json`, or any `models.json` definition.
- `enabledModels` entries without a `provider/` prefix are dropped, since they can't be tied to a provider.
- Model selection: a destination without any selection keys gets the copied selection. `add` doesn't create `enabledModels` when the destination has none. Defaults are filled only where missing.
- A file that didn't exist gets no backup.
- Rewriting `models.json` drops its comments. The backup keeps them.
- Files are written in the order `models.json`, `auth.json`, `settings.json`.
- Locks: Railyard takes Pi's own locks, the folder `<realpath(auth.json)>.lock` (created with `mkdir`) and `settings.json.lock`. It waits up to 10 s, takes over a lock older than 30 s, and doesn't refresh its lock while holding it.
- A malformed destination file is never overwritten.

**S3: transport and refresh**
- `baseUrl` confirmation applies only to imports. A copy to a host sends the user's own configuration, so it is confirmed automatically.
- Imports are stricter than S2's `apply`: a provider with an unconfirmed `baseUrl` change is left out even when it is new, so a key from this computer's environment can't be sent to a new URL.
- To find `baseUrl` changes, an import's plan exports from the host once. Secrets pass through main twice (plan and copy) and are never kept between the two.
- A plan gets a token that lasts 10 minutes and is used once. One copy runs per host at a time.
- Refresh after a copy to a host: a connected host runs `verifyPi` again over its existing connection; otherwise Railyard calls `connect()`.
- Local idle sessions are not stopped after an import. They pick up the change the next time their Pi starts. On a host, the daemon stops idle Pi processes through a new `reload_pi` request. An older relay answers `reloaded: false`.
- `pi-setup` needs a host that passes the full `check()` (Node, Pi 1.9.1 or newer, linger), the same as `connect`.
- Pi 1.9.1 re-reads `auth.json` when it changes, so a running Pi picks up a new key. `models.json` is read only at start.

**S4: the app**
- `verifyPi`'s no-models result now has its own code, `pi_no_models` (it was `pi_not_ready`), so the copy button can be offered for it.
- The Copy button counts the models in the checked providers' own definitions. A built-in provider that gets only a key adds 0 models. A copy of only the selection reads "Copy the model selection".
- The selection row's "Add missing models" checkbox is unchecked when nothing is missing. "Replace the whole selection" is a second checkbox, shown only when the destination has a different selection.
- An import row with an unconfirmed `baseUrl` change stays checked but is left out until "Use the new URL for <provider>" is ticked.
- The trust warning is shown on every copy to a host.
- At `pi_signin`, the host panel can show two equivalent copy buttons (the message's and the panel's).
- The sign-in command's Copy button falls back to `execCommand`, so no clipboard permission was changed.
- The result lists what was copied, kept and skipped, the models, and the backups with their full paths on the destination.

### Review fixes

A reviewer subagent read the finished S1 to S5 work. Its confirmed findings were fixed, each with a test that fails without the fix:

1. **An import wrote providers the user didn't choose** (b9d4fba). Main now passes on only the chosen providers, and only the selection the user asked for. A provider that is new on the destination and sends its key to a new URL is held like any other `baseUrl` change.
2. **A merged `models.json` that Pi would reject was written** (3ef8d79). Before writing, Railyard runs `pi --list-models` on the merged file in a private temporary folder, and refuses the copy if Pi reports a schema error. Checked with real Pi 1.9.1.
3. **The copied selection lost the destination's own providers** (c257740). The export now keeps selection entries for providers the destination already has. An unchecked new provider still stays out.
4. **`PI_CODING_AGENT_DIR=file://…` was read as a relative path** (5ce1ea5). It is now converted like Pi's `normalizePath` does.

Also fixed:
- **Base URLs in the dialog hide credentials** (e210ef1). A user name, password, query or fragment is shown as `…`. This was a "plausible" finding; it was fixed because it is the safer choice. The full URLs are still what is compared.
- **Lock race in the relay** (c34e601). This came from the remote-hosts work and showed up under the full gate's load. A daemon holding the takeover deleted `relay.pid` even when its second look found the file missing, so it could delete a lock a rival daemon had just created. Now it deletes the lock only if the file is still there, still stale, and the same file it checked.

Plausible findings that were not fixed: none besides the base URL one above.

### Final fixes

- **A copy is applied all at once** (`3510218`, Fix: apply a Pi setup copy all at once, rolling back on failure). A failure part-way used to leave `models.json` written without `auth.json` or `settings.json`. Now every changed file is merged and checked first (`models.json` with `pi --list-models`), with the `auth.json` and `settings.json` locks held until the end. Each is written to its own 0600 temporary file, every existing one is backed up, and then they are renamed into place together. If a rename fails, the files already renamed are put back from their backups (a file that didn't exist is removed), temporary files and this copy's backups are removed, and the folder is as before. If a file can't be put back, its backup is kept and the error names it. `models.json` has no lock, so if it changed while Railyard waited for the other locks, the copy stops without changing anything. Tested with a rename that fails on the 2nd and on the 3rd file.

- **A provider's key and its models are compared and copied separately** (`9860f77`, Fix: compare a provider's key and models separately in the Pi setup copy). The real case: Azure had the same key on both machines, but this computer's `models.json` defined 7 custom Azure models (`grok-4.7`, `kimi-k3.1-pro`, `gpt-6.2-astra`, …) and `dev` had no `models.json`. The whole provider counted as different, started unchecked as "Replace dev's azure key", and the models never came across; the copied selection then named `grok-4.7`, which Pi on `dev` doesn't know, so the picker showed 2 models. Now:
  - **Parts.** A provider has up to three parts, each its own row: its **key** (the effective key: `auth.json`, else a `models.json` `apiKey`, else a built-in provider's environment variable), its **models** (its `models.json` entry without `apiKey`), and a **base URL** that only an environment variable sets. A part missing on the destination is checked ("azure: add 7 models", "azure: API key", "azure: base URL from AZURE_OPENAI_BASE_URL"); one that differs is unchecked ("Replace dev's azure models", "Replace dev's azure key"); one that is the same has no checkbox. Unchecking a part drops only that part. The summary (version 2) fingerprints each part with the per-comparison nonce: `key`, `definition` and `baseUrl`. The definition is fingerprinted with its effective base URL, so a destination whose `baseUrl` came from this machine's variable matches.
  - **Where a key goes.** A copied key is always written to the destination's `auth.json` as an `api_key` entry, where Pi reads it before `models.json`. So a `models.json` `apiKey` travels as an `auth.json` key, and the definition never carries a key. The destination's key is compared as its `auth.json` entry, else its `models.json` `apiKey`. Replacing a definition overwrites the fields that come in and keeps the destination's own `apiKey`. A key part never replaces a destination's account sign-in: that row has no checkbox.
  - **Keys from environment variables.** A built-in provider's key variable (Pi 1.10.0's list in `pi-ai` `dist/env-api-keys.js`; Anthropic only `ANTHROPIC_API_KEY`, no AWS or Google ADC credentials), and a template key (`$NAME`, `${NAME}`) whose variables are all set, count as that machine's key. The environment is main's `process.env` for this computer, and the relay's resolved login-shell environment (`relay/shell-env.cjs`, as the daemon uses) for a host; `pi-setup summary` and `export` resolve it once per call. The value is fingerprinted like any key; it travels only in the export and the apply payload over ssh stdin. A value is written escaped (`$` as `$$`, a leading `!` as `$!`) so Pi reads it back as the same literal. A template whose variable isn't set is still shown as "Key from X. Set it on dev."
  - **Base URLs from environment variables.** In Pi 1.10.0 only Azure has them (`pi-ai` `dist/api/azure-openai-config.js` `resolveAzureBaseUrl`): `AZURE_OPENAI_BASE_URL`, then `AZURE_OPENAI_RESOURCE_NAME` (offered as the URL Pi builds from it, `https://<name>.openai.azure.com/openai/v1`). Both beat a `models.json` `baseUrl` in Pi. Cloudflare's account and gateway IDs fill a URL template but aren't URLs, so they aren't offered. The part is offered only when the source's `models.json` has no `baseUrl` for the provider and the value is an http(s) URL. It is written as `models.json` `providers.<p>.baseUrl`, shown through `displayUrl` (credentials hidden), and on an import it goes through the existing base URL confirmation. If the destination sets a different URL with its own variable, the row has no checkbox ("dev sets its own with AZURE_OPENAI_BASE_URL"), since a `models.json` value would not take effect there. That URL is the only environment value that leaves its machine.
  - **Base URL confirmation per part.** An import plan checks each provider three ways: its key alone, its models and base URL alone, and whole. A new provider that brings its own key stays exempt only while its key row is checked; unchecking the key makes its URL need confirming. The apply decision is now per part: `decisions.providers[id]` is `keep | replace` or `{ key, models }`.
  - **Pi extensions.** Pi 1.10.0 registers extension providers with `pi.registerProvider()` from an extension's factory (`docs/custom-provider.md`, `docs/extensions.md`); with `--no-extensions` (as Railyard runs Pi) none load, including Pi's built-in `llama` extension. The signal Railyard uses: a provider with no `models.json` definition that is neither in Pi 1.10.0's built-in provider list (`pi-ai` `dist/providers/all.js` `builtinProviders()`, plus `google-ai-ultra`) nor listed by that machine's own Pi (`pi --list-models --no-extensions --offline` with a stand-in key, see below). Such a provider (for example `claude-bridge`, `antigravity`) gets one row without a checkbox, "Needs a Pi extension, not copied", is never exported (reason `extension`), and its selection entries never travel.
  - **The selection names only models the destination will know.** Before writing the selection, the destination runs its own Pi once: `pi --list-models --no-extensions --offline` in a private folder with the merged `models.json` and a stand-in `api_key` for each provider the selection names, so Pi lists every model of those providers (built-in and defined), not just signed-in ones. No real credential and no environment besides `PATH` (and the test-only `RAILYARD_FAKE_*`) reach it. Entries naming a model that isn't there are dropped, and so is a default model that isn't; the result says "Left out of the model selection: grok-4.7 (not defined on dev)." Matching follows Pi's loosely: a `:level` suffix is ignored, a glob needs one match, and a plain ID matches exactly or as part of an ID. A built-in provider that Pi lists no models for keeps its entries, since Pi may need more than a key to list them. If Pi can't be run, nothing is dropped. The same listing (without a `models.json`, in the system temporary folder) tells a summary which providers Pi knows, so a newer Pi's providers, and the fake Pi's `test`, aren't mistaken for extensions.
  - **Tests.** Every secret field holds `sk-RAILYARD-MARKER-<random>`, including environment keys and a credential in an environment base URL; the tests assert it never appears in a summary, plan, result, console output or file it shouldn't reach, and that other environment values are never exported. The test fixtures and the packaged smoke test now clear the provider variables from their environment (`withoutProviderEnv` in `tests/ssh-helpers.cjs`), because this machine has real `ANTHROPIC_API_KEY`, `AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_BASE_URL` set and a copy would otherwise read them. The fake Pi's `--list-models` now lists like Pi: a small built-in stand-in catalog for providers with a key in `auth.json`, plus every `models.json` model.
  - **Decisions not covered elsewhere.** Without a `models.json` definition a key alone is still offered for a custom provider whose definition can't be copied (its headers use a command or variable); it does nothing there until the definition exists. Leftover reasons are per part, so a provider can appear both as copied (its models) and as skipped (its key from an unset variable). A definition that differs only because the source's base URL comes from a variable and the destination's from `models.json` with a different value shows as different models.

### Not run

- A real macOS machine as a host over sshd. None was available. (The fake-ssh tests and the remote smoke, S3 and S4, ran on the user's Mac up to `c309653`.)
- Linux x64 and macOS x64: see Platforms.
- A `ps` capture during a copy. The payload travels on the ssh command's stdin by design, and the fake ssh's argument log showed no secret.

### Open problems

- **Flakes.** An unidentified server test failed once during S2 (89 of 90 passed); four reruns were clean. An S3 test once failed with `ENOTEMPTY` while removing a `/tmp/railyard-ssh-*` folder. Neither was reproduced.
- **`models.json` comments are lost** when Railyard rewrites the file. The backup keeps them.
- **Unchecking a provider can't remove it** from the destination. It only leaves it out of this copy. `replace` also never deletes.
- **Lock takeover:** Railyard takes over a lock older than 30 s and doesn't refresh its own, so a very slow write could overlap with Pi. The window is small.
- **Unknown kinds** (and `!command` and `env` keys) are reported as not copied. A future Pi format change shows up this way rather than being copied.
