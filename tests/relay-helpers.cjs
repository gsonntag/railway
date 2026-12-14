// Test helpers for the relay: a temporary home folder with the fake Pi, a freshly built
// relay bundle, and the local test transport (`railyard-relay connect` as a child process,
// no SSH involved).
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { chmod, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { RelayClient } = require('../relay/client.cjs');
const { writeRelay } = require('../scripts/build-relay.cjs');

const fakePiSource = join(__dirname, 'fake-pi.cjs');

async function makeHome(prefix = 'railyard-relay-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const project = join(home, 'project');
  const bin = join(root, 'bin');
  await mkdir(project, { recursive: true });
  await mkdir(bin);
  const pi = join(bin, 'pi');
  await writeFile(pi, await readFile(fakePiSource));
  await chmod(pi, 0o755);
  const bundle = writeRelay(join(root, 'relay-bundle'));
  const script = join(root, 'relay-bundle', 'railyard-relay.cjs');
  const daemons = new Set();
  return {
    root, home, project, pi, bin, bundle, script,
    env: (extra = {}) => ({ PATH: process.env.PATH, HOME: home, RAILYARD_PI_PATH: pi, RAILYARD_FAKE_DELAY_MS: '50', ...extra }),
    // Stops any daemon still running for this home, then deletes the folder.
    async cleanup() {
      const pid = daemonPid(home);
      if (pid) daemons.add(pid);
      for (const id of daemons) try { process.kill(id, 'SIGKILL'); } catch {}
      await rm(root, { recursive: true, force: true });
    },
    track(pid) { if (pid) daemons.add(pid); },
  };
}

function daemonPid(home) {
  try { return Number(fs.readFileSync(join(home, '.railyard', 'relay', 'relay.pid'), 'utf8').trim()) || null; } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// The local test transport: runs `connect` as a child process and speaks the protocol to it.
async function connectLocal(fixture, { env = {}, hello = true, script = fixture.script } = {}) {
  const child = spawn(process.execPath, [script, 'connect'], { env: fixture.env(env), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const client = new RelayClient(child.stdout, child.stdin);
  const events = [];
  client.on('event', (event) => events.push(event));
  const connection = { child, client, events, close: () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGKILL');
  }) };
  if (hello) connection.hello = await client.hello();
  fixture.track(daemonPid(fixture.home));
  return connection;
}

async function waitFor(check, { timeout = 8_000, interval = 20, message = 'Timed out waiting for the condition.' } = {}) {
  const start = Date.now();
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() - start > timeout) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

function readLog(home, sessionId) {
  const raw = fs.readFileSync(join(home, '.railyard', 'relay', 'sessions', sessionId, 'events.jsonl'), 'utf8');
  return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

module.exports = { makeHome, connectLocal, waitFor, daemonPid, alive, readLog };
