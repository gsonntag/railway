# Approved implementation plan: local Pi runner for macOS and Ubuntu

**Status:** Approved and implemented. Native Ubuntu runtime verification remains outstanding.

## Objective

Turn the mock desktop workspace into a working local development app on macOS and Ubuntu. A user chooses a local project folder, sees Pi and the available model and credential source, sends a coding task, and watches Pi respond and work in that project. Keep the backend independent of React and Pi-specific details out of the UI, without building a plugin framework or remote server before they are needed.

## Scope and decisions

- The local server is an Electron-main-owned backend, not a daemon or HTTP listener. The Electron desktop app (packaged or launched locally for development) runs real sessions; the Vite browser preview remains explicitly simulated.
- Reuse an already-installed, supported Pi CLI and its existing Pi credentials. Setup and changing sign-in methods happen in Pi. Railyard displays the effective credential source, never asks for or stores a key, and never silently changes billing source. Support an explicit Pi binary path for GUI launches that do not inherit terminal PATH.
- Start with one explicitly chosen, trusted project folder per session, locked after the first accepted message. No home-directory fallback or multi-folder allowlist in live mode. Pi's normal development tools run as the current OS user; a selected working directory is not a sandbox. Disable extensions, MCP, skills, and prompt templates in the initial integration.
- ~~Keep sessions and queues in memory for v1. Closing the app ends live work and discards app session state.~~ **Superseded** by [`session-persistence-plan.md`](session-persistence-plan.md): sessions are now saved in Pi's session folder and Railyard's session cache, and resume after relaunch. Queues are still kept in memory only. Remote machines, in-app login, signed installers, and additional harnesses are out of scope.

## Goals and acceptance

### G1 — Add a small local backend and desktop bridge

Add a transport-independent session service with a small typed contract for setup, workspace selection, prompts, cancellation, and normalized status/reply events. Host it in Electron main behind a sandboxed preload with explicitly named IPC methods. Validate payloads and the originating workspace top frame. Keep the renderer off the network and keep Pi messages, credentials, and process handles behind the bridge.

**Acceptance:** The backend can be exercised without React or Electron. There are no listening sockets or generic IPC, filesystem, shell, or subprocess methods exposed to the renderer. Packaged production launch preserves the bundled origin, navigation restrictions, sandbox, and disabled Node integration.

**Verification:** Unit-test payload and sender rejection and run a packaged Electron smoke test that inspects isolation and the exposed bridge.

### G2 — Connect to installed Pi and reuse its credentials

Implement one Pi adapter over stdio JSONL, without a new runtime dependency unless demonstrated necessary. Probe the supported CLI, expose only models in Pi's current model-cycling scope (or Pi's default available set when no explicit scope exists), query their effort with structured RPC, and use Pi's credential check without credential output. Show Pi, provider/model, and effective sign-in or API-key type; handle unsupported or unavailable credentials without guessing. Provide clear setup instructions and refresh after changes.

**Acceptance:** Display only the models Pi has scoped for cycling and their supported effort values; distinguish a supported subscription sign-in from an API key without showing or copying a secret. Missing Pi, incompatible version, and missing or expired credentials produce actionable setup or retry guidance rather than mock output.

**Verification:** Test structured responses, alternate auth sources, missing executable, malformed output, and errors with a stand-in Pi subprocess. Check both supported auth paths with real Pi when test credentials are available and record any unverified path.

### G3 — Run isolated live conversations in chosen local folders

Use one lazily started Pi child per live session, with a canonical, explicitly selected working folder. (Conversation context was in memory in v1; it is now saved, see [`session-persistence-plan.md`](session-persistence-plan.md).) Translate streamed text and basic tool activity into session-keyed events. Treat Pi settlement, not prompt acceptance, as completion. Preserve ordered queue and editing controls: a busy send or queue promotion becomes the next message after current work settles, ahead of the normal queue; label it accordingly rather than implying mid-run steering. Snapshot the selected model and effort per message. Stop cancels current work and pauses automatic queue dispatch; failures pause the queue and are never replayed automatically. Shut down owned children on app quit.

**Acceptance:** A live session streams and can modify a chosen test project using Pi; a follow-up retains context. Switching sessions does not misroute output or mix working folders. Queue operations, stop, child exit, and app shutdown have explicit state transitions and do not double-send prompts or silently continue queued work.

**Verification:** Exercise two temporary workspaces with a deterministic fake Pi, checking working directories, setting snapshots, stream routing, queue order, cancellation/failure, and process cleanup. Run an opt-in real Pi smoke test in a disposable project to verify a benign edit and contextual follow-up.

### G4 — Make the desktop UI honest about live and preview modes

Open the desktop app into a clean Local workspace instead of the seeded remote transcript. Keep the existing chat layout and keyboard behavior where possible. Add project selection and a concise trust notice, real readiness and transcript states, and predictable Send/Stop behavior. Retain the seeded mock only in the browser preview, with no possibility of a real run from that mode.

**Acceptance:** In the desktop app, the user can go from launch to a real Local reply without fake runners/models or a simulated transcript. Blocked sends state what to fix and preserve drafts. The browser preview remains clearly simulated; the composer and sidebar remain usable at the supported minimum window size.

**Verification:** Run browser-preview regression tests and desktop-flow tests using fake Pi, including first-run setup, folder validation, keyboard controls, and minimum-window layout.

### G5 — Package and verify on macOS and Ubuntu

Extend the existing Forge packaging and desktop smoke scripts to the native host platform; target a local macOS app bundle and unpacked Ubuntu desktop app first. Document prerequisites, build, setup, launch, credential troubleshooting, and supported platform/version coverage. Use deterministic smoke tests on both systems without provider credentials and keep live provider testing opt-in.

**Acceptance:** A packaged artifact launches and completes a fake-Pi chat end to end on macOS and Ubuntu with the Vite server stopped and Electron sandboxing enabled. Documentation names only versions and architectures actually tested. Build, type checks, unit tests, and browser-preview tests pass; any real-provider checks not run are reported explicitly.

**Verification:** Run native macOS and Ubuntu jobs, using a display server such as Xvfb on headless Ubuntu. Run packaged smoke and port-free backend tests on each; record opt-in real Pi results separately.

## Risks

- Pi can read, write, and run commands as the user. Clearly disclose this before starting work, offer no misleading permission controls, and do not suggest an Electron renderer sandbox restricts Pi's tools.
- Pi's RPC shape differs by version. Document and test a supported version and reject incompatible installations with actionable guidance; never parse terminal UI output.
- GUI-launched apps may not inherit shell PATH or exported keys. Test packaged launch, support an explicit executable path, and recommend Pi-managed login or keys for GUI use.
- An API key may itself be subscription-backed. Display the credential mechanism returned by Pi, not a guessed billing plan. Do not pass raw diagnostic or auth payloads into the renderer.

## Execution record

- macOS arm64: packaged app built and passed the end-to-end fake-Pi smoke test, including separate project folders, a context-preserving follow-up, queue pausing/resume after failure, renderer isolation, and the minimum window size.
- The installed Pi 1.9.1 CLI was exercised without making a model request: RPC model discovery returned the three models in Pi's current scope, and a selected scoped model returned five thinking levels. No account sign-in was tested; a real provider request was made later (last item).
- Ubuntu x64: the Electron package was cross-built on macOS and its Linux executable and bundled application files were inspected. The app was **not** launched on Ubuntu x64, and still has not been (see Platforms). The packaged smoke later passed natively on Ubuntu 24.04 arm64.
- Automated checks on macOS: type-check, local-runner and workspace-state tests, browser-preview tests, production build, and packaged Electron smoke all passed.
- Follow-up UI changes after first use: the in-app trust banner was removed at the user's request (the README still states that the project folder is not a sandbox); a reply's progress line says "Working…" instead of "Starting Pi…", because Pi starts only once per session; and the duplicate "Complete" badge was removed. A real Pi request through the local backend (GPT-6.2 Sol via an Azure API key, thinking level low) edited a file in a throwaway project and answered a context-dependent follow-up.

### Results by goal

| Goal | Result |
| --- | --- |
| G1 Local backend and desktop bridge | Passed on macOS arm64 and Linux arm64 (unit tests, packaged smoke: renderer isolation, sandbox, navigation guard) |
| G2 Installed Pi and its credentials | Passed (RPC model discovery and thinking levels with real Pi 1.9.1 on the Mac; credential states with the fake Pi). Account sign-in: not run, no account sign-in was tested |
| G3 Live conversations in chosen folders | Passed (fake-Pi smoke on both platforms; a real Azure request on the Mac edited a file and answered a follow-up) |
| G4 Honest live and preview modes | Passed (browser tests, packaged smoke at the minimum window size) |
| G5 Package and verify on macOS and Ubuntu | Passed on macOS arm64 and Ubuntu 24.04 arm64. Ubuntu x64: not run (see Platforms) |

### Platforms

Updated at the end of the final job ([`final-plan.md`](final-plan.md)).

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed | The user, on a real Mac: the packaged app's fake-Pi smoke and a real Pi request (above); later every suite again on `macos-fixes-mac` (up to `c309653`) |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`typecheck`, `test`, `test:browser`, `package`, `xvfb-run -a npm run test:app`). |
| Linux x64 (Ubuntu packaged smoke under qemu) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

## References

- [Pi RPC protocol](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- [Pi RPC commands](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md)
- [Pi CLI](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md)
- [Pi subscription setup](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/subscriptions.md)
- [Electron security guide](https://www.electronjs.org/docs/latest/tutorial/security/)
- [Tether ACP client reference](https://github.com/gsonntag/tether/blob/7602be3/runner/src/adapters/acp/client.ts)
