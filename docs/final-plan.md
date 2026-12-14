# Final job: execution record

**Status:** Done on branch `final-impl` (from `macos-fixes-mac`, which the user checked on a Mac). This file records the final job's items that are not goals of an earlier plan. Items that change an earlier plan's goals are also recorded in that plan, as linked below.

## Platforms

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed up to `c309653` | The user, on a real Mac, branch `macos-fixes-mac`: the unit and browser tests and the packaged app's smoke tests (local, and remote hosts through the fake `ssh`), screenshots `review/*-darwin.png`. **Every item below came after `c309653` and was not run on a Mac.** |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`npm run typecheck`, `npm test`, `npm run test:browser`, `npm run package`, `xvfb-run -a npm run test:app`) before each UI item, real `ssh` to Docker sshd containers, and real Pi 1.10.0 with Azure (G). |
| Linux x64 (A5) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

The last full gate on Linux arm64 (at `c5346b0`): `typecheck` passed, `npm test` 338 and 18 passed, 0 failed, `test:browser` 105 passed, `package` and `test:app` (local and remote smoke) passed. `9b8edc9` and this record add only docs and real-ssh scripts.

## Items

Each item was one commit (or the commits listed), with a test that failed first where it changed code.

| Item | Result | Commits | How it was checked |
| --- | --- | --- | --- |
| A1 Symlinked home on a Linux host | Passed | `55fd85f` | Fake hosts `*-linkhome*` whose `$HOME` is a symlink; both checks fail with `34d6488`'s fix reverted. |
| A2 Pi setup copy applied all at once | Passed | `3510218` | Unit tests with a rename that fails on the 2nd and the 3rd file. [`pi-setup-sync-plan.md`](pi-setup-sync-plan.md), *Final fixes*. |
| A3 Every plausible review finding settled | Passed | `0d01f3f`, `7fe6a2c`, `d0d0e9d`, `44f35d4`, `32924c0`, `101fe05`, `4bbf4ae`, `26a3c47`, record `86cfe38` | Fixed with a test, or recorded why not, in the *Plausible findings: final decision* sections of [`side-panel-plan.md`](side-panel-plan.md), [`host-setup-plan.md`](host-setup-plan.md) and [`remote-hosts-plan.md`](remote-hosts-plan.md). |
| A4 T6.6 in the packaged app with two windows | Passed | `26baf45`, `c5346b0` | Packaged smoke: two app instances on one remote terminal. It found a bug (the other window's tab stayed with "Exited with code 129"), fixed. [`side-panel-plan.md`](side-panel-plan.md) T6.6. |
| A5 Ubuntu x64 packaged smoke under qemu | Not run | none | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| B Pi setup copy by part (key, models, base URL) | Passed | `9860f77` | Unit tests with marker keys, fake ssh, packaged smoke; real in G. [`pi-setup-sync-plan.md`](pi-setup-sync-plan.md), *Final fixes*. |
| C1 A terminal tab closes when its shell exits | Passed | `1c707b3` | Unit, browser and packaged-app tests (local and remote). [`side-panel-plan.md`](side-panel-plan.md), *Final fixes*. |
| C2 An exited tab never starts a new shell | Passed | `6f40c44` | The reported case did not reproduce; every path found was closed, with browser, fake-ssh, unit and packaged-app tests. [`side-panel-plan.md`](side-panel-plan.md), *Final fixes*. |
| D One draft per window | Passed | `8878fb4` | `tests/drafts.spec.ts`, `session-store.test.cjs` (D), packaged smoke (three ⌘/Ctrl+N give one draft, never saved, none after a relaunch). |
| E1 A page per host | Passed | `f90bf69` | `tests/host-page.spec.ts` (remote and This computer, New session on a host, Disconnect and Remove, 850×560, keyboard). |
| E2 Host terminals in the home folder | Passed | `4b744e7` | Unit tests (main, relay, remote terminals), `host-page.spec.ts`, packaged smoke: This computer's home, two at once; a remote host's home, `git clone`, **New session on** the host in the clone with a reply, two at once, one survives quit and is reattached. Security sections of [`remote-hosts-plan.md`](remote-hosts-plan.md) and [`side-panel-plan.md`](side-panel-plan.md) updated. |
| F1 Credential chip only on a problem | Passed | `c075e6a` | `tests/chrome.spec.ts`; the smokes wait for the model list instead of the chip. |
| F2 Pi's version per host, footer only on a problem | Passed | `364d17a` | `tests/chrome.spec.ts`, `host-page.spec.ts` (the footer warning opens This computer's page), smoke. |
| G Real Pi checks | Passed | `9b8edc9` | Real Pi setup copy of this computer's Azure key and models to a fresh container, real prompt replies (S3.2, H6.3), the side panel with real Pi, `pi auth login` opened and cancelled in a terminal, `sudo loginctl enable-linger` on a container with sudo; the key was deleted after. [`host-setup-plan.md`](host-setup-plan.md), *Real Pi end-to-end check* and *Assisted terminals for real*. |
| H Platform table and execution records | Passed | this commit | README and every plan's execution record. |
| I Product name in one place | Passed | `97f57cd` | `tests/product-name.test.ts`; README *Renaming*. |
| J Rename sessions by hand | Passed | `985b4a1` | Unit, browser and packaged smoke (local and remote), one check with real Pi 1.10.0. [`session-persistence-plan.md`](session-persistence-plan.md), *J*. |
| K1 Slash-command list | Passed | `5ca8ac4` | `tests/slash-commands.spec.ts` (draft, local, remote, 850×560, keyboard), `tests/slash-commands.test.ts`. |
| K2 Railyard's commands through Pi's RPC | Passed with the fake Pi | `db5c6b9` | Unit, browser and smoke tests (`/model`, `/thinking`, `/compact`, `/name`, `/export` local and remote, unknown `/foo` asks first). Not run with real Pi. |
| K3 Pi's own templates, skills and extensions | Passed with the fake Pi | `0b14a81` | Unit tests (local and relay: templates and skills offered, an unapproved project template needs approval, extensions off by default, on → an extension command and model appear), `host-page.spec.ts`, smoke (a template runs as a message). Not run with real Pi. |
| L Test runs leaving fake-host terminals | Passed | `edda04f`, `61d300b`, `0a3de3c` | `tests/fixture-cleanup.test.cjs` (a child test that fails with a busy terminal open, three ways); the watchdog now also survives a TERM sent to the test's whole process group. |
| N The window stays on the app page | Passed | `264c476`, follow-up `22ddc3e` | Packaged smoke tries eleven navigation vectors and checks the window a second later; `navigation-guard.test.cjs` (terminals end only when the page is really gone). |

## Not run

- **A5, Linux x64:** the development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root.
- **Every item above on macOS:** they came after the user's Mac run at `c309653`.
- **macOS x64:** no Intel Mac.
- **A real macOS machine as a remote host over sshd:** none available.
- **K2 and K3 with real Pi:** checked with the fake Pi only.
