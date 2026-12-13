# Plan: saved sessions and a host-aware session cache

**Status:** Proposed, not started. Builds on the local Pi runner described in [`implementation-plan.md`](implementation-plan.md).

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
