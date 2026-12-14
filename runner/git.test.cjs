// Git operations over temporary repositories: a working clone plus a bare origin, with a
// temporary HOME and global config, so the user's own git config is never read or written.
// Each view is compared with git run by hand.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const git = require('./git.cjs');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'railyard-git-test-')));
  const home = join(root, 'home');
  fs.mkdirSync(home);
  const globalConfig = join(root, 'gitconfig');
  fs.writeFileSync(globalConfig, '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n');
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig, LANG: 'C.UTF-8' };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (cwd, name, content) => fs.writeFileSync(join(cwd, name), content);
  /** A bare origin with one commit on main, and a working clone. */
  const clone = () => {
    const origin = join(root, 'origin.git');
    run(root, 'init', '-q', '--bare', origin);
    const seed = join(root, 'seed');
    run(root, 'clone', '-q', origin, seed);
    write(seed, 'a.txt', 'one\ntwo\nthree\nfour\nfive\n');
    write(seed, 'old.txt', 'this file will be renamed\nline two\nline three\n');
    write(seed, 'del.txt', 'this file will be deleted\n');
    write(seed, 'bin.dat', Buffer.from([0, 1, 2, 3, 255, 0]));
    write(seed, '.gitignore', 'ignored.log\n');
    run(seed, 'add', '-A');
    run(seed, 'commit', '-q', '-m', 'Initial commit');
    run(seed, 'push', '-q', 'origin', 'main');
    const work = join(root, 'work');
    run(root, 'clone', '-q', origin, work);
    return { origin, seed, work };
  };
  const options = { env };
  return { root, home, env, options, run, write, clone };
}

function indexHash(repo) {
  return createHash('sha256').update(fs.readFileSync(join(repo, '.git', 'index'))).digest('hex');
}

/** By hand: copy the repository, `git add -A` in the copy, and diff the copy's index. */
function byHand(f, repo, from) {
  const copy = join(f.root, `copy-${Math.random().toString(36).slice(2)}`);
  fs.cpSync(repo, copy, { recursive: true });
  f.run(copy, 'add', '-A');
  const out = f.run(copy, '-c', 'core.quotepath=off', 'diff', '--cached', '-M', '--numstat', '-z', from);
  fs.rmSync(copy, { recursive: true, force: true });
  return parseNumstat(out);
}

function parseNumstat(out) {
  const tokens = out.split('\0');
  const files = [];
  for (let index = 0; index < tokens.length; index++) {
    if (!tokens[index]) continue;
    const [added, deleted, path] = tokens[index].split('\t');
    const entry = { path, oldPath: null, additions: added === '-' ? 0 : Number(added), deletions: deleted === '-' ? 0 : Number(deleted), binary: added === '-' };
    if (path === '') { entry.oldPath = tokens[++index]; entry.path = tokens[++index]; }
    files.push(entry);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function summary(files) {
  return files.map(({ path, oldPath, additions, deletions, binary }) => ({ path, oldPath, additions, deletions, binary })).sort((a, b) => a.path.localeCompare(b.path));
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    assert.ok(error.message.length > 0 && error.message.length <= 300 && !error.message.includes('\n'), `short message: ${error.message}`);
    return true;
  });
}

/** The changes most tests start from: a rename, a deletion, an edit, untracked, binary, ignored. */
function makeChanges(f, work) {
  fs.renameSync(join(work, 'old.txt'), join(work, 'new.txt'));
  fs.rmSync(join(work, 'del.txt'));
  f.write(work, 'a.txt', 'one\nTWO\nthree\nfour\nfive\nsix\n');
  f.write(work, 'un "tracked" $(x).txt', 'untracked line\n');
  fs.mkdirSync(join(work, 'dir'));
  f.write(work, 'dir/ünï\ncode.txt', 'first\nsecond\n');
  f.write(work, 'image.bin', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
  f.write(work, 'ignored.log', 'never shown or committed\n');
}

test('a folder that is not a repository, and one that does not exist', async (t) => {
  const f = fixture(t);
  const plain = join(f.root, 'plain');
  fs.mkdirSync(plain);
  assert.deepEqual(await git.status(plain, f.options), { repo: false });
  await rejectsWith(git.diff(plain, 'uncommitted', f.options), 'not_repo');
  await rejectsWith(git.commit(plain, 'message', f.options), 'not_repo');
  await rejectsWith(git.push(plain, f.options), 'not_repo');
  await rejectsWith(git.status(join(f.root, 'missing'), f.options), 'not_found');
  await rejectsWith(git.status('relative/path', f.options), 'invalid_folder');
  await rejectsWith(git.diff(plain, 'everything', f.options), 'invalid_view');
  // A bare repository has no working tree.
  f.run(f.root, 'init', '-q', '--bare', join(f.root, 'bare.git'));
  assert.deepEqual(await git.status(join(f.root, 'bare.git'), f.options), { repo: false });
});

test('an empty repository: status, views, first commit and publishing it', async (t) => {
  const f = fixture(t);
  const origin = join(f.root, 'origin.git');
  f.run(f.root, 'init', '-q', '--bare', origin);
  const work = join(f.root, 'work');
  f.run(f.root, 'clone', '-q', origin, work);
  let info = await git.status(work, f.options);
  assert.equal(info.repo, true);
  assert.equal(info.empty, true);
  assert.equal(info.branch, 'main');
  assert.equal(info.head, null);
  assert.equal(info.base, null);
  assert.equal(info.hasOrigin, true);
  assert.equal(info.changes, 0);

  f.write(work, 'readme.md', '# Hello\n\nworld\n');
  f.write(work, 'ignored.log', 'x\n');
  f.write(work, '.gitignore', '*.log\n');
  info = await git.status(work, f.options);
  assert.equal(info.changes, 2);
  const uncommitted = await git.diff(work, 'uncommitted', f.options);
  assert.deepEqual(summary(uncommitted.files), [
    { path: '.gitignore', oldPath: null, additions: 1, deletions: 0, binary: false },
    { path: 'readme.md', oldPath: null, additions: 3, deletions: 0, binary: false },
  ]);
  assert.deepEqual(uncommitted.files.find((file) => file.path === 'readme.md').hunks[0].lines.map((line) => [line.type, line.text, line.newLine]), [['add', '# Hello', 1], ['add', '', 2], ['add', 'world', 3]]);
  assert.equal(uncommitted.files[0].status, 'added');
  const unpushed = await git.diff(work, 'unpushed', f.options);
  assert.deepEqual(unpushed.commits, []);
  assert.deepEqual(unpushed.files, []);
  await rejectsWith(git.diff(work, 'branch', f.options), 'no_base');
  await rejectsWith(git.push(work, f.options), 'no_commits');
  // The real index is untouched: still no index file at all.
  assert.equal(fs.existsSync(join(work, '.git', 'index')), false);

  const committed = await git.commit(work, 'First commit\n', f.options);
  assert.equal(committed.result, 'committed');
  assert.equal(committed.branch, 'main');
  assert.equal(f.run(work, 'ls-tree', '-r', '--name-only', 'HEAD'), '.gitignore\nreadme.md\n');
  const pushed = await git.push(work, f.options);
  // A clone of an empty repository already has main's upstream configured.
  assert.deepEqual({ ...pushed }, { result: 'pushed', branch: 'main', remote: 'origin', remoteBranch: 'main', setUpstream: false, upToDate: false });
  assert.equal(f.run(origin, 'rev-parse', 'main').trim(), committed.commit);
  info = await git.status(work, f.options);
  assert.equal(info.upstream, 'origin/main');
  assert.equal(info.ahead, 0);
});

test('uncommitted: renames, deletions, edits, untracked, binary and odd names match git by hand; the index is untouched', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  makeChanges(f, work);
  const indexBefore = indexHash(work);
  const statusBefore = f.run(work, 'status', '--porcelain=v1', '-z');
  const result = await git.diff(work, 'uncommitted', f.options);
  assert.equal(indexHash(work), indexBefore);
  assert.equal(f.run(work, 'status', '--porcelain=v1', '-z'), statusBefore);
  assert.deepEqual(summary(result.files), byHand(f, work, 'HEAD'));
  assert.equal(result.truncated, false);
  assert.deepEqual(result.notes, []);

  const byPath = Object.fromEntries(result.files.map((file) => [file.path, file]));
  assert.equal(byPath['new.txt'].status, 'renamed');
  assert.equal(byPath['new.txt'].oldPath, 'old.txt');
  assert.equal(byPath['del.txt'].status, 'deleted');
  assert.deepEqual(byPath['del.txt'].hunks[0].lines, [{ type: 'del', text: 'this file will be deleted', oldLine: 1 }]);
  assert.equal(byPath['un "tracked" $(x).txt'].status, 'added');
  assert.equal(byPath['dir/ünï\ncode.txt'].status, 'added');
  assert.deepEqual(byPath['dir/ünï\ncode.txt'].hunks[0].lines.map((line) => line.text), ['first', 'second']);
  assert.equal(byPath['image.bin'].binary, true);
  assert.deepEqual(byPath['image.bin'].hunks, []);
  assert.equal(byPath['ignored.log'], undefined);

  const edit = byPath['a.txt'];
  assert.equal(edit.status, 'modified');
  assert.deepEqual([edit.additions, edit.deletions], [2, 1]);
  assert.equal(edit.hunks.length, 1);
  const hunk = edit.hunks[0];
  assert.deepEqual([hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines], [1, 5, 1, 6]);
  assert.deepEqual(hunk.lines, [
    { type: 'context', text: 'one', oldLine: 1, newLine: 1 },
    { type: 'del', text: 'two', oldLine: 2 },
    { type: 'add', text: 'TWO', newLine: 2 },
    { type: 'context', text: 'three', oldLine: 3, newLine: 3 },
    { type: 'context', text: 'four', oldLine: 4, newLine: 4 },
    { type: 'context', text: 'five', oldLine: 5, newLine: 5 },
    { type: 'add', text: 'six', newLine: 6 },
  ]);
  // The hunk text is exactly git's own patch for that file.
  const patch = f.run(work, 'diff', '--no-color', 'HEAD', '--', 'a.txt');
  const rendered = hunk.lines.map((line) => ({ context: ' ', add: '+', del: '-' })[line.type] + line.text).join('\n');
  assert.ok(patch.endsWith(`${hunk.header}\n${rendered}\n`));

  // A binary file that was committed and then changed, and a missing trailing newline.
  f.run(work, 'checkout', '-q', '--', '.');
  f.write(work, 'bin.dat', Buffer.from([0, 9, 9, 9]));
  f.write(work, 'a.txt', 'one\ntwo\nthree\nfour\nfive');
  const second = await git.diff(work, 'uncommitted', f.options);
  const binary = second.files.find((file) => file.path === 'bin.dat');
  assert.equal(binary.status, 'modified');
  assert.equal(binary.binary, true);
  const noNewline = second.files.find((file) => file.path === 'a.txt').hunks[0].lines;
  assert.ok(noNewline.some((line) => line.type === 'note' && line.text === 'No newline at end of file'));
});

test('uncommitted: a same-size edit in the index\'s own second still shows with untracked files', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  // Make a.txt "racily clean": its entry, the file and the index all have the same whole-second
  // mtime, so only a content check (which git does for such entries) shows the edit.
  const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  fs.utimesSync(join(work, 'a.txt'), past, past);
  f.run(work, 'update-index', '--refresh');
  f.write(work, 'a.txt', 'one\nTWO\nthree\nfour\nfive\n');
  fs.utimesSync(join(work, 'a.txt'), past, past);
  fs.utimesSync(join(work, '.git', 'index'), past, past);
  f.write(work, 'new.txt', 'new\n');
  assert.equal(f.run(work, 'diff', '--name-only'), 'a.txt\n', 'git by hand sees the edit (git status would rewrite the index)');
  const result = await git.diff(work, 'uncommitted', f.options);
  assert.deepEqual(result.files.map((file) => file.path).sort(), ['a.txt', 'new.txt']);
});

test('a staged rename and a nested repository', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  f.run(work, 'mv', 'old.txt', 'renamed.txt');
  f.run(work, 'init', '-q', join(work, 'nested'));
  f.write(work, 'nested/file.txt', 'x\n');
  const result = await git.diff(work, 'uncommitted', f.options);
  assert.deepEqual(result.files.map(({ status, path, oldPath }) => ({ status, path, oldPath })), [{ status: 'renamed', path: 'renamed.txt', oldPath: 'old.txt' }, { status: 'added', path: 'nested', oldPath: null }]);
});

test('an untracked nested repository is listed, and the commit adds it as a link', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  const lib = join(work, 'vendor', 'lib');
  fs.mkdirSync(lib, { recursive: true });
  f.run(lib, 'init', '-q');
  f.write(lib, 'x.txt', 'x\n');
  f.run(lib, 'add', '-A');
  f.run(lib, 'commit', '-q', '-m', 'Nested');
  const nestedHead = f.run(lib, 'rev-parse', 'HEAD').trim();
  const expected = { status: 'added', kind: 'repository', path: 'vendor/lib', oldPath: null, additions: 0, deletions: 0, binary: false, hunks: [], note: 'A nested git repository; committed as a link to its current commit.' };
  const pick = (file) => file && Object.fromEntries(Object.keys(expected).map((key) => [key, file[key]]));
  for (const view of ['uncommitted', 'branch']) {
    const result = await git.diff(work, view, f.options);
    assert.deepEqual(pick(result.files.find((file) => file.path === 'vendor/lib')), expected, view);
  }
  assert.equal((await git.status(work, f.options)).changes, 1);
  assert.equal((await git.commit(work, 'With a nested repository', f.options)).result, 'committed');
  assert.equal(f.run(work, 'ls-tree', 'HEAD', 'vendor/lib').trim(), `160000 commit ${nestedHead}\tvendor/lib`);
});

test('unpushed and branch views without an upstream, then with one; detached HEAD', async (t) => {
  const f = fixture(t);
  const { work, seed } = f.clone();
  f.run(work, 'checkout', '-q', '-b', 'feature');
  f.write(work, 'a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\n');
  f.run(work, 'commit', '-q', '-am', 'Add six');
  f.run(work, 'mv', 'bin.dat', 'moved.dat');
  f.run(work, 'commit', '-q', '-m', 'Move "bin" $(file)');
  // main moves on in origin, so merge-base differs from origin/main.
  f.write(seed, 'other.txt', 'other\n');
  f.run(seed, 'add', '-A');
  f.run(seed, 'commit', '-q', '-m', 'Other work on main');
  f.run(seed, 'push', '-q', 'origin', 'main');
  f.run(work, 'fetch', '-q');

  let info = await git.status(work, f.options);
  assert.equal(info.branch, 'feature');
  assert.equal(info.upstream, null);
  assert.deepEqual(info.base, { name: 'origin/main', source: 'origin_head' });

  let unpushed = await git.diff(work, 'unpushed', f.options);
  assert.equal(unpushed.upstream, null);
  assert.deepEqual(unpushed.base, { name: 'origin/main', source: 'origin_head' });
  assert.deepEqual(unpushed.commits.map((commit) => commit.subject), f.run(work, 'log', '--format=%s', 'origin/main..HEAD').trim().split('\n'));
  assert.deepEqual(unpushed.commits.map((commit) => commit.sha), f.run(work, 'log', '--format=%H', 'origin/main..HEAD').trim().split('\n'));
  assert.deepEqual(summary(unpushed.files), parseNumstat(f.run(work, '-c', 'core.quotepath=off', 'diff', '-M', '--numstat', '-z', 'origin/main...HEAD')));
  assert.ok(unpushed.files.some((file) => file.status === 'renamed' && file.path === 'moved.dat' && file.oldPath === 'bin.dat'));

  // Branch: the working tree, untracked included, against merge-base(origin/main, HEAD).
  makeChanges(f, work);
  const indexBefore = indexHash(work);
  const branch = await git.diff(work, 'branch', f.options);
  assert.equal(indexHash(work), indexBefore);
  const mergeBase = f.run(work, 'merge-base', 'origin/main', 'HEAD').trim();
  assert.equal(branch.mergeBase, mergeBase);
  assert.deepEqual(branch.base, { name: 'origin/main', source: 'origin_head' });
  assert.deepEqual(summary(branch.files), byHand(f, work, mergeBase));
  assert.ok(!branch.files.some((file) => file.path === 'other.txt'), 'commits only on the base are not shown');
  // A picked base.
  const picked = await git.diff(work, 'branch', { ...f.options, base: 'main' });
  assert.deepEqual(picked.base, { name: 'main', source: 'picked' });
  await rejectsWith(git.diff(work, 'branch', { ...f.options, base: 'no-such-branch' }), 'base_not_found');
  info = await git.status(work, { ...f.options, base: 'no-such-branch' });
  assert.equal(info.base, null);
  assert.equal(info.baseError.code, 'base_not_found');
  assert.deepEqual(await git.listBranches(work, f.options), { local: ['feature', 'main'], remote: ['origin/main'], truncated: false });

  // Push sets the upstream; afterwards unpushed uses @{upstream}..HEAD.
  f.run(work, 'stash', '-q', '-u');
  const pushed = await git.push(work, f.options);
  assert.equal(pushed.setUpstream, true);
  assert.equal(pushed.remoteBranch, 'feature');
  info = await git.status(work, f.options);
  assert.equal(info.upstream, 'origin/feature');
  assert.equal([info.ahead, info.behind].join(), '0,0');
  unpushed = await git.diff(work, 'unpushed', f.options);
  assert.equal(unpushed.upstream, 'origin/feature');
  assert.deepEqual(unpushed.commits, []);
  assert.deepEqual(unpushed.files, []);
  f.write(work, 'a.txt', 'changed\n');
  f.run(work, 'commit', '-q', '-am', 'After push');
  unpushed = await git.diff(work, 'unpushed', f.options);
  assert.deepEqual(unpushed.commits.map((commit) => commit.subject), ['After push']);
  assert.deepEqual(summary(unpushed.files), parseNumstat(f.run(work, 'diff', '--numstat', '-z', '@{upstream}...HEAD')));
  assert.equal((await git.status(work, f.options)).ahead, 1);
  const again = await git.push(work, f.options);
  assert.equal(again.setUpstream, false);
  assert.equal(f.run(work, 'rev-parse', 'origin/feature').trim(), f.run(work, 'rev-parse', 'HEAD').trim());

  // Detached HEAD: reported, never pushed; unpushed falls back to the base.
  f.run(work, 'checkout', '-q', '--detach', 'HEAD');
  info = await git.status(work, f.options);
  assert.equal(info.detached, true);
  assert.equal(info.branch, null);
  await rejectsWith(git.push(work, f.options), 'detached_head');
  unpushed = await git.diff(work, 'unpushed', f.options);
  assert.equal(unpushed.upstream, null);
  assert.deepEqual(unpushed.commits.map((commit) => commit.subject), f.run(work, 'log', '--format=%s', 'origin/main..HEAD').trim().split('\n'));
  const detachedBranch = await git.diff(work, 'branch', f.options);
  assert.deepEqual(summary(detachedBranch.files), byHand(f, work, f.run(work, 'merge-base', 'origin/main', 'HEAD').trim()));
});

test('commit: everything but ignored files, with the message byte-for-byte', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  makeChanges(f, work);
  const message = 'Fix "quotes" and \'single\' $(rm -rf /) `id` $HOME\n\n# not a comment\n  indented line  \n\n\ttab\n\n';
  const result = await git.commit(work, message, f.options);
  assert.equal(result.result, 'committed');
  const raw = f.run(work, 'cat-file', 'commit', 'HEAD');
  assert.equal(raw.slice(raw.indexOf('\n\n') + 2), message);
  assert.equal(result.commit, f.run(work, 'rev-parse', 'HEAD').trim());
  const tree = f.run(work, '-c', 'core.quotepath=off', 'ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0').filter(Boolean).sort();
  assert.deepEqual(tree, ['.gitignore', 'a.txt', 'bin.dat', 'dir/ünï\ncode.txt', 'image.bin', 'new.txt', 'un "tracked" $(x).txt']);
  assert.equal(f.run(work, 'status', '--porcelain'), '');
  assert.ok(fs.existsSync(join(work, 'ignored.log')));

  // Without a trailing newline, too.
  f.write(work, 'a.txt', 'again\n');
  await git.commit(work, 'no newline', f.options);
  const second = f.run(work, 'cat-file', 'commit', 'HEAD');
  assert.equal(second.slice(second.indexOf('\n\n') + 2), 'no newline');

  assert.deepEqual(await git.commit(work, 'nothing here', f.options), { result: 'nothing_to_commit' });
  f.write(work, 'ignored.log', 'changed but ignored\n');
  assert.deepEqual(await git.commit(work, 'still nothing', f.options), { result: 'nothing_to_commit' });
  await rejectsWith(git.commit(work, '', f.options), 'empty_message');
  await rejectsWith(git.commit(work, ' \n\t\n', f.options), 'empty_message');
  await rejectsWith(git.commit(work, undefined, f.options), 'empty_message');
  await rejectsWith(git.commit(work, 'a\0b', f.options), 'invalid_message');
});

test('commit without an identity reports it in one line', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  fs.writeFileSync(f.env.GIT_CONFIG_GLOBAL, '[user]\n\tuseConfigOnly = true\n');
  f.write(work, 'a.txt', 'x\n');
  await rejectsWith(git.commit(work, 'message', { env: { ...f.env, EMAIL: '' } }), 'identity_missing');
});

test('push: rejected when the remote moved on, and never forced', async (t) => {
  const f = fixture(t);
  const { work, seed, origin } = f.clone();
  f.write(seed, 'a.txt', 'from seed\n');
  f.run(seed, 'commit', '-q', '-am', 'Seed moves main');
  f.run(seed, 'push', '-q', 'origin', 'main');
  const remoteHead = f.run(origin, 'rev-parse', 'main').trim();
  f.write(work, 'a.txt', 'from work\n');
  await git.commit(work, 'Work on main', f.options);
  await rejectsWith(git.push(work, f.options), 'rejected');
  assert.equal(f.run(origin, 'rev-parse', 'main').trim(), remoteHead);
  // A refspec with "+" in the remote's config does not force either.
  f.run(work, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*');
  await rejectsWith(git.push(work, f.options), 'rejected');
  assert.equal(f.run(origin, 'rev-parse', 'main').trim(), remoteHead);
});

test('push: no remote', async (t) => {
  const f = fixture(t);
  const work = join(f.root, 'alone');
  f.run(f.root, 'init', '-q', work);
  f.write(work, 'a.txt', 'x\n');
  await git.commit(work, 'Only commit', f.options);
  await rejectsWith(git.push(work, f.options), 'no_remote');
  assert.equal((await git.status(work, f.options)).hasOrigin, false);
});

test('push: an https remote that asks for a password fails at once as auth_needed', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"', 'Content-Type': 'text/plain' });
    response.end('Unauthorized');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  f.run(work, 'remote', 'set-url', 'origin', `http://127.0.0.1:${server.address().port}/repo.git`);
  f.write(work, 'a.txt', 'x\n');
  await git.commit(work, 'Needs auth', f.options);
  const started = Date.now();
  // Even with an askpass program configured or in the environment, nothing prompts.
  const askpass = join(f.root, 'askpass.sh');
  fs.writeFileSync(askpass, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
  f.run(work, 'config', 'core.askPass', askpass);
  await rejectsWith(git.push(work, { env: { ...f.env, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, DISPLAY: ':0' } }), 'auth_needed');
  assert.ok(Date.now() - started < 10_000, 'push returned promptly');
  assert.ok(requests > 0, 'git reached the server');
});

test('push over ssh: BatchMode unless the user set their own ssh command, and no terminal to prompt on', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  const bin = join(f.root, 'bin');
  fs.mkdirSync(bin);
  const log = join(f.root, 'ssh-args.log');
  // A stand-in ssh that records its arguments, then tries to prompt on the terminal like ssh does.
  const fakeSsh = `#!/bin/sh\necho "$0 $*" >> '${log}'\nif ( exec 3</dev/tty ) 2>/dev/null; then echo HAD_TTY >> '${log}'; sleep 60; fi\necho "Permission denied (publickey,password)." >&2\nexit 255\n`;
  fs.writeFileSync(join(bin, 'ssh'), fakeSsh, { mode: 0o755 });
  fs.writeFileSync(join(bin, 'my-ssh'), fakeSsh, { mode: 0o755 });
  f.run(work, 'remote', 'set-url', 'origin', 'ssh://git@example.invalid/repo.git');
  f.write(work, 'a.txt', 'x\n');
  await git.commit(work, 'Over ssh', f.options);
  const env = { ...f.env, PATH: `${bin}:${process.env.PATH}` };

  await rejectsWith(git.push(work, { env }), 'auth_needed');
  let calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /\/ssh .*BatchMode=yes/u);
  assert.doesNotMatch(calls, /HAD_TTY/u);

  fs.rmSync(log);
  await rejectsWith(git.push(work, { env: { ...env, GIT_SSH_COMMAND: join(bin, 'my-ssh') } }), 'auth_needed');
  calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /my-ssh /u);
  assert.doesNotMatch(calls, /BatchMode/u);
  assert.doesNotMatch(calls, /HAD_TTY/u);

  fs.rmSync(log);
  f.run(work, 'config', 'core.sshCommand', join(bin, 'my-ssh'));
  await rejectsWith(git.push(work, { env }), 'auth_needed');
  calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /my-ssh /u);
  assert.doesNotMatch(calls, /BatchMode/u);
});

test('an unreachable remote is its own error', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  f.run(work, 'remote', 'set-url', 'origin', join(f.root, 'gone.git'));
  f.write(work, 'a.txt', 'x\n');
  await git.commit(work, 'Nowhere', f.options);
  await rejectsWith(git.push(work, f.options), 'unreachable');
});

test('branch names that could be options or ranges are rejected before git runs', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  const bin = join(f.root, 'bin');
  fs.mkdirSync(bin);
  const marker = join(f.root, 'git-ran');
  fs.writeFileSync(join(bin, 'git'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  const fakeGit = { env: { ...f.env, PATH: `${bin}:${process.env.PATH}` } };
  for (const name of ['--upload-pack=x', 'a..b', '-b', '@{-1}', 'main^', 'a b', 'x:y', '', 'refs/heads/../x', 'a\nb', 42]) {
    if (name === '') continue; // empty means "default base"
    await rejectsWith(git.diff(work, 'branch', { ...fakeGit, base: name }), 'invalid_branch');
    await rejectsWith(git.diff(work, 'unpushed', { ...fakeGit, base: name }), 'invalid_branch');
    await rejectsWith(git.status(work, { ...fakeGit, base: name }), 'invalid_branch');
    assert.throws(() => git.checkBranchName(name), { code: 'invalid_branch' });
  }
  assert.equal(fs.existsSync(marker), false, 'git never ran');
  // Names that pass the quick check still go through git check-ref-format.
  await rejectsWith(git.diff(work, 'branch', { ...f.options, base: 'a.lock' }), 'invalid_branch');
  await rejectsWith(git.diff(work, 'branch', { ...f.options, base: 'bad/' }), 'invalid_branch');
  assert.equal(git.checkBranchName('feature/x-1'), 'feature/x-1');
  assert.deepEqual((await git.diff(work, 'branch', { ...f.options, base: 'origin/main' })).base, { name: 'origin/main', source: 'picked' });
});

test('base order: origin/HEAD, then main, then master', async (t) => {
  const f = fixture(t);
  const work = join(f.root, 'repo');
  f.run(f.root, 'init', '-q', '-b', 'trunk', work);
  f.write(work, 'a.txt', 'x\n');
  f.run(work, 'add', '-A');
  f.run(work, 'commit', '-q', '-m', 'one');
  assert.equal((await git.status(work, f.options)).base, null);
  f.run(work, 'branch', 'master');
  assert.deepEqual((await git.status(work, f.options)).base, { name: 'master', source: 'master' });
  f.run(work, 'branch', 'main');
  assert.deepEqual((await git.status(work, f.options)).base, { name: 'main', source: 'main' });
  f.run(work, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  f.run(work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.deepEqual((await git.status(work, f.options)).base, { name: 'origin/trunk', source: 'origin_head' });
});

test('large diffs are cut at 5,000 lines per file and 4 MiB per response, with notes', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  f.write(work, 'big.txt', Array.from({ length: 6000 }, (_, index) => `line ${index}`).join('\n') + '\n');
  let result = await git.diff(work, 'uncommitted', f.options);
  const big = result.files.find((file) => file.path === 'big.txt');
  assert.equal(big.additions, 6000);
  assert.equal(big.truncated, true);
  assert.equal(big.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0), 5000);
  assert.equal(result.truncated, true);
  assert.match(result.notes.join(' '), /5,000/u);

  fs.rmSync(join(work, 'big.txt'));
  const wide = 'x'.repeat(900);
  for (let file = 0; file < 12; file++) {
    f.write(work, `wide-${file}.txt`, Array.from({ length: 4000 }, (_, index) => `${index} ${wide}`).join('\n') + '\n');
  }
  result = await git.diff(work, 'uncommitted', f.options);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= git.RESPONSE_LIMIT);
  assert.equal(result.files.length, 12, 'every file is still listed');
  assert.ok(result.files.some((file) => file.omitted));
  assert.match(result.notes.join(' '), /4 MiB/u);
});

test('every git call times out, and the timeout stops the whole process group', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  const pidFile = join(f.root, 'hook.pid');
  fs.writeFileSync(join(work, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nwait\n`, { mode: 0o755 });
  f.write(work, 'a.txt', 'x\n');
  const started = Date.now();
  await rejectsWith(git.commit(work, 'slow', { ...f.options, timeoutMs: 1000 }), 'timeout');
  assert.ok(Date.now() - started < 5000);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the hook\'s child was killed too');
});

test('the environment is non-interactive and ignores redirections', () => {
  const env = git.gitEnvironment({ PATH: '/bin', GIT_ASKPASS: 'x', SSH_ASKPASS: 'y', GIT_DIR: '/elsewhere', GIT_INDEX_FILE: '/i', GIT_EXTERNAL_DIFF: 'evil', GIT_TRACE: '1', GIT_TRACE_CURL: '/tmp/t', GIT_SSH_COMMAND: 'mine' });
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  for (const key of ['GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_EXTERNAL_DIFF', 'GIT_TRACE', 'GIT_TRACE_CURL']) assert.equal(env[key], undefined, key);
  assert.equal(env.GIT_SSH_COMMAND, 'mine');
  assert.equal(env.PATH, '/bin');
  assert.equal(git.shortError('hint: a\nfatal: something broke\nmore detail\n'), 'something broke');
  assert.equal(git.shortError('fatal: ' + 'x'.repeat(500)).length, 200);
});

test('external diff programs and textconv from the user config never run', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  const marker = join(f.root, 'external-ran');
  const program = join(f.root, 'external.sh');
  fs.writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  fs.appendFileSync(f.env.GIT_CONFIG_GLOBAL, `[diff]\n\texternal = ${program}\n\tnoprefix = true\n\trelative = true\n\tcontext = 0\n[diff "conv"]\n\ttextconv = ${program}\n[color]\n\tui = always\n[core]\n\tpager = ${program}\n`);
  f.write(work, '.gitattributes', '*.txt diff=conv\n');
  f.write(work, 'a.txt', 'one\nTWO\nthree\nfour\nfive\n');
  fs.mkdirSync(join(work, 'sub'));
  f.write(work, 'sub/x.md', 'x\n');
  const sub = await git.diff(join(work, 'sub'), 'uncommitted', f.options);
  assert.deepEqual(sub.files.map((file) => file.path).sort(), ['.gitattributes', 'a.txt', 'sub/x.md']);
  const edit = sub.files.find((file) => file.path === 'a.txt');
  assert.equal(edit.hunks[0].lines.length, 6, 'three lines of context, not the configured zero');
  await git.commit(work, 'With hostile config', f.options);
  await git.diff(work, 'unpushed', f.options);
  assert.equal(fs.existsSync(marker), false);
});

test('push: a branch whose upstream has another name is refused, never pushed', async (t) => {
  const f = fixture(t);
  const { work, origin } = f.clone();
  const remoteHead = f.run(origin, 'rev-parse', 'main').trim();
  f.run(work, 'checkout', '-q', '-b', 'my-feature', 'origin/main');
  f.write(work, 'a.txt', 'feature work\n');
  await git.commit(work, 'WIP feature', f.options);
  const info = await git.status(work, f.options);
  assert.equal(info.upstream, 'origin/main');
  assert.equal(info.pushBlocked, 'This branch tracks origin/main, a branch with another name. Push it from a terminal.');
  await rejectsWith(git.push(work, f.options), 'upstream_mismatch');
  assert.equal(f.run(origin, 'rev-parse', 'main').trim(), remoteHead);
  assert.equal(f.run(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads').trim(), 'refs/heads/main');
  // A branch tracking its namesake can push.
  f.run(work, 'checkout', '-q', 'main');
  assert.equal((await git.status(work, f.options)).pushBlocked, null);
});

test('a line with a carriage return before "diff --git" does not split the file', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  f.write(work, 'a.txt', 'one\nx\rdiff --git a/b.txt b/b.txt\n@@ -1 +1 @@\n-real b\n+INJECTED\ny diff --git a/c c\nlast\n');
  const result = await git.diff(work, 'uncommitted', f.options);
  const [file] = result.files;
  assert.equal(result.files.length, 1);
  const added = file.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.type === 'add').map((line) => line.text);
  assert.deepEqual(added, ['x\rdiff --git a/b.txt b/b.txt', '@@ -1 +1 @@', '-real b', '+INJECTED', 'y diff --git a/c c', 'last']);
  assert.equal(file.additions, 6);
});

test("a repository at the home folder (a dotfiles repo) is not used: its untracked files are never listed, diffed or committed", async (t) => {
  const f = fixture(t);
  f.run(f.home, 'init', '-q');
  f.write(f.home, '.bashrc', 'export PATH\n');
  f.run(f.home, 'add', '.bashrc');
  f.run(f.home, 'commit', '-q', '-m', 'dotfiles');
  f.write(f.home, '.netrc', 'machine example.com password secret-in-home\n');
  const project = join(f.home, 'projects', 'app');
  fs.mkdirSync(project, { recursive: true });
  f.write(project, 'notes.txt', 'hello\n');
  for (const folder of [project, f.home]) {
    assert.deepEqual(await git.status(folder, f.options), { repo: false, homeRepo: true });
    await rejectsWith(git.diff(folder, 'uncommitted', f.options), 'home_repo');
    await rejectsWith(git.listBranches(folder, f.options), 'home_repo');
    await rejectsWith(git.commit(folder, 'message', f.options), 'home_repo');
    await rejectsWith(git.push(folder, f.options), 'home_repo');
  }
  assert.equal(f.run(f.home, 'status', '--porcelain', '--untracked-files=all').includes('.netrc'), true);
  assert.equal(f.run(f.home, 'log', '--oneline').trim().split('\n').length, 1, 'nothing was committed');
  // A repository of its own inside the home folder is used as before.
  f.run(project, 'init', '-q');
  assert.equal((await git.status(project, f.options)).repo, true);
});

test('status.showUntrackedFiles=no in a repository keeps its untracked files out of the status and the diffs', async (t) => {
  const f = fixture(t);
  const { work } = f.clone();
  f.run(work, 'config', 'status.showUntrackedFiles', 'no');
  f.write(work, 'secret.env', 'TOKEN=abc\n');
  f.write(work, 'a.txt', 'changed\n');
  assert.equal((await git.status(work, f.options)).changes, 1);
  for (const view of ['uncommitted', 'branch']) {
    const result = await git.diff(work, view, f.options);
    assert.deepEqual(result.files.map((file) => file.path), ['a.txt'], view);
  }
  // The commit takes what was shown: the change, not the hidden file.
  assert.equal((await git.commit(work, 'Change a\n', f.options)).result, 'committed');
  assert.equal(f.run(work, 'show', '--name-only', '--format=', 'HEAD').trim(), 'a.txt');
  assert.equal(f.run(work, 'ls-files', 'secret.env').trim(), '');
});
