// The git:* bridge handlers for the side panel's Diff tab. The renderer names a session, never a
// folder: main looks up the session's local project folder, or, for a session on a remote host,
// sends the same operation to the relay there, which uses the session's recorded folder. Beyond the session ID, the only
// values accepted are a diff view name, a base branch name (checked before git runs) and a commit
// message. Diffs and commit messages are returned or passed to git, never logged.
// No Electron imports, so Node can test these directly.
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { createFolderLookup } = require('./session-folder.cjs');
const git = require('../runner/git.cjs');
const { writeCommitMessage, CommitMessageError } = require('../runner/commit-message.cjs');
const { findPi } = require('../runner/pi-runner.cjs');
const { validateSessionId } = require('./session-store.cjs');
const { remoteError } = require('./remote-terminals.cjs');
const { RelayError } = require('../relay/client.cjs');
const { HostError } = require('./ssh-host.cjs');
const { MAX_COMMIT_MESSAGE } = require('../relay/protocol.cjs');

const MESSAGE_LIMIT = 1024 * 1024;

function view(value) {
  if (typeof value !== 'string' || !git.VIEWS.includes(value)) throw new Error('Invalid diff view.');
  return value;
}

/** An optional base branch: absent, or a name that cannot be read as an option or a range. */
function base(value) {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    return git.checkBranchName(value);
  } catch {
    throw new Error('That is not a valid branch name.');
  }
}

function message(value) {
  if (typeof value !== 'string' || value.length > MESSAGE_LIMIT) throw new Error('Invalid commit message.');
  if (!value.trim()) throw new Error('Write a commit message first.');
  return value;
}

// git's own errors are already short, single-line and free of diff content; anything else is
// replaced, so no unexpected detail (or stack) reaches the window.
function plain(error) {
  if (error instanceof RelayError || error instanceof HostError) return remoteError(error, 'git could not be run on the host.');
  if (error instanceof git.GitError) return new Error(error.message);
  if (error instanceof Error && /^(?:Invalid |That |Send a first|The Diff tab|Write a commit|Another commit)/u.test(error.message)) return error;
  return new Error('git could not be run in this folder.');
}

/**
 * @param {object} options
 * @param {{ get(id: string): any }} [options.store] the session cache
 * @param {{ sessions?: Map<string, { cwd?: string }> }} [options.server] the local Pi runner
 * @param {object} [options.gitOptions] passed to every runner/git.cjs call (tests set env here)
 * @param {import('./hosts.cjs').HostRegistry} [options.hosts] routes remote sessions to their relay
 */
function createGitHandlers({ store, server, gitOptions = {}, hosts }) {
  const sessionFolder = createFolderLookup({
    store,
    server,
    messages: { remote: 'The Diff tab for remote sessions is not available in this window.', none: 'Send a first message in this session to see its changes.' },
  });
  // A remote session's git runs on its host; its reply (from an untrusted host) is checked by `check`.
  const onHost = (sessionId) => {
    validateSessionId(sessionId);
    return Boolean(hosts?.panelHost(sessionId));
  };
  const remote = async (sessionId, type, params, check, timeout = 60_000) => check(await hosts.panelRequest(sessionId, type, { sessionId, ...params }, timeout));
  // One commit or push at a time per folder; reads may run alongside.
  const writing = new Set();
  async function exclusive(cwd, operation) {
    if (writing.has(cwd)) throw new Error('Another commit or push is running. Try again in a moment.');
    writing.add(cwd);
    try { return await operation(); } finally { writing.delete(cwd); }
  }

  const handlers = {
    'git:status': async (sessionId, picked) => {
      const options = { ...gitOptions, base: base(picked) };
      if (onHost(sessionId)) return remote(sessionId, 'git_status', options.base ? { base: options.base } : {}, checkStatus);
      return git.status(await sessionFolder(sessionId), options);
    },
    'git:diff': async (sessionId, name, picked) => {
      const options = { ...gitOptions, base: base(picked) };
      const selected = view(name);
      if (onHost(sessionId)) return remote(sessionId, 'git_diff', { view: selected, ...(options.base ? { base: options.base } : {}) }, (reply) => checkDiff(reply, selected));
      return git.diff(await sessionFolder(sessionId), selected, options);
    },
    'git:branches': async (sessionId) => {
      if (onHost(sessionId)) return remote(sessionId, 'git_branches', {}, checkBranches);
      return git.listBranches(await sessionFolder(sessionId), gitOptions);
    },
    'git:commit': async (sessionId, text) => {
      const checked = message(text);
      if (onHost(sessionId)) {
        if (checked.length > MAX_COMMIT_MESSAGE || checked.includes('\0')) throw new Error('That commit message is too long for a remote session.');
        return remote(sessionId, 'git_commit', { message: checked }, checkCommit);
      }
      const cwd = await sessionFolder(sessionId);
      return exclusive(cwd, () => git.commit(cwd, checked, gitOptions));
    },
    'git:push': async (sessionId) => {
      if (onHost(sessionId)) return remote(sessionId, 'git_push', {}, checkPush);
      const cwd = await sessionFolder(sessionId);
      return exclusive(cwd, () => git.push(cwd, gitOptions));
    },
  };
  return Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      throw plain(error);
    }
  }]));
}

// ---- Replies from a host's relay ---------------------------------------------------
// A host is not trusted (like the checks in ssh-host.cjs): each git reply is checked and copied
// field by field, so a malformed one becomes a short error instead of reaching the window.
const invalidReply = () => new HostError('The host sent an invalid git reply.', 'invalid_response');
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = (value, max = 4096) => typeof value === 'string' && value.length <= max;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isFlag = (value) => typeof value === 'boolean';
const orNull = (check) => (value) => value === null || check(value);
const FILE_STATUSES = new Set(['added', 'modified', 'deleted', 'renamed', 'copied', 'typechange', 'unmerged', 'unknown']);
const LINE_TYPES = new Set(['add', 'del', 'context', 'note']);
const MODE = /^[0-7]{6}$/u;

/** Checks `value` against `fields` ({ name: check }); copies the checked fields only. */
function record(value, fields, optional = {}) {
  if (!isRecord(value)) throw invalidReply();
  const result = {};
  for (const [name, check] of Object.entries(fields)) {
    if (!check(value[name])) throw invalidReply();
    result[name] = value[name];
  }
  for (const [name, check] of Object.entries(optional)) {
    if (value[name] === undefined) continue;
    if (!check(value[name])) throw invalidReply();
    result[name] = value[name];
  }
  return result;
}

const isTextList = (max) => (value) => Array.isArray(value) && value.length <= max && value.every((item) => isText(item, 1000));
const baseRef = (value) => record(value, { name: (name) => isText(name, 300), source: (source) => isText(source, 64) });
const optionalBase = (value) => (value === null ? null : baseRef(value));

function checkStatus(value) {
  if (isRecord(value) && value.repo === false) return value.homeRepo === true ? { repo: false, homeRepo: true } : { repo: false };
  const result = record(value, {
    repo: (repo) => repo === true, branch: orNull((v) => isText(v, 300)), detached: isFlag, empty: isFlag, head: orNull((v) => isText(v, 100)),
    upstream: orNull((v) => isText(v, 600)), upstreamGone: isFlag, ahead: isCount, behind: isCount, changes: isCount, hasOrigin: isFlag,
  }, { pushBlocked: orNull((v) => isText(v, 1000)) });
  if (!('base' in value) || !('baseError' in value)) throw invalidReply();
  result.base = optionalBase(value.base);
  result.baseError = value.baseError === null ? null : record(value.baseError, { code: (v) => isText(v, 64), message: (v) => isText(v, 1000) });
  return result;
}

function checkLine(value) {
  return record(value, { type: (v) => LINE_TYPES.has(v), text: (v) => typeof v === 'string' }, { oldLine: isCount, newLine: isCount });
}

function checkHunk(value) {
  const result = record(value, { header: (v) => typeof v === 'string', oldStart: isCount, oldLines: isCount, newStart: isCount, newLines: isCount });
  if (!Array.isArray(value.lines)) throw invalidReply();
  result.lines = value.lines.map(checkLine);
  return result;
}

function checkFile(value) {
  const result = record(value, {
    status: (v) => FILE_STATUSES.has(v), path: (v) => isText(v) && v.length > 0, oldPath: orNull((v) => isText(v) && v.length > 0),
    oldMode: (v) => v === undefined || MODE.test(v), newMode: (v) => v === undefined || MODE.test(v),
    additions: isCount, deletions: isCount, binary: isFlag,
  }, { truncated: isFlag, omitted: isFlag, kind: (v) => v === 'repository', note: (v) => isText(v, 1000) });
  if (result.oldMode === undefined) delete result.oldMode;
  if (result.newMode === undefined) delete result.newMode;
  if (!Array.isArray(value.hunks)) throw invalidReply();
  result.hunks = value.hunks.map(checkHunk);
  result.truncated ??= false;
  result.omitted ??= false;
  return result;
}

function checkCommitSummary(value) {
  return record(value, { sha: (v) => isText(v, 100), shortSha: (v) => isText(v, 100), subject: (v) => isText(v, 1000), author: (v) => isText(v, 1000), time: (v) => Number.isFinite(v) });
}

function checkDiff(value, view) {
  const result = record(value, { view: (v) => v === view, truncated: isFlag, notes: isTextList(100) }, { upstream: orNull((v) => isText(v, 600)), mergeBase: (v) => isText(v, 100) });
  if (!Array.isArray(value.files)) throw invalidReply();
  result.files = value.files.map(checkFile);
  result.notes = [...result.notes];
  if (value.base !== undefined) result.base = optionalBase(value.base);
  if (value.commits !== undefined) {
    if (!Array.isArray(value.commits)) throw invalidReply();
    result.commits = value.commits.map(checkCommitSummary);
  }
  return result;
}

function checkBranches(value) {
  const result = record(value, { local: isTextList(100_000), remote: isTextList(100_000), truncated: isFlag });
  return { local: [...result.local], remote: [...result.remote], truncated: result.truncated };
}

function checkCommit(value) {
  if (isRecord(value) && value.result === 'nothing_to_commit') return { result: 'nothing_to_commit' };
  return record(value, { result: (v) => v === 'committed' }, { commit: (v) => isText(v, 100), branch: orNull((v) => isText(v, 300)) });
}

function checkPush(value) {
  return record(value, {
    result: (v) => v === 'pushed', branch: (v) => isText(v, 300), remote: (v) => isText(v, 300), remoteBranch: (v) => isText(v, 300), setUpstream: isFlag, upToDate: isFlag,
  });
}

// Errors that are already short and free of paths, diffs and replies pass through; anything
// else becomes a fixed message.
function safeError(error) {
  if (error instanceof RelayError || error instanceof HostError) return remoteError(error, 'The message could not be written.');
  if (error instanceof CommitMessageError || error instanceof git.GitError) return new Error(error.message);
  if (error instanceof Error && /^(?:Send a first|This session|A message|Too many|Invalid |AI commit messages|That project folder)/u.test(error.message)) return error;
  return new Error('The message could not be written.');
}

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/u;
const MAX_REQUESTS = 8;

function requestId(value) {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) throw new Error('Invalid request.');
  return value;
}

/**
 * "Let AI write it" (git:commit-message) and its cancel. The renderer names the session and a
 * request ID it made up; main finds the folder and the session's model, so no model, path or
 * prompt comes from the window. Requests belong to the window (owner) that started them: only
 * it can cancel them, and they end when it reloads or closes. The diff and the message are never
 * logged, and the call touches no Pi session file, chat transcript or session cache.
 *
 * Handlers take the owner (the sender's webContents) first; registerOwnedHandlers supplies it.
 * @param {object} options
 * @param {{ get(id: string): any }} [options.store] the session cache (read only)
 * @param {{ sessions?: Map<string, { cwd?: string }>, models?: { id: string }[], inspect?(): Promise<any>,
 *   executablePath?: string, env?: NodeJS.ProcessEnv, catalog?: any }} [options.server] the local Pi runner
 * @param {object} [options.gitOptions] passed to runner/git.cjs (tests set env here)
 * @param {(pid: number) => void} [options.onSpawn] for tests: the Pi process ID
 * @param {import('./hosts.cjs').HostRegistry} [options.hosts] a remote session's message is
 *   written by Pi on its host, through the relay (T5 criterion 4)
 */
function createCommitMessageHandlers({ store, server, gitOptions = {}, timeoutMs, onSpawn, hosts }) {
  const sessionFolder = createFolderLookup({
    store,
    server,
    messages: { remote: 'AI commit messages for remote sessions are not available in this window.', none: 'Send a first message in this session to see its changes.' },
  });
  const onHost = (sessionId) => {
    validateSessionId(sessionId);
    return Boolean(hosts?.panelHost(sessionId));
  };
  /** @type {Map<string, { owner: unknown, sessionId: string, controller: AbortController }>} */
  const running = new Map();

  async function sessionModel(sessionId) {
    const modelId = store?.get(sessionId)?.modelId;
    if (typeof modelId !== 'string' || !modelId) throw new Error('Send a first message in this session so it has a model.');
    if (!server?.models?.some(({ id }) => id === modelId) && typeof server?.inspect === 'function') await server.inspect().catch(() => {});
    if (!server?.models?.some(({ id }) => id === modelId)) throw new Error('This session’s model is no longer available in Pi. Pick another model in the chat first.');
    return modelId;
  }

  return {
    'git:commit-message': async (owner, sessionId, id) => {
      let key;
      let cwd;
      let remote = false;
      try {
        key = requestId(id);
        remote = onHost(sessionId);
        if (!remote) cwd = await sessionFolder(sessionId);
        if (running.has(key)) throw new Error('Invalid request.');
        if ([...running.values()].some((entry) => entry.sessionId === sessionId)) throw new Error('A message is already being written for this session.');
        if (running.size >= MAX_REQUESTS) throw new Error('Too many messages are being written. Try again in a moment.');
      } catch (error) {
        throw safeError(error);
      }
      const controller = new AbortController();
      running.set(key, { owner, sessionId, controller });
      if (remote) {
        // Cancelling asks the relay to stop Pi there.
        controller.signal.addEventListener('abort', () => {
          hosts.panelRequest(sessionId, 'commit_message_cancel', { requestId: key }).catch(() => {});
        }, { once: true });
        try {
          const result = await hosts.panelRequest(sessionId, 'commit_message', { sessionId, requestId: key }, 180_000);
          if (typeof result?.message !== 'string' || !result.message.trim() || result.message.length > 64 * 1024) throw new HostError('The host sent an invalid message.', 'invalid_response');
          return { message: result.message };
        } catch (error) {
          throw safeError(error);
        } finally {
          running.delete(key);
        }
      }
      try {
        const modelId = await sessionModel(sessionId);
        if (controller.signal.aborted) throw new CommitMessageError('cancelled', 'Writing the message was cancelled.');
        const executable = server?.catalog?.process?.spawnfile || await findPi(server?.executablePath, server?.env?.PATH ?? process.env.PATH ?? '');
        return { message: await writeCommitMessage({ cwd, executable, env: server?.env ?? process.env, modelId, signal: controller.signal, gitOptions, timeoutMs, onSpawn }) };
      } catch (error) {
        throw safeError(error);
      } finally {
        running.delete(key);
      }
    },
    'git:cancel-commit-message': async (owner, id) => {
      const entry = running.get(requestId(id));
      if (!entry || entry.owner !== owner) return { cancelled: false };
      entry.controller.abort();
      return { cancelled: true };
    },
    /** Cancels every request a window started (it reloaded or closed), or every one. */
    cancelOwner(owner) {
      for (const entry of running.values()) if (owner === undefined || entry.owner === owner) entry.controller.abort();
    },
  };
}

/** Registers handlers that take the sender's webContents first, after the frame check. */
function registerOwnedHandlers(ipcMain, handlers, getWindow) {
  for (const [channel, operation] of Object.entries(handlers)) {
    if (!channel.includes(':')) continue;
    ipcMain.handle(channel, async (event, ...args) => {
      assertWorkspaceFrame(event, getWindow());
      return operation(event.sender, ...args);
    });
  }
}

function registerGitHandlers(ipcMain, handlers, getWindow) {
  for (const [channel, operation] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, ...args) => {
      assertWorkspaceFrame(event, getWindow());
      return operation(...args);
    });
  }
}

module.exports = { createGitHandlers, registerGitHandlers, createCommitMessageHandlers, registerOwnedHandlers };
