// R4 real-SSH checks with Railyard's own SshHost, against hosts started by host.sh.
//   node tests/real-ssh/install-check.cjs <config folder> <host> [<linger host config folder> <linger host>]
// Uses RAILYARD_SSH_CONFIG-style -F configs only; ~/.ssh is never read or changed.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { SshHost } = require('../../electron/ssh-host.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [configDir, alias, lingerDir, lingerAlias] = process.argv.slice(2);
const config = join(configDir, 'ssh_config');
const MODEL = 'test/test-model';
const results = {};
const remote = (command) => execFileSync('ssh', ['-F', config, '-o', 'BatchMode=yes', alias, command], { encoding: 'utf8' });
const make = (relay, configFile = config, name = alias) => new SshHost({ id: 'real', alias: name, relay, configFile });

(async () => {
  remote('pkill -f "[r]ailyard-relay"; rm -rf ~/.railyard ~/.pi/agent/sessions/railyard-fake; true');
  const relay = buildRelay();

  // 1. Fresh host: installs and reaches ready with no prompt (BatchMode=yes).
  const first = make(relay);
  const fresh = await first.connect();
  assert.equal(fresh.uploaded, true);
  assert.equal(fresh.runtime.status, 'ready');
  results.fresh = { uploaded: fresh.uploaded, facts: fresh.facts, relay: fresh.hello.relayVersion };
  first.close();

  // 2. Reconnect with the same version: nothing uploaded.
  const again = make(relay);
  results.reconnect = { uploaded: (await again.connect()).uploaded };
  assert.equal(results.reconnect.uploaded, false);
  again.close();

  // 3. A damaged upload (the expected checksum does not match what arrives) is deleted; current stays.
  const damaged = make({ ...buildRelay({ version: '0.0.2-dddddddddddd' }), sha256: 'f'.repeat(64) });
  const damageError = await damaged.connect().then(() => null, (error) => error);
  assert.equal(damageError?.code, 'checksum');
  const current = remote('readlink ~/.railyard/relay/current').trim();
  assert.equal(current, relay.version);
  assert.equal(remote('ls ~/.railyard/relay/0.0.2-dddddddddddd/ | wc -l').trim(), '0');
  results.checksum = { code: damageError.code, currentKept: current };

  // 4. A busy relay of an older version is not stopped by an update.
  remote('pkill -f "[r]ailyard-relay"; true');
  const older = buildRelay({ version: '0.0.1-eeeeeeeeeeee' });
  const installOld = make(older);
  await installOld.connect();
  installOld.close();
  // Restart the old daemon with a long fake-Pi turn (ssh does not forward environment variables).
  remote('kill $(cat ~/.railyard/relay/relay.pid) 2>/dev/null; sleep 0.5; RAILYARD_FAKE_DELAY_MS=8000 setsid -f ~/.railyard/relay/current/railyard-relay daemon </dev/null >/dev/null 2>&1');
  const oldHost = make(older);
  const oldHello = (await oldHost.connect()).hello;
  remote('mkdir -p ~/project');
  await oldHost.request('start_session', { sessionId: 'busy-real', cwd: '~/project', modelId: MODEL, thinkingLevel: 'low' });
  await oldHost.request('prompt', { sessionId: 'busy-real', turnId: 'turn-1', message: 'Busy during update', modelId: MODEL, thinkingLevel: 'low' });
  oldHost.close();
  const updater = make(relay);
  const updated = await updater.connect();
  assert.equal(updated.hello.pid, oldHello.pid);
  assert.equal(updated.hello.relayVersion, older.version);
  assert.equal(remote('readlink ~/.railyard/relay/current').trim(), relay.version);
  results.busyOld = { samePid: updated.hello.pid === oldHello.pid, talkingTo: updated.hello.relayVersion, current: relay.version };
  updater.close();

  // 5. Failures: unknown host key, refused key, unreachable host, and (with a second host) linger.
  const variant = (name, edit) => {
    const file = join(configDir, `ssh_config.${name}`);
    fs.writeFileSync(file, edit(fs.readFileSync(config, 'utf8')));
    return file;
  };
  const emptyKnown = join(configDir, 'known_hosts.empty');
  fs.writeFileSync(emptyKnown, '');
  const otherKey = join(configDir, 'other-key');
  if (!fs.existsSync(otherKey)) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', otherKey]);
  const failures = {
    host_key: variant('hostkey', (text) => text.replace(/UserKnownHostsFile .*/u, `UserKnownHostsFile ${emptyKnown}`)),
    auth: variant('auth', (text) => text.replace(/IdentityFile .*/u, `IdentityFile ${otherKey}`)),
    unreachable: variant('unreachable', (text) => text.replace(/HostName .*/u, 'HostName 172.29.0.250').replace(/^Host (.*)$/mu, 'Host $1\n  ConnectTimeout 3')),
  };
  results.failures = {};
  for (const [code, file] of Object.entries(failures)) {
    const error = await make(relay, file).connect().then(() => null, (failure) => failure);
    assert.equal(error?.code, code, `${code}: ${error?.message}`);
    results.failures[code] = error.message;
  }
  if (lingerDir) {
    const error = await make(relay, join(lingerDir, 'ssh_config'), lingerAlias).connect().then(() => null, (failure) => failure);
    assert.equal(error?.code, 'linger', error?.message);
    results.failures.linger = error.message;
  }
  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
})().catch((error) => { console.error(error); console.log(JSON.stringify(results, null, 2)); process.exit(1); });
