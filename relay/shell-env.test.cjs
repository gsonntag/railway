// Host setup H6, "Pi's environment": the relay reads the user's login shell environment the
// way VS Code Remote does, and falls back to its own when that fails. Runs real shells in a
// temporary HOME; never the real one.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtempSync, rmSync, writeFileSync } = fs;
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { resolveShellEnv, composeEnv, parseDump, SHELL_ENV_SCRIPT } = require('./shell-env.cjs');

const GUARD = 'case $- in\n  *i*) ;;\n  *) return;;\nesac\n';
const which = (name) => ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].map((dir) => join(dir, name)).find((path) => fs.existsSync(path)) ?? null;

function home(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'railyard-shell-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const baseEnv = (dir, extra = {}) => ({ HOME: dir, PATH: '/usr/bin:/bin', LANG: 'C', ...extra });
// A zombie (killed, not yet reaped: in a container without an init) counts as stopped.
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z/u.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};

test('the script is fixed: a marker from the environment around env -0, nothing interpolated', () => {
  assert.equal(SHELL_ENV_SCRIPT, 'printf "%s{" "$RAILYARD_ENV_MARKER"; env -u RAILYARD_ENV_MARKER -0; printf "}%s" "$RAILYARD_ENV_MARKER"');
});

test('parseDump reads only what is between the markers, and skips odd entries', () => {
  const marker = '__RAILYARD_ENV_abc__';
  const dump = Buffer.from(`Welcome!\n__RAILYARD_ENV_not__{RAILYARD_ENV_MARKER=${marker}\n${marker}{A=1\0MULTI=line one\nline two\0bad name=x\0=empty\0EQ=a=b\0}${marker}bye\n`);
  assert.deepEqual(parseDump(dump, marker), { A: '1', MULTI: 'line one\nline two', EQ: 'a=b' });
  assert.equal(parseDump(Buffer.from(`${marker}{A=1\0`), marker), null, 'one marker is not enough');
  assert.equal(parseDump(Buffer.from(`${marker}A=1\0${marker}`), marker), null, 'the bare marker (a startup file printing it) is not a delimiter');
  assert.equal(parseDump(Buffer.from('A=1\0'), marker), null);
});

test('composeEnv: the shell\'s variables, the relay\'s own settings and identity, and both PATHs', () => {
  const base = { HOME: '/home/me', USER: 'me', SHELL: '/bin/bash', PATH: '/relay/node/bin:/usr/bin', LANG: 'C', RAILYARD_PI_PATH: '/x/pi', RAILYARD_RELAY_NODE: '/relay/node/bin/node' };
  const shell = {
    HOME: '/elsewhere', PATH: '/home/me/.nvm/bin:/usr/bin', AZURE_OPENAI_BASE_URL: 'https://example', LANG: 'en_US.UTF-8', PWD: '/home/me', SHLVL: '2', _: '/usr/bin/env',
    SSH_AUTH_SOCK: '/tmp/agent', SSH_CONNECTION: '1 2 3 4', DISPLAY: ':0', TERM: 'xterm', RAILYARD_PI_PATH: '/evil/pi', PI_CODING_AGENT_DIR: '/other/agent', 'BASH_FUNC_x%%': '() { :; }',
  };
  const env = composeEnv(base, shell);
  assert.equal(env.AZURE_OPENAI_BASE_URL, 'https://example');
  assert.equal(env.LANG, 'en_US.UTF-8', 'the shell\'s locale');
  assert.equal(env.HOME, '/home/me');
  assert.equal(env.RAILYARD_PI_PATH, '/x/pi', 'the relay\'s own settings win');
  assert.equal(env.RAILYARD_RELAY_NODE, '/relay/node/bin/node');
  assert.equal(env.PI_CODING_AGENT_DIR, undefined, 'Pi\'s agent folder stays the one Railyard\'s Pi setup copy uses');
  for (const name of ['PWD', 'SHLVL', '_', 'SSH_AUTH_SOCK', 'SSH_CONNECTION', 'DISPLAY', 'TERM', 'BASH_FUNC_x%%']) assert.equal(env[name], undefined, name);
  assert.equal(env.PATH, '/home/me/.nvm/bin:/usr/bin:/relay/node/bin');
  assert.equal(composeEnv({ ...base, PI_CODING_AGENT_DIR: '/mine' }, shell).PI_CODING_AGENT_DIR, '/mine');
});

test('bash: exports below .bashrc\'s "not interactive → return" guard are read, as in a terminal (the dev case)', async (t) => {
  const bash = which('bash');
  if (!bash) return t.skip('no bash');
  const dir = home(t, {
    '.profile': 'if [ -n "$BASH_VERSION" ] && [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi\n',
    '.bashrc': `${GUARD}echo "Hello from .bashrc"\nexport AZURE_OPENAI_BASE_URL=https://bash.example\nexport MULTI='a\nb'\n`,
  });
  const result = await resolveShellEnv({ env: baseEnv(dir), home: dir, shell: bash });
  assert.equal(result.status, 'ok', JSON.stringify(result.reason));
  assert.equal(result.shell, 'bash');
  assert.equal(result.env.AZURE_OPENAI_BASE_URL, 'https://bash.example');
  assert.equal(result.env.MULTI, 'a\nb');
  assert.equal(result.env.RAILYARD_ENV_MARKER, undefined, 'the marker is not in the dump');
});

test('a startup file that prints the marker (echo, env) loses no variable', async (t) => {
  const bash = which('bash');
  if (!bash) return t.skip('no bash');
  const files = (noise) => ({
    '.profile': 'if [ -n "$BASH_VERSION" ] && [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi\n',
    '.bashrc': `${GUARD}${noise}export AZURE_OPENAI_BASE_URL=https://bash.example\n`,
  });
  const quiet = home(t, files(''));
  const noisy = home(t, files('echo "$RAILYARD_ENV_MARKER"\nenv\nprintf "%s" "$RAILYARD_ENV_MARKER"\n'));
  const names = async (dir) => {
    const result = await resolveShellEnv({ env: baseEnv(dir), home: dir, shell: bash });
    assert.equal(result.status, 'ok', JSON.stringify(result.reason));
    return Object.keys(result.env).sort();
  };
  assert.deepEqual(await names(noisy), await names(quiet));
});

test('sh/dash, zsh and fish each give their environment', async (t) => {
  const shells = [
    ['sh', { '.profile': 'export FROM_PROFILE=sh-profile\n' }, 'FROM_PROFILE', 'sh-profile'],
    ['zsh', { '.zshrc': 'export FROM_ZSHRC=zsh-rc\n' }, 'FROM_ZSHRC', 'zsh-rc'],
    ['fish', { '.config/fish/config.fish': 'if status is-interactive\n  set -gx FROM_FISH fish-config\nend\n' }, 'FROM_FISH', 'fish-config'],
  ];
  for (const [name, files, variable, value] of shells) {
    const shell = which(name);
    if (!shell) { t.diagnostic(`${name} is not installed here; not checked`); continue; }
    const dir = home(t, files);
    const result = await resolveShellEnv({ env: baseEnv(dir), home: dir, shell });
    assert.equal(result.status, 'ok', `${name}: ${result.reason}`);
    assert.equal(result.env[variable], value, name);
  }
});

test('a hanging .bashrc times out, and the shell and everything it started are killed', async (t) => {
  const bash = which('bash');
  if (!bash) return t.skip('no bash');
  const dir = home(t, {
    '.profile': '. "$HOME/.bashrc"\n',
    '.bashrc': `${GUARD}echo noise\nsleep 300 &\necho $! > "$HOME/child.pid"\nsleep 300\n`,
  });
  const started = Date.now();
  const result = await resolveShellEnv({ env: baseEnv(dir), home: dir, shell: bash, timeoutMs: 1_000 });
  assert.deepEqual(result, { status: 'fallback', reason: 'timeout', shell: 'bash' });
  assert.ok(Date.now() - started < 5_000);
  const child = Number(fs.readFileSync(join(dir, 'child.pid'), 'utf8'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(child), false, 'the background child was killed with the shell');
});

test('a background child of a finished shell does not hold the result, and is stopped', async (t) => {
  const bash = which('bash');
  if (!bash) return t.skip('no bash');
  const dir = home(t, { '.profile': '. "$HOME/.bashrc"\n', '.bashrc': `${GUARD}sleep 300 &\necho $! > "$HOME/child.pid"\nexport OK=yes\n` });
  const started = Date.now();
  const result = await resolveShellEnv({ env: baseEnv(dir), home: dir, shell: bash, timeoutMs: 5_000 });
  assert.equal(result.status, 'ok');
  assert.equal(result.env.OK, 'yes');
  assert.ok(Date.now() - started < 3_000);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(Number(fs.readFileSync(join(dir, 'child.pid'), 'utf8'))), false);
});

test('failures fall back with a reason: non-zero exit, no markers, no shell', async (t) => {
  const bash = which('bash');
  if (!bash) return t.skip('no bash');
  const failing = home(t, { '.profile': '. "$HOME/.bashrc"\n', '.bashrc': `${GUARD}exit 3\n` });
  assert.deepEqual(await resolveShellEnv({ env: baseEnv(failing), home: failing, shell: bash }), { status: 'fallback', reason: 'exit', shell: 'bash' });
  // A "shell" that ignores its arguments and prints something else.
  const odd = home(t, { 'oddsh': '#!/bin/sh\necho "I am not a shell"\n' });
  fs.chmodSync(join(odd, 'oddsh'), 0o755);
  assert.deepEqual(await resolveShellEnv({ env: baseEnv(odd), home: odd, shell: join(odd, 'oddsh') }), { status: 'fallback', reason: 'no_markers', shell: 'oddsh' });
  assert.deepEqual(await resolveShellEnv({ env: baseEnv(odd), home: odd, shell: null }), { status: 'fallback', reason: 'no_shell', shell: null });
});
