// The git:* bridge handlers for the side panel's Diff tab. The renderer names a session, never a
// folder: main looks up the session's local project folder. Beyond the session ID, the only
// values accepted are a diff view name, a base branch name (checked before git runs) and a commit
// message. Diffs and commit messages are returned or passed to git, never logged.
// No Electron imports, so Node can test these directly.
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { createFolderLookup } = require('./session-folder.cjs');
const git = require('../runner/git.cjs');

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
  if (error instanceof git.GitError) return new Error(error.message);
  if (error instanceof Error && /^(?:Invalid |That |Send a first|The Diff tab|Write a commit|Another commit)/u.test(error.message)) return error;
  return new Error('git could not be run in this folder.');
}

/**
 * @param {object} options
 * @param {{ get(id: string): any }} [options.store] the session cache
 * @param {{ sessions?: Map<string, { cwd?: string }> }} [options.server] the local Pi runner
 * @param {object} [options.gitOptions] passed to every runner/git.cjs call (tests set env here)
 */
function createGitHandlers({ store, server, gitOptions = {} }) {
  const sessionFolder = createFolderLookup({
    store,
    server,
    messages: { remote: 'The Diff tab for remote sessions is not available yet.', none: 'Send a first message in this session to see its changes.' },
  });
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
      return git.status(await sessionFolder(sessionId), options);
    },
    'git:diff': async (sessionId, name, picked) => {
      const options = { ...gitOptions, base: base(picked) };
      const selected = view(name);
      return git.diff(await sessionFolder(sessionId), selected, options);
    },
    'git:branches': async (sessionId) => git.listBranches(await sessionFolder(sessionId), gitOptions),
    'git:commit': async (sessionId, text) => {
      const checked = message(text);
      const cwd = await sessionFolder(sessionId);
      return exclusive(cwd, () => git.commit(cwd, checked, gitOptions));
    },
    'git:push': async (sessionId) => {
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

function registerGitHandlers(ipcMain, handlers, getWindow) {
  for (const [channel, operation] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, ...args) => {
      assertWorkspaceFrame(event, getWindow());
      return operation(...args);
    });
  }
}

module.exports = { createGitHandlers, registerGitHandlers };
