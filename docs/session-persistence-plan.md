# Plan: saved sessions and a host-aware session cache

**Status:** Implemented on the `saved-sessions` branch; see [Execution record](#execution-record). Builds on the local Pi runner described in [`implementation-plan.md`](implementation-plan.md).

## Objective

Make Railyard sessions survive quitting and relaunching the app. Two layers do this:

1. **Pi's own session store** keeps the conversation the model needs. Railyard stops running Pi with `--no-session`, so its sessions are saved in Pi's normal folder (`~/.pi/agent/sessions/`) and can be resumed both by Railyard and by `pi --resume` in a terminal.
2. **A Railyard session cache** in the app's data folder keeps what the UI needs without any running Pi: the sidebar list, each transcript as shown, and the **last known state** of each session.

The cache is designed now for remote hosts later (see [Constraints from remote hosts](#constraints-from-remote-hosts)). This plan builds only the local case.

## Constraints from remote hosts

These describe the intended future behavior. They are not built in this plan, but the data model and state names must support them without migration:

- A session belongs to a **host**. Today the only host is this computer. Later, an agent process on a remote machine (the "relay") runs a session independently of this computer, keeps working if this computer sleeps or Railyard quits, and holds the authoritative history.
- On launch, Railyard **does not connect** to any host. It shows sessions from the cache only.
- Each cached session records the state it was in when Railyard last heard from it. A session last seen working shows as "was working when you left".
- Selecting such a session reconnects to its host and fetches updates. A later setting, off by default, may auto-reconnect to hosts of sessions last seen working.
- Therefore the cache is a display copy, never the source of truth for the model's context, and the state field means "last known", not "current".

## Scope

In scope:
- Saving Pi sessions in Pi's default session folder for each project directory, named after the Railyard session title.
- A Railyard cache of the session list, transcripts and last known state, written by the Electron main process.
- Restoring the sidebar and transcripts on launch, and resuming a restored session's Pi conversation on its next message.
- Marking local sessions that were working when Railyard quit or crashed as interrupted.

Out of scope (follow-ups):
- Remote hosts, the relay, reconnecting and the auto-reconnect setting.
- Deleting, renaming, searching or archiving sessions from the UI.
- Listing or importing Pi sessions that were started in a terminal.
- Saving queued messages or unsent drafts. On relaunch, the queue and composer start empty.
- Restarting interrupted work automatically. Nothing is ever re-sent without the user sending it.
- Multiple windows.

## Decisions

- **One ID for both layers.** The Railyard session ID (a UUID created in the renderer) is passed to Pi as `--session-id <id>`. Pi opens that session if it exists in the project directory's session folder, or creates it. A UUID satisfies Pi's ID rules (letters, numbers, `.`, `_`, `-`; starts and ends with a letter or number).
- **Only the per-session workers save.** The model-catalog Pi process (started in the home directory to list models) keeps `--no-session`.
- **Main owns the cache.** The Electron main process writes the cache from the same Pi events it forwards to the renderer, so the cache stays correct even while no window is open. The renderer only reads it through the bridge.
- **Paths never come from the renderer.** A restored session's project folder is read from the cache in the main process. The renderer still chooses folders only through the native folder dialog.
- **Persist on first accepted send.** A session that never had a message accepted is not saved. This matches the existing rule that a session binds to its folder on the first non-blank send.

## Cache format

Location: `<userData>/sessions/`, where `<userData>` is Electron's `app.getPath('userData')` (on macOS, `~/Library/Application Support/Railyard`).

`index.json`:

```json
{
  "version": 1,
  "sessions": [
    {
      "id": "6f1c…",
      "host": { "kind": "local" },
      "title": "Fix the greeting",
      "cwd": "/Users/me/project",
      "modelId": "azure/gpt-6.2-sol",
      "effort": "low",
      "createdAt": "2026-12-13T08:00:00.000Z",
      "updatedAt": "2026-12-13T08:01:30.000Z",
      "state": "idle"
    }
  ]
}
```

`<id>.json`, one per session:

```json
{
  "version": 1,
  "turns": [
    {
      "id": "a2b…",
      "prompt": "…",
      "modelId": "azure/gpt-6.2-sol",
      "modelName": "GPT-6.2 Sol (Azure)",
      "effort": "low",
      "delivery": "next",
      "text": "…",
      "activity": "Using edit",
      "status": "done",
      "startedAt": "…",
      "settledAt": "…"
    }
  ]
}
```

- `state` is one of `idle`, `working`, `stopped`, `failed`, `interrupted`. It is the last known state.
- `status` per turn matches the renderer's existing values: `active`, `done`, `error`, `stopped`. `delivery` is optional (`next` or `queued`).
- `host.kind` is `local` for every session in this plan. Remote kinds are added later without changing existing records.
- Unknown fields are kept when rewriting a record, so newer versions can add fields without older ones dropping them.

## Goals and acceptance

### G1: Save Railyard's Pi sessions in Pi's session store

Change `electron/local-server.cjs` so session workers start Pi with `--session-id <sessionId>` and without `--no-session`, keeping every other flag (`--no-extensions`, `--no-mcp`, `--no-skills`, `--no-prompt-templates`, `--tools …`). The catalog process keeps `--no-session`. After the first accepted prompt, send `set_session_name` with the Railyard title, ignoring failure. Starting a session whose Pi session file already exists in that directory resumes it.

**Acceptance**
1. Session workers' arguments contain `--session-id <sessionId>` and not `--no-session`. The catalog process's arguments contain `--no-session` and no `--session-id`.
2. After a real Pi exchange in a project folder, a session file whose name contains the Railyard session ID exists under `~/.pi/agent/sessions/<folder for that project>/`, and `pi --resume` run in that project lists it with the Railyard title.
3. Quitting Railyard and starting a session again with the same ID and folder resumes the conversation: a follow-up that depends on the earlier exchange is answered correctly.
4. Pi's own `--no-session` behavior for the catalog is unchanged: listing models creates no session file in the home directory's session folder.

**Verification**
- Unit test: extend `tests/fake-pi.cjs` to append its arguments and working directory to a log file named by an environment variable. Assert criterion 1 for one catalog start and one session start.
- Unit test: start a session, stop the server, start a new `LocalServer` with the same session ID and folder, and assert the fake Pi received the same `--session-id` both times.
- Manual check with real Pi in a throwaway folder (one cheap request on the lowest thinking level), recording the result in the execution record: criteria 2 and 3. Compare the session folder listing before and after a model-list-only launch for criterion 4.

### G2: Add a Railyard session cache in the main process

Add `electron/session-store.cjs`, with no Electron or React imports so it can be tested in Node. It reads and writes the format above.

**Behavior**
- Writes are atomic: write to a temporary file in the same folder, then rename it over the target.
- Streaming text is batched. Each session's transcript is written at most once per second while text arrives, and immediately when a turn settles, when a session fails or exits, and on `close()`.
- On load, any `local` session with state `working` becomes `interrupted`, and its `active` turns become `stopped`. This covers crashes and force quits. On a clean quit, the same conversion is written before the app exits.
- An unreadable or invalid `index.json` is renamed to `index.json.corrupt-<timestamp>` and the app starts with an empty list. An unreadable transcript file makes only that session show an error notice when opened. Neither stops the app from launching.
- The store never writes outside its folder. Session IDs are validated with the same rule as the bridge (`^[\w-]{1,80}$`) before being used in a file name.

**Acceptance**
1. A record and transcript survive a write, a new store instance and a read with identical contents.
2. A crash simulated by abandoning a store mid-turn, followed by a new store loading the same folder, yields state `interrupted` and the turn's status `stopped`.
3. A corrupt `index.json` is set aside as described, and the store reports an empty list without throwing.
4. Many text deltas within one second produce at most two transcript writes. A settle event produces a write within the same tick.
5. An invalid session ID such as `../x` is rejected before any file access.

**Verification**
- Unit tests in `electron/session-store.test.cjs`, run by `npm run test:server`, one per criterion, using a temporary folder. Criterion 4 counts writes by injecting a write function or a clock.

### G3: Connect the cache to the bridge and the local runner

Wire the store into `electron/main.cjs` and the IPC bridge.

**Behavior**
- New bridge methods: `listSessions()` returns the index entries, and `loadSession(id)` returns one transcript. Both go through `assertWorkspaceFrame`, and `loadSession` validates the ID.
- `startSession` accepts either a `projectId` (a new session, as today) or no `projectId` for a session already in the cache. In the second case, the main process takes the folder from the cache and validates it with the existing `canonicalDirectory`. A missing folder produces "That project folder is unavailable. Choose it again and retry." and does not start Pi.
- The main process records into the store: a new index entry when a session's first prompt is accepted; each turn when it is sent (status `active`), its text, its latest activity label and its final status; and session state `working` on accept, then `idle`, `stopped` or `failed` on settle, or `failed` on unexpected exit.
- The title rule is the renderer's existing one: the first line of the first prompt, cut to 44 characters.
- Queue logic stays in the renderer. A queued message is recorded only when it is actually sent to Pi.

**Acceptance**
1. The renderer can't make the main process read or write any path it names itself: `startSession` without a `projectId` works only for an ID in the cache, and there is no bridge method that takes a path.
2. With the fake Pi, a prompt followed by a settle leaves an index entry with state `idle` and a transcript with one `done` turn containing the streamed text.
3. A failed turn leaves state `failed`, and a stopped turn leaves state `stopped`.
4. Closing the server mid-turn leaves state `interrupted`.

**Verification**
- Unit tests driving `LocalServer`, the store and the IPC handler functions (exported for testing, called directly, with no Electron) against the fake Pi, one per criterion.

### G4: Restore sessions in the desktop UI

Change `src/local.tsx`.

**Behavior**
- On launch, the sidebar shows one new empty session at the top, followed by cached sessions sorted by `updatedAt`, newest first.
- A cached session's transcript loads when it is first selected, not at launch.
- A restored session shows its folder (not changeable, as for any session with messages), its last model and thinking level, and its turns in their final states.
- A session in state `interrupted` shows this notice above the transcript: "Pi was working on this when Railyard closed. That work was stopped." The notice clears when the user sends the next message.
- Sending in a restored session starts Pi with the same session ID and no `projectId`, so the conversation continues.
- The sidebar marks `interrupted` and `failed` sessions with a small status mark. Its label is readable by screen readers.

**Acceptance**
1. Launch, choose a folder, send a message, wait for the reply, quit, relaunch: the session appears in the sidebar with its title, and selecting it shows the prompt and reply.
2. A follow-up in that restored session is answered by the same Pi session.
3. Quitting while a reply is still streaming, then relaunching, shows the interrupted notice, and the partial reply text is kept.
4. With no cache folder at all, launch looks exactly as it does today.
5. The layout still fits at the minimum window size (850 × 560) with a long sidebar list.

**Verification**
- Extend `electron/smoke.mjs` (packaged app, fake Pi, temporary user data folder passed with `--user-data-dir`) to cover criteria 1 to 4. Check criterion 2 through the fake Pi's argument log: both launches use the same `--session-id`. For criterion 3, launch with a long `RAILYARD_FAKE_DELAY_MS` and quit before the turn settles.
- Keep the existing smoke checks for 1280 × 800 and 850 × 560, and add a screenshot with ten or more sessions at 850 × 560 for criterion 5.
- `npm run test:browser` still passes. The browser preview stays a mock with no saving.

### G5: Update the documentation

- README: say that Railyard saves conversations in two places (Pi's session folder, and the session list and transcripts in Railyard's data folder), that `pi --resume` in a project shows Railyard's sessions, and how to remove saved history by deleting those folders.
- Replace the README's statement that Railyard does not save or resume transcripts.
- In `implementation-plan.md`, mark the in-memory decision as superseded by this plan.

**Acceptance:** No document says sessions are in-memory only. Both storage locations are named exactly.

**Verification:** Search the repository for `in-memory`, `not save`, `does not save` and `--no-session` and confirm each remaining match is accurate.

## Suggested commits

One commit per goal, in order, each passing `npm run typecheck`, `npm test` and `npm run test:browser`:

1. `Save Railyard Pi sessions in Pi's session store` (G1)
2. `Add a host-aware session cache` (G2)
3. `Record sessions in the cache from the local runner` (G3)
4. `Restore saved sessions in the desktop app` (G4, including the smoke test)
5. `Document saved sessions` (G5)

Run `npm run package && npm run test:app` before commits 4 and 5, and on Ubuntu as well if that machine is available. The plan's overall completion criterion is all of G1 to G5 accepted, with every check above either passed or explicitly recorded as not run, and why.

## Risks

- **Pi session files hold everything.** Saved sessions contain prompts, replies, tool arguments, command output and file contents. This is Pi's normal behavior, but Railyard used to opt out of it, so the README must say so plainly.
- **Folder moved or renamed.** Pi's session belongs to its original directory. Railyard reports the folder as unavailable rather than forking the session somewhere else.
- **Two writers.** If the user resumes the same session in a terminal while Railyard has it open, both write to one Pi session file. Railyard doesn't prevent this. Document it as unsupported.
- **Cache drift.** The cache is a display copy. If it differs from Pi's session file (for example after editing in a terminal), Pi's file wins for the model. Railyard doesn't reconcile them in this plan.

## References

- Pi sessions: `docs/sessions.md` in the Pi 1.9.1 package
- Pi CLI session options (`--session-id`, `--no-session`, `--session-dir`): `docs/cli.md`
- Pi RPC `get_state`, `get_messages`, `set_session_name`: `docs/rpc-commands.md`

## Execution record

**Platform:** Ubuntu 24.04.4 LTS, arm64 (aarch64), headless with `xvfb-run -a`. Node.js 22.22.2, Electron 45.7.0. macOS and Ubuntu x64 were not available for this run. macOS arm64 was checked later on the user's Mac (*macOS verification and review fixes*); Ubuntu x64 has still not been run (see Platforms).

### Platforms

Updated at the end of the final job ([`final-plan.md`](final-plan.md)).

| Platform | Result | Who and how |
| --- | --- | --- |
| macOS arm64 | Passed | The user, on a real Mac: G1 to G5 and the review fixes (*macOS verification and review fixes* below, real Pi for G1.3); later every suite again on `macos-fixes-mac` (up to `c309653`). J came later and was not run on a Mac |
| Linux arm64 | Passed | Claude, on the development machine (Ubuntu 24.04.4 LTS arm64): the full gate (`typecheck`, `test`, `test:browser`, `package`, `xvfb-run -a npm run test:app`), and real Pi through Railyard's `PiRpc` (G1, J). |
| Linux x64 (Ubuntu packaged smoke under qemu) | Not run | The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root. |
| macOS x64 (darwin-x64) | Not run | No Intel Mac. |
| A real macOS machine as a remote host over sshd | Not run | No macOS sshd host available. |

**Pi:** the installed Pi CLI is **1.0.4** (`@earendil-works/pi-coding-agent`). That is below Railyard's minimum of 1.9.1, so the app reports it as unsupported and won't start sessions with it. The real-Pi checks therefore drove Pi through Railyard's own `PiRpc` class from `electron/local-server.cjs`, using the exact argument lists the app uses (`CATALOG_ARGS` and `workerArgs(id)`), not through the app UI. The plan cites Pi 1.9.1's docs; the bundled 1.0.4 `sessions.md`, `cli.md` and `rpc-commands.md` document the same `--session-id`, `--no-session`, `set_session_name`, `get_state` and `get_messages` behavior that was used.

**Baseline before changes:** `npm run typecheck`, `npm test`, `npm run build` and `npm run package && xvfb-run -a npm run test:app` passed. `npm run test:browser` first failed because Playwright's Chromium was not downloaded on this machine. After `npx playwright install chromium` it passed with no code changes.

**Every commit** passed `npm run typecheck`, `npm test` and `npm run test:browser`. `npm run package && xvfb-run -a npm run test:app` passed before the G4 and G5 commits.

### Results

| Goal | Criterion | Check | Result |
|---|---|---|---|
| G1 | 1. Worker args have `--session-id`, not `--no-session`; catalog the reverse | `local-server.test.cjs`: "saves session workers in Pi's session store…" (fake Pi argument log) | Passed |
| G1 | (verification) Same `--session-id` after restarting the server | `local-server.test.cjs`: "a new server reopens the same Pi session…" | Passed |
| G1 | 2. Session file named with the ID; `pi --resume` lists it with the Railyard title | Real Pi, throwaway folder in `/tmp`, `openai-codex/gpt-6-luna`, thinking `off`, one request (reply "OK"). File `~/.pi/agent/sessions/--tmp-railyard-realpi-AskZ--/<timestamp>_<session id>.jsonl` existed. `pi --resume` in that folder (captured with `script`) listed "Remember the code word PELICAN-42. Reply wit", the Railyard title rule's 44 characters | Passed |
| G1 | 3. Restart with the same ID and folder resumes the conversation | Real Pi: a new process with the same `--session-id` and folder opened the same file, with `messageCount` 3, and `get_messages` returned the earlier exchange. **The follow-up question was not sent**, because the brief allowed one cheap request. The fake-Pi smoke test (G4.2) covers the Railyard side | Partly passed here: context reload confirmed, model follow-up not run. Passed later on the user's Mac through the packaged app (below) |
| G1 | 4. Catalog creates no session file | Real Pi: listed every file under `~/.pi/agent/sessions` before and after a catalog-only launch in `$HOME`. Identical | Passed |
| G2 | 1. Record and transcript survive a new store | `session-store.test.cjs`: "a record and transcript survive…" (plus "keeps unknown fields…") | Passed |
| G2 | 2. Abandoned mid-turn → `interrupted` / `stopped` | `session-store.test.cjs`: "a session abandoned mid-turn…" (plus "a clean close writes working sessions as interrupted") | Passed |
| G2 | 3. Corrupt `index.json` set aside, empty list, no throw | `session-store.test.cjs`: "a corrupt index is set aside…" (plus "an unreadable transcript affects only that session") | Passed |
| G2 | 4. ≤2 writes per second of deltas; settle writes in the same tick | `session-store.test.cjs`: "streaming text is written at most once per second…" (counts writes through an injected write function) | Passed |
| G2 | 5. `../x` rejected before file access | `session-store.test.cjs`: "rejects invalid session identifiers…" | Passed |
| G3 | 1. No path from the renderer; resume only for cached IDs | `local-server.test.cjs`: "the bridge exposes no path-taking method…" (handler list, `cwd` ignored, unknown ID rejected, missing folder gives the exact unavailable message and starts no Pi, a cached ID can't be rebound to another folder) | Passed |
| G3 | 2. Prompt + settle → `idle`, one `done` turn with the streamed text | `local-server.test.cjs`: "a settled prompt leaves an idle session…" (plus "a session that never had a message accepted is not saved") | Passed |
| G3 | 3. Failed → `failed`; stopped → `stopped` | `local-server.test.cjs`: "failed and stopped turns leave the matching session state" | Passed |
| G3 | 4. Closing the server mid-turn → `interrupted` | `local-server.test.cjs`: "closing the server mid-turn…" (plus "closing all windows interrupts running sessions…") | Passed |
| G4 | 1. Quit, relaunch, session listed and its transcript shown | `electron/smoke.mjs`, packaged app, fake Pi, temporary `--user-data-dir` | Passed (Linux arm64; later macOS arm64) |
| G4 | 2. Follow-up answered by the same Pi session | `smoke.mjs`: the fake Pi argument log shows two starts with the same `--session-id` and folder across launches, and the follow-up was written in the original project | Passed (Linux arm64; later macOS arm64) |
| G4 | 3. Quit while streaming → interrupted notice, partial text kept | `smoke.mjs`: `RAILYARD_FAKE_DELAY_MS=10000`, quit with `app.quit()` before the turn settles. Relaunch shows the notice, the partial reply and "Stopped". The notice clears on the next send | Passed (Linux arm64; later macOS arm64) |
| G4 | 4. No cache folder → launch looks as before | `smoke.mjs`: no `sessions/` folder exists, one "New session" row, "Choose a project", no notice, plus the existing 1280 × 800 and 850 × 560 checks | Passed (Linux arm64; later macOS arm64) |
| G4 | 5. Fits at 850 × 560 with a long list | `smoke.mjs`: 23 sessions, the sidebar list scrolls inside itself, page width is 850, the sidebar footer, notice and Send button are in view. Screenshot: `review/saved-sessions-850x560-linux.png` | Passed (Linux arm64; later macOS arm64) |
| G4 | Browser preview stays a mock | `npm run test:browser` | Passed |
| G5 | No document says sessions are in-memory only; both locations named exactly | Searched for `in-memory`, `in memory`, `not save`, `does not save`, `--no-session`. Every remaining match is accurate: the plan's own text, the superseded line in `implementation-plan.md`, "queued messages and unsent drafts are not saved", the catalog's `--no-session`, and test names. Electron's Linux user data path was read from the packaged app (`~/.config` + `Railyard`) | Passed |

### Not run

- **macOS:** not run in this run. Run later on the user's Mac, including the data-folder path: see *macOS verification and review fixes*.
- **Ubuntu x64:** not run. The development machine is arm64 with no qemu or amd64 binfmt, and installing them needs root.
- **G1.3 follow-up answer with real Pi:** not sent in this run, to stay within one cheap real request. It passed later on the Mac (below).
- **Real Pi through the Railyard app:** not possible with Pi 1.0.4, because the app rejects versions below 1.9.1. The real-Pi checks used Railyard's `PiRpc` and argument lists directly.
- Two earlier real requests (`openai-codex/gpt-5.3-codex-spark` and `openai-codex/gpt-5.5`) were rejected by the provider ("not supported when using Codex with a ChatGPT account") before any completion. The session folders those attempts and the successful check created were deleted afterward. `~/.pi/agent/sessions` was confirmed to match its pre-check file listing.

### Decisions and deviations

- **Naming once.** `set_session_name` is sent after the first accepted prompt of a Pi session that has no name yet, judged by `get_state`'s `sessionName` or an existing cache entry. A resumed session keeps its original title instead of being renamed after the follow-up.
- **Stricter folder checks.** A saved session's folder must resolve to the exact path in the cache. A folder replaced by a symlink to somewhere else counts as unavailable. A cached session ID can't be started with a `projectId` for another folder.
- **Partly invalid index.** An entry that fails validation (for example a future remote host kind) is kept untouched in `index.json` but not listed, so a rewrite doesn't drop it. Only an unparseable index, a non-array `sessions` or a version other than 1 counts as corrupt. (Changed after review: an index with a newer version is now left untouched, and Railyard runs without saving. See below.)
- **Sending after an unreadable transcript.** The session still shows the error notice. If the user sends anyway, the unreadable file is renamed `<id>.json.corrupt-<timestamp>` and a new transcript starts. Pi's session file still holds the full conversation.
- **Closing the last window on macOS** stops sessions without quitting, so those sessions are recorded as `interrupted` at that point, not only at quit.
- **Synchronous cache writes** (`writeFileSync` and `renameSync`) in main. That gives same-tick settle writes and ordered renames without a write queue. Text is batched to at most one write per second.
- **Smoke test, criterion 5:** 13 rows still fit at 850 × 560, so the test writes 20 synthetic cache entries between launches to force a scrolling list, instead of creating ten sessions through the UI.
- **Small renderer fixes needed for the acceptance checks:** Electron's "Error invoking remote method …" prefix is stripped so the plan's messages show exactly. Thinking levels now reload per selected session, which fixed an empty Effort picker for restored sessions and for new sessions with the same model. The latter was a pre-existing issue.
- **Packaging:** `forge.config.cjs`'s file allowlist now includes `session-store.cjs` and `ipc-handlers.cjs`.

### macOS verification and review fixes

Run on macOS (Darwin 27.0.0) arm64, Node.js 26.10.0, Pi **1.9.1**, after an independent review of this branch. This closes the macOS gaps and the G1.3 follow-up listed under "Not run" above.

**Review fixes** (separate commits after `9ac01fd`):
- **macOS smoke test:** it always failed on macOS, because `tmpdir()` is under `/var`, a symlink to `/private/var`. The test root is now resolved with `realpath`.
- **Restart Pi after a crash:** a crash used to leave the session unusable until relaunch. Main now forgets the dead process, the next message starts Pi again with the same `--session-id`, and the notice says so. An exit while idle no longer marks the session `failed`.
- **Closing mid-acceptance:** closing the last window on macOS while Pi was accepting a prompt left the session saved as `working`. Sessions closed by Railyard are now marked, and the late acceptance is recorded as `interrupted`.
- **Small cache fixes:** an index written by a newer Railyard is left untouched, and the app runs without saving instead of setting the index aside. Session IDs now follow Pi's `--session-id` rule, which requires a letter or digit at both ends. A turn sent while its saved transcript is loading is no longer shown twice.
- **README:** the tested platforms are updated.
- **Not fixed:** the G3 commit `9d50364` requires `session-store.cjs` and `ipc-handlers.cjs` before the G4 commit adds them to the packaging list, so a package built from `9d50364` alone fails to start. Fixing it would mean rewriting pushed history, and every later commit packages correctly.

**New tests:**
- `local-server.test.cjs`: "a Pi crash fails that turn, and the next message restarts Pi on the same saved session", "an idle Pi exit does not mark the session failed", and "closing windows while Pi is accepting a prompt still records the session as interrupted". The last one was confirmed to fail without the fix.
- `session-store.test.cjs`: "an index written by a newer Railyard is left untouched and nothing is saved", plus identifiers with `_` or `-` at either end in the invalid-ID test.
- `smoke.mjs`: a crash step that sends `simulate crash`, sees the restart notice, and checks that the next message completes.

**Results on macOS arm64:**
- **Test suites:** `npm run typecheck` passed, `npm test` passed (28/28 backend, 4/4 state), and `npm run test:browser` passed (5/5).
- **Packaged smoke test:** `npm run package && npm run test:app` passed, covering G4.1 to G4.5 and the crash step. Screenshot: `review/saved-sessions-850x560-darwin.png`.
- **Per commit:** each of the five fix commits passed `npm run typecheck` and `npm test` on its own.
- **G1.3, passed with real Pi through the packaged app:** model `azure/gpt-6.2-sol`, thinking `low`, throwaway project, temporary `--user-data-dir`, two requests.
  - The first message edited `hello.py`.
  - The app was quit and relaunched. The sidebar listed the saved session, and its transcript was restored.
  - The follow-up "Without using any tools: what exact return expression did you put in greet a moment ago?" was answered with `"Hello, " + name + "!"`.
  - Pi's session file is `~/.pi/agent/sessions/--private-tmp-…-g13-project--/<timestamp>_<session id>.jsonl`, with the same ID as the Railyard cache entry (state `idle`).
- **macOS data folder:** the app's default user data folder on macOS was observed as `~/Library/Application Support/Railyard` (the running app's `--user-data-dir`), which matches the README.

**Still not run:** Ubuntu x64 (no x64 machine, qemu or amd64 binfmt on the development machine; installing them needs root) and macOS x64 (no Intel Mac).

## J: Rename sessions by hand

A session's title came only from its first message. J lets the user name it in place: click (or Enter/F2 on) the title in the chat header, or double-click (or F2 on) the session's row. Enter or leaving the field saves, Esc cancels, and an empty name keeps the old one.

**Design:**
- **One cleaning rule** (`cleanSessionName` in `relay/protocol.cjs`, mirrored by `src/session-name.ts` with a parity test): line breaks and tabs become spaces, other control and bidirectional-formatting characters go, the ends are trimmed, and the name is cut to 200 characters, never inside an emoji. Input over 10,000 characters is refused. Main (the `local:rename-session` handler, through `assertWorkspaceFrame`), the cache and the relay all apply it again.
- **Cache:** `title` plus `titleSource: 'manual'`; `titlePending: true` while a remote session's relay does not have the name yet. Both fields are additive (index version stays 1); any other value is dropped on load. `updatedAt` is kept: a rename is not activity. A failed write keeps the old name.
- **The first message never replaces a manual name:** not in the window, the cache (`recordAccepted`), the relay's meta, or Pi (`set_session_name` sends the manual name, not the first line).
- **Pi:** `set_session_name` goes to Pi at once if it runs for the session. If it doesn't, Railyard compares `get_state`'s `sessionName` with the manual name the next time Pi starts for the session and sends it when they differ. Pi appends a `session_info` entry to its session file, which is what `pi --resume` lists.
- **Drafts:** a draft's name stays in the window (nothing about a draft reaches main) until its Pi starts; then the window calls `renameSession` before the first `prompt`. The runner holds the name for the running, not-yet-saved session and saves it with the first turn. A named draft is kept when it is left.
- **Remote:** new relay request `rename_session { sessionId, name }` (feature `rename_session` in `hello`). The relay sets `title`/`titleSource` in `meta.json`, appends a `renamed { title, at }` event (so every subscribed client, and later catch-up, sees it), sends the name to Pi, and logs only "session <id> renamed". `subscribe` also returns `titleSource`. Railyard applies `renamed` events to its cache and tells the window.
- **Older relay or no connection:** the name is saved in the cache with `titlePending` and the window shows a quiet note beside the title ("Name saved on this computer only: the host's relay is an older version.", or "...the host gets it when Railyard reconnects."). After the next catch-up on a relay with the feature, it is sent and the note goes. While a name is pending here, a `renamed` event from another client doesn't replace it.

**Decisions not in the request:**
- Archived sessions can't be renamed (their title is plain text): they are read-only in the window, and a remote one connects nothing.
- Renaming keeps the list order (`updatedAt` unchanged), as archiving does.
- A rename that main refuses (for example, the cache can't be written) puts the old name back and shows the error as the session's notice.
- Older Railyard clients skip `renamed` events (unknown types move the cursor and are otherwise ignored), so they keep showing the old name.

**Execution record (Linux arm64 only; J came after the user's Mac run and was not run on macOS):**
- **Tests written first and seen failing:** `session-store.test.cjs` (three J tests), `relay.test.cjs` (protocol validation; a draft named on the relay, two clients, Pi named once, a stopped Pi named when it starts again), `local-server.test.cjs` (a named draft, a saved session renamed while Pi runs and while it doesn't, a relaunch, the IPC channel and the frame check), `hosts.test.cjs` (remote rename, a second registry catching up and seeing a live rename, an older relay, a disconnected host), and `tests/rename.spec.ts` (header and row, keyboard only, Esc, empty input, a named draft sent, a remote note and a live `renamed` event; all four fail on the old `src/local.tsx`). Fake Pi now writes `session_info` entries to its session file the way Pi does (held until the first message) and reads the last one back when it starts.
- **Smoke steps:** `smoke.mjs` renames the shown session in the header and another in its row with the keyboard, checks the cache and Pi's session file, relaunches, and sends a message: the name stays and Pi gets it once. `smoke-remote.mjs` renames a remote session from its row, checks the relay's `meta.json`, its event log and `relay.log` (no name), then a second `HostRegistry` with its own cache catches up on the name, and its rename shows live in the app.
- **Real Pi 1.10.0** (temporary `HOME` and `PI_CODING_AGENT_DIR`, provider variables removed, no prompt sent, through Railyard's own `PiRpc` and worker arguments): `set_session_name` works without a prompt and `get_state` returns it; an empty name is refused. With no conversation yet Pi writes no file (the name is written with the first message, as its code does). For a session with a conversation, the name is appended as a `session_info` entry, `SessionManager.list` (what `pi --resume` shows) lists it, and Pi started again for the session reports it in `get_state`.
- **Result (commit `985b4a1`):** passed: header and row, local and remote, a relaunch, the first message never replaces a manual name, Pi's session file gets the name, Esc and an empty name keep the old one, keyboard only. Not run: macOS (J came after the user's Mac run), Linux x64 and macOS x64 (see Platforms).
