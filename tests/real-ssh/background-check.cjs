// R3 real-SSH checks against a throwaway host started by tests/real-ssh/host.sh.
//   node tests/real-ssh/background-check.cjs <config folder> <host name> <scenario>
// Scenarios:
//   close     criterion 1: close SSH mid-turn, wait past the end, reconnect
//   network   criterion 2: the client loses its network during the turn
//   sleep     criterion 2: the client process is suspended (as in sleep) during the turn
//   login     criterion 3 (relay side): report KillUserProcesses/linger, show what happens at logout
// The relay bundle is copied by hand here; R4 adds Railyard's own installer.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { join } = require('node:path');
const { RelayClient } = require('../../relay/client.cjs');
const { writeRelay } = require('../../scripts/build-relay.cjs');

const [configDir, host, scenario] = process.argv.slice(2);
const config = join(configDir, 'ssh_config');
const MODEL = 'test/test-model';
const RELAY = '.railyard/relay/manual/railyard-relay.cjs';
const ENV = 'RAILYARD_FAKE_DELAY_MS=8000 RAILYARD_FAKE_CHUNKS=8 RAILYARD_FAKE_SESSION_FILES=1';
const sshArgs = (extra = []) => ['-F', config, '-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=1', '-o', 'ServerAliveCountMax=3', ...extra, host];
const remote = (command, input) => execFileSync('ssh', [...sshArgs(), command], { input, encoding: 'utf8' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function open() {
  const child = spawn('ssh', [...sshArgs(), `env ${ENV} node ${RELAY} connect`], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const client = new RelayClient(child.stdout, child.stdin);
  const events = [];
  client.on('event', (event) => events.push(event));
  return { child, client, events };
}

async function waitFor(check, timeout = 30_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('Timed out.');
    await sleep(100);
  }
}

async function startTurn(sessionId) {
  const first = open();
  const hello = await first.client.hello();
  await first.client.request('inspect');
  remote('mkdir -p ~/project');
  await first.client.request('start_session', { sessionId, cwd: '~/project', modelId: MODEL, thinkingLevel: 'low' });
  await first.client.request('subscribe', { sessionId, afterSeq: 0 });
  await first.client.request('prompt', { sessionId, turnId: 'turn-1', message: `Real SSH ${scenario}`, modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => first.events.filter((event) => event.event.type === 'text').length >= 2);
  return { first, hello };
}

async function catchUp(sessionId, first) {
  const lastSeen = first.events.at(-1).seq;
  const second = open();
  await second.client.hello();
  const result = await second.client.request('subscribe', { sessionId, afterSeq: lastSeen });
  const seqs = [...first.events, ...second.events].map((event) => event.seq);
  seqs.forEach((seq, index) => assert.equal(seq, index + 1, 'gap-free and no duplicates'));
  assert.equal(result.lastSeq, seqs.at(-1));
  const text = [...first.events, ...second.events].filter((event) => event.event.type === 'text').map((event) => event.event.text).join('');
  assert.equal(text, `Fake Pi completed: Real SSH ${scenario} (turn 1)`);
  assert.equal(result.state, 'idle', 'the turn shows as finished');
  const file = remote(`cat ~/.pi/agent/sessions/railyard-fake/${sessionId}.jsonl`).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(file, [{ role: 'user', content: `Real SSH ${scenario}` }, { role: 'assistant', content: text }]);
  second.child.kill();
  return { replayed: result.replayed, lastSeq: result.lastSeq };
}

(async () => {
  const built = writeRelay(join(configDir, 'relay'));
  remote(`umask 077 && mkdir -p ~/.railyard/relay/manual && cat > ${RELAY}`, built.source);
  const sessionId = `real-${scenario}-${Date.now()}`;
  if (scenario === 'close') {
    const { first, hello } = await startTurn(sessionId);
    first.child.kill(); // Closes the SSH connection mid-turn.
    await sleep(9_000);
    const daemonAlive = remote(`kill -0 ${hello.pid} && echo yes || echo no`).trim();
    console.log(JSON.stringify({ scenario, relay: built.version, host: hello.platform, arch: hello.arch, node: hello.node, daemonAlive, ...(await catchUp(sessionId, first)) }));
  } else if (scenario === 'network' || scenario === 'sleep') {
    const { first, hello } = await startTurn(sessionId);
    const container = process.env.RAILYARD_TEST_CONTAINER || host;
    if (scenario === 'network') execFileSync('docker', ['network', 'disconnect', 'railyard-test-net', container]);
    else process.kill(first.child.pid, 'SIGSTOP');
    await sleep(9_000);
    if (scenario === 'network') {
      if (first.child.exitCode === null && first.child.signalCode === null) await new Promise((resolve) => first.child.once('exit', resolve)); // ssh notices the lost connection.
      execFileSync('docker', ['network', 'connect', '--ip', process.env.RAILYARD_TEST_IP, 'railyard-test-net', container]);
      await waitFor(() => { try { remote('true'); return true; } catch { return false; } });
    } else {
      process.kill(first.child.pid, 'SIGCONT');
      await sleep(500);
      first.child.kill();
    }
    console.log(JSON.stringify({ scenario, host: hello.platform, ...(await catchUp(sessionId, first)) }));
  } else if (scenario === 'login') {
    const { first, hello } = await startTurn(sessionId);
    first.child.kill();
    await sleep(2_000);
    const daemonAlive = remote(`kill -0 ${hello.pid} 2>/dev/null && echo yes || echo no`).trim();
    console.log(JSON.stringify({ scenario, login: hello.login, daemonAliveAfterLogout: daemonAlive }));
  } else throw new Error(`Unknown scenario ${scenario}`);
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
