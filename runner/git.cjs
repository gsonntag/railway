// Git operations for the side panel's Diff tab: status, three diff views, commit and push.
// Used by Electron main for local sessions and by the relay for remote ones, so it needs only
// Node's standard library. git always runs through spawn() with an argument array (never a
// shell), with a 30 s timeout, without prompts and without the user's pager, colors, external
// diff programs or textconv filters. Diffs and commit messages are never logged.
const { spawn } = require('node:child_process');
const { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync } = require('node:fs');
const { homedir, tmpdir } = require('node:os');
const { isAbsolute, join, relative, resolve } = require('node:path');

const TIMEOUT_MS = 30_000;
const FILE_LINE_LIMIT = 5_000;
const RESPONSE_LIMIT = 4 * 1024 * 1024;
// The most diff output read from git before it is stopped; the views are cut well before this.
const RAW_LIMIT = 32 * 1024 * 1024;
const HUNK_BUDGET = RESPONSE_LIMIT - 512 * 1024;
const LIST_BUDGET = RESPONSE_LIMIT - 256 * 1024;
const COMMIT_LIMIT = 500;
const BRANCH_LIMIT = 1_000;
const MESSAGE_LIMIT = 1024 * 1024;
const STDERR_LIMIT = 64 * 1024;
const VIEWS = ['uncommitted', 'unpushed', 'branch'];

class GitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GitError';
    this.code = code;
  }
}

// Inherited variables that would point git at another repository or index, run a pager, editor
// or external diff, prompt for credentials, or trace data to files.
const DROPPED_ENV = new Set([
  'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS', 'GIT_PAGER', 'PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS', 'GIT_QUARANTINE_PATH', 'GIT_REFLOG_ACTION',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'LANGUAGE',
]);

/** The environment git runs with: the caller's, made non-interactive and predictable. */
function gitEnvironment(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string' || DROPPED_ENV.has(key) || key.startsWith('GIT_TRACE')) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  // OpenSSH 8.4+: never run an askpass program, even with DISPLAY set.
  env.SSH_ASKPASS_REQUIRE = 'never';
  env.GCM_INTERACTIVE = 'never';
  env.GIT_EDITOR = 'true';
  env.GIT_OPTIONAL_LOCKS = '0';
  // English messages, so failures can be recognized. Paths and diffs are bytes either way.
  env.LC_ALL = 'C';
  return env;
}

// Options before the subcommand. core.askPass= (empty) turns off a configured askpass program;
// paths are given literally; output is never quoted for non-ASCII names, paged or colored.
const GLOBAL_ARGS = ['--no-pager', '--literal-pathspecs', '-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'core.askPass=', '-c', 'log.showSignature=false'];

/**
 * Runs git once. Resolves with { code, stdout (Buffer), stderr, truncated } for any exit code;
 * rejects with a GitError on a timeout or when git can't start. The child runs in its own
 * session (detached), so it has no controlling terminal: ssh and credential prompts that read
 * /dev/tty fail at once instead of waiting. A timeout kills the whole process group.
 */
function runGit(cwd, args, { env, input, timeoutMs = TIMEOUT_MS, maxBytes = RAW_LIMIT } = {}) {
  return new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawn('git', [...GLOBAL_ARGS, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
    } catch {
      reject(new GitError('git_missing', 'git could not be started.'));
      return;
    }
    const chunks = [];
    let size = 0;
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const killGroup = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        killGroup();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8').slice(0, STDERR_LIMIT - stderr.length);
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error && error.code === 'ENOENT' ? new GitError('git_missing', 'git is not installed or not on PATH.') : new GitError('git_failed', 'git could not be started.'));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        reject(new GitError('timeout', `git ${args[0]} took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.`));
        return;
      }
      resolvePromise({ code: truncated ? 0 : code, stdout: Buffer.concat(chunks), stderr, truncated });
    });
    child.stdin.end(input ?? '');
  });
}

/** The first meaningful line of git's stderr, without its "fatal:" prefix, at most 200 chars. */
function shortError(stderr, fallback = 'git failed.') {
  for (const raw of String(stderr ?? '').split(/\r?\n/u)) {
    const line = raw.replace(/^(?:fatal|error|warning|remote):\s*/iu, '').trim();
    if (!line || /^hint:/iu.test(raw)) continue;
    return line.length > 200 ? `${line.slice(0, 197)}...` : line;
  }
  return fallback;
}

function failure(result, code = 'git_failed', fallback) {
  const message = shortError(result.stderr, fallback);
  if (/dubious ownership/iu.test(result.stderr)) return new GitError('unsafe_repository', 'git refuses this folder because another user owns it (safe.directory).');
  if (/index file corrupt|index\.lock/iu.test(result.stderr)) return new GitError('index_locked', 'Another git process is using this repository. Try again in a moment.');
  return new GitError(code, message);
}

function text(buffer) {
  return buffer.toString('utf8');
}

function firstLine(buffer) {
  const value = text(buffer);
  const end = value.indexOf('\n');
  return end === -1 ? value : value.slice(0, end);
}

/**
 * Resolves a folder to its repository. Returns null when the folder is not inside a work tree
 * (including bare repositories); throws for a missing folder or another git failure.
 */
async function openRepo(cwd, options = {}) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new GitError('invalid_folder', 'The project folder is not valid.');
  try {
    if (!statSync(cwd).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new GitError('not_found', 'The project folder does not exist.');
  }
  const env = gitEnvironment(options.env);
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const probe = await runGit(cwd, ['rev-parse', '--show-toplevel'], { env, timeoutMs });
  if (probe.code !== 0) {
    if (/not a git repository|must be run in a work tree|outside repository/iu.test(probe.stderr)) return null;
    throw failure(probe);
  }
  const root = firstLine(probe.stdout);
  if (!root) return null;
  const git = (args, more = {}) => runGit(root, args, { env: more.env ?? env, timeoutMs, input: more.input, maxBytes: more.maxBytes });
  return { root, env, timeoutMs, git, homeRepo: enclosesHome(root, env.HOME || homedir()) };
}

/**
 * Whether a repository's top folder is the home folder or one of its parents: a "dotfiles"
 * repository. A session folder inside one would show, commit and send to the model untracked
 * files from all over the home folder, so the side panel leaves such a repository alone.
 */
function enclosesHome(root, home) {
  const real = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };
  const path = relative(real(root), real(home));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

const HOME_REPO_MESSAGE = 'This folder is inside the git repository at your home folder (~), so the Diff tab is off for it.';

async function requireRepo(cwd, options) {
  const repo = await openRepo(cwd, options);
  if (!repo) throw new GitError('not_repo', 'Not a git repository.');
  if (repo.homeRepo) throw new GitError('home_repo', HOME_REPO_MESSAGE);
  return repo;
}

/** Whether the repository's own config hides untracked files (status.showUntrackedFiles=no). */
async function hidesUntracked(repo) {
  return (await configValue(repo, 'status.showUntrackedFiles'))?.toLowerCase() === 'no';
}

async function headCommit(repo) {
  const result = await repo.git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  return result.code === 0 ? firstLine(result.stdout) : null;
}

async function currentBranch(repo) {
  const result = await repo.git(['symbolic-ref', '-q', '--short', 'HEAD']);
  return result.code === 0 ? firstLine(result.stdout) : null;
}

async function emptyTree(repo) {
  const result = await repo.git(['hash-object', '-t', 'tree', '--stdin']);
  if (result.code !== 0) throw failure(result);
  return firstLine(result.stdout);
}

async function verifyCommit(repo, ref) {
  const result = await repo.git(['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
  return result.code === 0 ? firstLine(result.stdout) : null;
}

/**
 * Checks a branch name from outside (the renderer) without running git: rejects anything that
 * could be read as an option or a range. Returns the name; throws GitError('invalid_branch').
 */
function checkBranchName(name) {
  const bad = () => new GitError('invalid_branch', 'That is not a valid branch name.');
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) throw bad();
  if (name.startsWith('-') || name.includes('..') || name.includes('@{') || /[\0-\x20\x7f~^:?*[\\]/u.test(name)) throw bad();
  return name;
}

/** checkBranchName, then `git check-ref-format --branch`. Returns the normalized name. */
async function validateBranchName(repo, name) {
  checkBranchName(name);
  const result = await repo.git(['check-ref-format', '--branch', name]);
  if (result.code !== 0) throw new GitError('invalid_branch', 'That is not a valid branch name.');
  return firstLine(result.stdout) || name;
}

/** A branch name as a local branch, then as a remote-tracking branch. */
async function findBranch(repo, name) {
  for (const prefix of ['refs/heads/', 'refs/remotes/']) {
    const sha = await verifyCommit(repo, `${prefix}${name}`);
    if (sha) return { ref: `${prefix}${name}`, sha };
  }
  return null;
}

/**
 * The base for "branch" and for unpushed commits without an upstream: a picked branch (checked
 * and verified), else origin/HEAD, main, origin/main, master, origin/master. Null if none exists.
 */
async function resolveBase(repo, picked) {
  if (picked !== undefined && picked !== null && picked !== '') {
    const name = await validateBranchName(repo, picked);
    const found = await findBranch(repo, name);
    if (!found) throw new GitError('base_not_found', `The branch ${name} was not found.`);
    return { name, ref: found.ref, sha: found.sha, source: 'picked' };
  }
  const originHead = await repo.git(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  if (originHead.code === 0) {
    const ref = firstLine(originHead.stdout);
    const sha = ref.startsWith('refs/remotes/') ? await verifyCommit(repo, ref) : null;
    if (sha) return { name: ref.slice('refs/remotes/'.length), ref, sha, source: 'origin_head' };
  }
  for (const name of ['main', 'master']) {
    for (const [ref, label] of [[`refs/heads/${name}`, name], [`refs/remotes/origin/${name}`, `origin/${name}`]]) {
      const sha = await verifyCommit(repo, ref);
      if (sha) return { name: label, ref, sha, source: name };
    }
  }
  return null;
}

function publicBase(base) {
  return base ? { name: base.name, source: base.source } : null;
}

async function mergeBase(repo, a, b) {
  const result = await repo.git(['merge-base', a, b]);
  if (result.code === 0) return firstLine(result.stdout);
  if (result.code === 1) return null;
  throw failure(result);
}

/**
 * Why the branch can't be pushed from the panel: its upstream is a remote branch with another
 * name (as after `git checkout -b feature origin/main`), which plain `git push` refuses too.
 * Null when it can be pushed.
 */
function upstreamMismatch(branch, remote, merge) {
  if (!branch || !remote || !merge || remote === '.' || merge === `refs/heads/${branch}`) return null;
  const name = `${remote}/${merge.replace(/^refs\/heads\//u, '')}`;
  return `This branch tracks ${name}, a branch with another name. Push it from a terminal.`;
}

/** The upstream of the current branch, if it is set and its ref exists. */
async function upstreamOf(repo, branch) {
  if (!branch) return null;
  const result = await repo.git(['for-each-ref', '--format=%(upstream)%00%(upstream:short)', `refs/heads/${branch}`]);
  if (result.code !== 0) return null;
  const [ref, name] = firstLine(result.stdout).split('\0');
  if (!ref) return null;
  const sha = await verifyCommit(repo, ref);
  return sha ? { name, ref, sha } : null;
}

// ---------------------------------------------------------------------------------------------
// status

/**
 * { repo: false } outside a repository. Otherwise the branch (null when detached), whether the
 * repository has no commits yet, the upstream with ahead/behind, the number of changed files,
 * whether an `origin` remote exists, why the panel can't push it (pushBlocked: a message, or
 * null), and the chosen base (or baseError when a picked base is gone).
 */
async function status(cwd, options = {}) {
  if (options.base !== undefined && options.base !== null && options.base !== '') checkBranchName(options.base);
  const repo = await openRepo(cwd, options);
  if (!repo) return { repo: false };
  if (repo.homeRepo) return { repo: false, homeRepo: true };
  const untracked = await hidesUntracked(repo) ? 'no' : 'normal';
  const result = await repo.git(['status', '--porcelain=v2', '--branch', '-z', `--untracked-files=${untracked}`]);
  if (result.code !== 0) throw failure(result);
  const info = { repo: true, branch: null, detached: false, empty: false, head: null, upstream: null, upstreamGone: false, ahead: 0, behind: 0, changes: 0, hasOrigin: false, pushBlocked: null, base: null, baseError: null };
  const tokens = text(result.stdout).split('\0');
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.startsWith('# branch.oid ')) {
      const oid = token.slice('# branch.oid '.length);
      if (oid === '(initial)') info.empty = true; else info.head = oid;
    } else if (token.startsWith('# branch.head ')) {
      const head = token.slice('# branch.head '.length);
      if (head === '(detached)') info.detached = true; else info.branch = head;
    } else if (token.startsWith('# branch.upstream ')) {
      info.upstream = token.slice('# branch.upstream '.length);
      info.upstreamGone = true;
    } else if (token.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/u.exec(token);
      if (match) { info.ahead = Number(match[1]); info.behind = Number(match[2]); }
      info.upstreamGone = false;
    } else if (/^[12u?] /u.test(token)) {
      info.changes += 1;
      if (token.startsWith('2 ')) index += 1; // a rename's original path follows
    }
  }
  if (info.branch && info.upstream) {
    info.pushBlocked = upstreamMismatch(info.branch, await configValue(repo, `branch.${info.branch}.remote`), await configValue(repo, `branch.${info.branch}.merge`));
  }
  const remotes = await repo.git(['remote']);
  info.hasOrigin = remotes.code === 0 && text(remotes.stdout).split('\n').includes('origin');
  try {
    info.base = publicBase(await resolveBase(repo, options.base));
  } catch (error) {
    if (!(error instanceof GitError) || error.code === 'invalid_branch') throw error;
    info.baseError = { code: error.code, message: error.message };
  }
  return info;
}

/** Local and remote-tracking branch names, for picking the base. */
async function listBranches(cwd, options = {}) {
  const repo = await requireRepo(cwd, options);
  const result = await repo.git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  if (result.code !== 0) throw failure(result);
  const local = [];
  const remote = [];
  let truncated = false;
  for (const ref of text(result.stdout).split('\n')) {
    if (!ref) continue;
    if (local.length + remote.length >= BRANCH_LIMIT) { truncated = true; break; }
    if (ref.startsWith('refs/heads/')) local.push(ref.slice('refs/heads/'.length));
    else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) remote.push(ref.slice('refs/remotes/'.length));
  }
  return { local, remote, truncated };
}

// ---------------------------------------------------------------------------------------------
// diff

const STATUS_NAMES = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged', X: 'unknown' };

// git's C-style quoting of a path in patch headers (core.quotepath=off leaves bytes >= 0x80 alone).
function quotePath(path) {
  if (!/[\0-\x1f"\\\x7f]/u.test(path)) return path;
  const escapes = { '\x07': '\\a', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\v': '\\v', '\f': '\\f', '\r': '\\r', '"': '\\"', '\\': '\\\\' };
  let quoted = '"';
  for (const char of path) {
    if (escapes[char]) quoted += escapes[char];
    else if (char < ' ' || char === '\x7f') quoted += `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`;
    else quoted += char;
  }
  return `${quoted}"`;
}

/**
 * Splits `git diff --raw --numstat -z -p` output: the raw records (status and paths), the
 * numstat records (counts, "-" for binary), a NUL, then the patch text.
 */
function parseDiffOutput(buffer) {
  let offset = 0;
  const next = () => {
    const end = buffer.indexOf(0, offset);
    if (end === -1) { const rest = text(buffer.subarray(offset)); offset = buffer.length; return rest; }
    const token = text(buffer.subarray(offset, end));
    offset = end + 1;
    return token;
  };
  const peekRaw = () => offset < buffer.length && buffer[offset] === 0x3a; // ':'
  const entries = [];
  while (peekRaw()) {
    const meta = next().split(' ');
    const letter = (meta[4] ?? 'X')[0];
    const first = next();
    const entry = { status: STATUS_NAMES[letter] ?? 'unknown', path: first, oldPath: null, oldMode: meta[0].slice(1), newMode: meta[1], additions: 0, deletions: 0, binary: false };
    if (letter === 'R' || letter === 'C') { entry.oldPath = first; entry.path = next(); }
    entries.push(entry);
  }
  for (const entry of entries) {
    if (offset >= buffer.length) break;
    const token = next();
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/su.exec(token);
    if (!match) break;
    if (match[3] === '') { next(); next(); }
    if (match[1] === '-' || match[2] === '-') entry.binary = true;
    else { entry.additions = Number(match[1]); entry.deletions = Number(match[2]); }
  }
  // The separator NUL between the summaries and the patch.
  if (offset < buffer.length && buffer[offset] === 0) offset += 1;
  return { entries, patch: text(buffer.subarray(offset)) };
}

/**
 * Splits the patch into per-file chunks, each starting with its "diff --git" line. Only a "\n"
 * starts a line: a file line may hold "\r", U+2028 or U+2029 followed by "diff --git".
 */
function splitPatch(patch) {
  const chunks = [];
  const starts = [];
  const pattern = /(?:^|\n)diff --(?:git|cc|combined) /gu;
  for (let match = pattern.exec(patch); match; match = pattern.exec(patch)) starts.push(match[0].startsWith('\n') ? match.index + 1 : match.index);
  for (let index = 0; index < starts.length; index++) chunks.push(patch.slice(starts[index], starts[index + 1] ?? patch.length));
  return chunks;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u;

/** Hunks from one file's patch chunk, within a line limit and a byte budget. */
function parseHunks(chunk, budget) {
  const hunks = [];
  let binary = false;
  let lines = 0;
  let truncated = false;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;
  const rows = chunk.split('\n');
  if (rows.at(-1) === '') rows.pop();
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];
    const header = HUNK_HEADER.exec(row);
    if (header) {
      if (lines >= FILE_LINE_LIMIT || budget.used >= budget.limit) { truncated = true; break; }
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      hunk = { header: row, oldStart: oldLine, oldLines: header[2] === undefined ? 1 : Number(header[2]), newStart: newLine, newLines: header[4] === undefined ? 1 : Number(header[4]), lines: [] };
      hunks.push(hunk);
      budget.used += 80 + row.length;
      continue;
    }
    if (!hunk) {
      if (row.startsWith('Binary files ') || row === 'GIT binary patch') binary = true;
      continue;
    }
    if (lines >= FILE_LINE_LIMIT || budget.used >= budget.limit) { truncated = true; break; }
    const marker = row[0];
    let line;
    if (marker === '+') line = { type: 'add', text: row.slice(1), newLine: newLine++ };
    else if (marker === '-') line = { type: 'del', text: row.slice(1), oldLine: oldLine++ };
    else if (marker === '\\') line = { type: 'note', text: row.slice(1).trim() };
    else line = { type: 'context', text: row.slice(1), oldLine: oldLine++, newLine: newLine++ };
    hunk.lines.push(line);
    lines += 1;
    budget.used += 64 + Buffer.byteLength(line.text) * 1.2;
  }
  return { hunks, binary, truncated };
}

/** Runs one diff and builds the file list with hunks, within the size limits. */
async function diffFiles(repo, revs, env) {
  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '-M', '-U3', '--src-prefix=a/', '--dst-prefix=b/', '--submodule=short', '-O/dev/null', '--raw', '--numstat', '-z', '-p', ...revs, '--'];
  const result = await repo.git(args, { env });
  if (result.code !== 0) throw failure(result, 'git_failed', 'The diff could not be read.');
  const { entries, patch } = parseDiffOutput(result.stdout);
  const chunks = splitPatch(patch);
  // Hunks stop at HUNK_BUDGET; the file list may go on (without hunks) up to LIST_BUDGET.
  const budget = { used: 0, limit: HUNK_BUDGET };
  const files = [];
  const notes = [];
  let cursor = 0;
  let filesCut = false;
  let anyFileCut = false;
  let anyOmitted = false;
  for (const entry of entries) {
    budget.used += 160 + Buffer.byteLength(entry.path) + Buffer.byteLength(entry.oldPath ?? '');
    if (budget.used >= LIST_BUDGET) { filesCut = true; break; }
    const file = { ...entry, hunks: [], truncated: false, omitted: false };
    const expected = `diff --git ${quotePath(`a/${entry.oldPath ?? entry.path}`)} ${quotePath(`b/${entry.path}`)}`;
    let matched = [];
    for (let look = cursor; look < chunks.length; look++) {
      if (chunks[look].slice(0, chunks[look].indexOf('\n')) === expected) {
        matched = [chunks[look]];
        cursor = look + 1;
        // A type change is shown as a deletion and an addition of the same path.
        while (cursor < chunks.length && chunks[cursor].slice(0, chunks[cursor].indexOf('\n')) === expected) matched.push(chunks[cursor++]);
        break;
      }
    }
    for (const chunk of matched) {
      if (budget.used >= budget.limit) { file.omitted = true; anyOmitted = true; break; }
      const parsed = parseHunks(chunk, budget);
      file.hunks.push(...parsed.hunks);
      if (parsed.binary) file.binary = true;
      if (parsed.truncated) {
        file.truncated = true;
        if (budget.used >= budget.limit) anyOmitted = true; else anyFileCut = true;
        break;
      }
    }
    if (file.binary) file.hunks = [];
    files.push(file);
  }
  if (anyFileCut) notes.push(`Files over ${FILE_LINE_LIMIT.toLocaleString('en-US')} diff lines are cut short.`);
  if (anyOmitted || result.truncated) notes.push('The diff is larger than 4 MiB, so some of it is not shown.');
  if (filesCut) notes.push(`Only the first ${files.length.toLocaleString('en-US')} of ${entries.length.toLocaleString('en-US')} files are listed.`);
  return { files, truncated: notes.length > 0, notes };
}

const NESTED_NOTE = 'A nested git repository; committed as a link to its current commit.';

/** An untracked nested repository: `git add -A` commits it as a gitlink, so it is listed too. */
function nestedRepository(path) {
  return { status: 'added', kind: 'repository', path, oldPath: null, oldMode: '000000', newMode: '160000', additions: 0, deletions: 0, binary: false, hunks: [], truncated: false, omitted: false, note: NESTED_NOTE };
}

/**
 * The working tree, untracked files included, against `from`. Untracked files are added with
 * intent-to-add to a temporary copy of the index (GIT_INDEX_FILE), so the real index is never
 * changed. Ignored files are left out. Untracked nested repositories (listed by git as "dir/")
 * come last, as entries of kind 'repository' without hunks. A repository whose config says
 * status.showUntrackedFiles=no gets no untracked files at all.
 */
async function worktreeDiff(repo, from) {
  if (await hidesUntracked(repo)) return diffFiles(repo, [from]);
  const others = await repo.git(['ls-files', '-z', '--others', '--exclude-standard']);
  if (others.code !== 0) throw failure(others);
  if (others.truncated) throw new GitError('too_large', 'There are too many untracked files to show.');
  const paths = text(others.stdout).split('\0').filter(Boolean);
  const untracked = paths.filter((path) => !path.endsWith('/'));
  const nested = paths.filter((path) => path.endsWith('/')).map((path) => nestedRepository(path.slice(0, -1)));
  const result = await worktreeFiles(repo, from, untracked);
  result.files.push(...nested);
  return result;
}

async function worktreeFiles(repo, from, untracked) {
  if (untracked.length === 0) return diffFiles(repo, [from]);
  const folder = mkdtempSync(join(tmpdir(), 'railyard-git-'));
  try {
    const indexFile = join(folder, 'index');
    const indexPath = await repo.git(['rev-parse', '--git-path', 'index']);
    if (indexPath.code !== 0) throw failure(indexPath);
    const realIndex = resolve(repo.root, firstLine(indexPath.stdout));
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, indexFile);
      // Keep the index's own mtime: git compares it with each entry's to spot "racily clean"
      // files (changed within the same second, size unchanged). A fresh mtime hides those edits.
      const { atime, mtime } = statSync(realIndex);
      utimesSync(indexFile, atime, mtime);
    }
    const env = { ...repo.env, GIT_INDEX_FILE: indexFile };
    const added = await repo.git(['add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: Buffer.from(`${untracked.join('\0')}\0`) });
    if (added.code !== 0) throw failure(added, 'git_failed', 'Untracked files could not be read.');
    return await diffFiles(repo, [from], env);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function clip(value = '', length) {
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

/** Commits reachable from HEAD and not from `exclude` (all of HEAD's history when null). */
async function listCommits(repo, exclude) {
  const args = ['log', '--no-show-signature', '--no-color', '-z', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%at', `--max-count=${COMMIT_LIMIT + 1}`, 'HEAD'];
  if (exclude) args.push('--not', exclude);
  args.push('--');
  const result = await repo.git(args);
  if (result.code !== 0) throw failure(result);
  const commits = text(result.stdout).split('\0').filter(Boolean).map((record) => {
    const [sha, shortSha, subject, author, time] = record.replace(/^\n/u, '').split('\x1f');
    return { sha, shortSha, subject: clip(subject, 300), author: clip(author, 100), time: Number(time) };
  });
  const truncated = commits.length > COMMIT_LIMIT;
  return { commits: commits.slice(0, COMMIT_LIMIT), truncated };
}

/**
 * One of the three views:
 * - uncommitted: the working tree and untracked files against HEAD (the empty tree before the
 *   first commit);
 * - unpushed: commits in @{upstream}..HEAD, or commits not on the base without an upstream (all
 *   of HEAD without a base), with the combined diff of those commits;
 * - branch: the working tree and untracked files against merge-base(base, HEAD).
 */
async function diff(cwd, view, options = {}) {
  return fitResponse(await diffView(cwd, view, options));
}

/** The final guard on the 4 MiB cap: drops hunks from the last files until the JSON fits. */
function fitResponse(result) {
  let size = Buffer.byteLength(JSON.stringify(result));
  if (size <= RESPONSE_LIMIT) return result;
  for (let index = result.files.length - 1; index >= 0 && size > RESPONSE_LIMIT; index--) {
    const file = result.files[index];
    if (!file.hunks.length) continue;
    size -= Buffer.byteLength(JSON.stringify(file.hunks)) - 2;
    file.hunks = [];
    file.omitted = true;
  }
  const note = 'The diff is larger than 4 MiB, so some of it is not shown.';
  if (!result.notes.includes(note)) result.notes.push(note);
  result.truncated = true;
  return result;
}

async function diffView(cwd, view, options) {
  if (!VIEWS.includes(view)) throw new GitError('invalid_view', 'Unknown diff view.');
  if (options.base !== undefined && options.base !== null && options.base !== '') checkBranchName(options.base);
  const repo = await requireRepo(cwd, options);
  const head = await headCommit(repo);
  if (view === 'uncommitted') {
    const result = await worktreeDiff(repo, head ?? await emptyTree(repo));
    return { view, ...result };
  }
  if (view === 'unpushed') {
    if (!head) return { view, upstream: null, base: null, commits: [], files: [], truncated: false, notes: [] };
    const upstream = await upstreamOf(repo, await currentBranch(repo));
    let base = null;
    let exclude = null;
    if (upstream) exclude = upstream.sha;
    else {
      base = await resolveBase(repo, options.base);
      exclude = base?.sha ?? null;
    }
    const { commits, truncated: commitsCut } = await listCommits(repo, exclude);
    let result = { files: [], truncated: false, notes: [] };
    if (commits.length) {
      const from = exclude ? await mergeBase(repo, exclude, head) : null;
      result = await diffFiles(repo, [from ?? await emptyTree(repo), head]);
    }
    if (commitsCut) {
      result.notes.push(`Only the latest ${COMMIT_LIMIT} commits are listed.`);
      result.truncated = true;
    }
    return { view, upstream: upstream?.name ?? null, base: publicBase(base), commits, ...result };
  }
  const base = await resolveBase(repo, options.base);
  if (!base) throw new GitError('no_base', 'No base branch was found (origin/HEAD, main or master). Pick one.');
  if (!head) throw new GitError('no_commits', 'This repository has no commits yet.');
  const from = await mergeBase(repo, base.sha, head);
  if (!from) throw new GitError('no_merge_base', `This branch has no history in common with ${base.name}.`);
  const result = await worktreeDiff(repo, from);
  return { view, base: publicBase(base), mergeBase: from, ...result };
}

// ---------------------------------------------------------------------------------------------
// commit

/**
 * `git add -A` (`-u` when status.showUntrackedFiles=no), then `git commit -F -` with the message on stdin, kept byte-for-byte
 * (--cleanup=verbatim). Returns { result: 'nothing_to_commit' } when there is nothing to commit.
 */
async function commit(cwd, message, options = {}) {
  if (typeof message !== 'string' || message.trim() === '') throw new GitError('empty_message', 'Write a commit message first.');
  if (message.includes('\0')) throw new GitError('invalid_message', 'The commit message contains a NUL character.');
  if (Buffer.byteLength(message) > MESSAGE_LIMIT) throw new GitError('invalid_message', 'The commit message is too long.');
  const repo = await requireRepo(cwd, options);
  // Untracked files the panel doesn't show (status.showUntrackedFiles=no) aren't committed.
  const added = await repo.git(['add', await hidesUntracked(repo) ? '-u' : '-A']);
  if (added.code !== 0) throw failure(added, 'git_failed', 'The changes could not be added.');
  const staged = await repo.git(['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']);
  if (staged.code === 0) return { result: 'nothing_to_commit' };
  if (staged.code !== 1) throw failure(staged);
  const committed = await repo.git(['commit', '--quiet', '--cleanup=verbatim', '-F', '-'], { input: Buffer.from(message, 'utf8') });
  if (committed.code !== 0) {
    if (/tell me who you are|author identity unknown|unable to auto-detect email/iu.test(committed.stderr)) {
      throw new GitError('identity_missing', 'git does not know your name and email. Set user.name and user.email in a terminal.');
    }
    throw failure(committed, 'commit_failed', 'The commit failed.');
  }
  const head = await headCommit(repo);
  return { result: 'committed', commit: head, branch: await currentBranch(repo) };
}

// ---------------------------------------------------------------------------------------------
// push

const AUTH_PATTERN = /terminal prompts disabled|could not read (?:username|password)|authentication failed|permission denied \(|host key verification failed|access denied|invalid username or password|HTTP Basic|requested URL returned error: 40[13]|no such device or address|could not open \/dev\/tty|read_passphrase|askpass/iu;
const UNREACHABLE_PATTERN = /could not resolve host|connection refused|connection timed out|no route to host|network is unreachable|unable to access|could not read from remote repository|does not appear to be a git repository|repository .* not found|connection closed|connection reset/iu;

async function configValue(repo, key) {
  const result = await repo.git(['config', '--get', key]);
  return result.code === 0 ? firstLine(result.stdout) : null;
}

/**
 * Pushes the current branch to its upstream, or with -u to origin under the same name when it
 * has none. Never forces (explicit refspec without "+", no --force), never pushes a detached
 * HEAD, never pushes to an upstream with another name. Failures are GitErrors with codes:
 * detached_head, no_commits, upstream_mismatch, no_remote, rejected,
 * remote_rejected, auth_needed, unreachable, timeout, push_failed.
 */
async function push(cwd, options = {}) {
  const repo = await requireRepo(cwd, options);
  const branch = await currentBranch(repo);
  if (!branch) throw new GitError('detached_head', 'HEAD is detached. Check out a branch to push.');
  if (!await headCommit(repo)) throw new GitError('no_commits', 'There are no commits to push yet.');
  const remote = await configValue(repo, `branch.${branch}.remote`);
  const merge = await configValue(repo, `branch.${branch}.merge`);
  const mismatch = upstreamMismatch(branch, remote, merge);
  if (mismatch) throw new GitError('upstream_mismatch', mismatch);
  let target;
  if (remote && merge && remote !== '.') {
    target = { remote, ref: merge, setUpstream: false };
  } else {
    const remotes = await repo.git(['remote']);
    if (remotes.code !== 0 || !text(remotes.stdout).split('\n').includes('origin')) throw new GitError('no_remote', 'There is no remote named origin to push to.');
    target = { remote: 'origin', ref: `refs/heads/${branch}`, setUpstream: true };
  }
  // ssh without prompts: BatchMode, unless the user chose their own ssh command (env or
  // core.sshCommand), which is left alone. Either way ssh has no terminal to prompt on.
  const env = { ...repo.env };
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH && !await configValue(repo, 'core.sshCommand')) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  const args = ['push', '--porcelain', '--no-recurse-submodules'];
  if (target.setUpstream) args.push('--set-upstream');
  args.push('--', target.remote, `refs/heads/${branch}:${target.ref}`);
  let result;
  try {
    result = await repo.git(args, { env });
  } catch (error) {
    if (error instanceof GitError && error.code === 'timeout') throw new GitError('timeout', 'The push took longer than 30 s and was stopped. Check the network and credentials in a terminal.');
    throw error;
  }
  const output = text(result.stdout);
  const flagLine = output.split('\n').find((line) => /^[ +\-*=!]\t/u.test(line));
  const remoteBranch = target.ref.replace(/^refs\/heads\//u, '');
  if (result.code === 0) {
    return { result: 'pushed', branch, remote: target.remote, remoteBranch, setUpstream: target.setUpstream, upToDate: Boolean(flagLine?.startsWith('=')) };
  }
  if (flagLine?.startsWith('!')) {
    const summary = flagLine.split('\t')[2] ?? '';
    if (/non-fast-forward|fetch first|stale info|already exists/iu.test(summary)) {
      throw new GitError('rejected', `The push was rejected: ${target.remote}/${remoteBranch} has commits this branch does not. Update the branch in a terminal, then push again.`);
    }
    const reason = /\(([^)]*)\)/u.exec(summary)?.[1];
    throw new GitError('remote_rejected', reason ? `The remote refused the push: ${reason.slice(0, 160)}` : 'The remote refused the push.');
  }
  if (AUTH_PATTERN.test(result.stderr)) throw new GitError('auth_needed', 'The push needs credentials. Set them up in a terminal (an ssh key or a credential helper), then push again.');
  if (UNREACHABLE_PATTERN.test(result.stderr)) throw new GitError('unreachable', `The remote could not be reached: ${shortError(result.stderr)}`);
  throw failure(result, 'push_failed', 'The push failed.');
}

module.exports = {
  status, diff, commit, push, listBranches, checkBranchName, gitEnvironment, shortError, quotePath, GitError,
  TIMEOUT_MS, FILE_LINE_LIMIT, RESPONSE_LIMIT, COMMIT_LIMIT, VIEWS,
  // For tests.
  _internal: { runGit, openRepo, resolveBase, parseDiffOutput },
};
