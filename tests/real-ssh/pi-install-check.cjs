// H3 real-SSH check: Pi on a fresh Ubuntu host through Railyard's own setup code (SshHost.connect).
//   node tests/real-ssh/pi-install-check.cjs <config folder> <host>
// The host needs only sshd, curl and an authorized key; Railyard installs Node.js (H2) and Pi
// from the real nodejs.org and npm registry. Uses the -F config in the folder only; this
// computer's ~/.ssh and ~/.pi are never read or changed. Throwaway hosts only: it deletes
// ~/.railyard and ~/.npm-global there.
//   1. Pi 1.0.4 installed with npm in ~/.npm-global: updated in place to the pinned Pi.
//   2. No Pi: Railyard's pinned Pi is installed in ~/.railyard/pi and the setup reaches the Pi
//      sign-in step (a fresh Pi has no sign-in, so it stops there).
// In both, ~/.pi is hashed before the setup and again the moment the Pi step is done, before
// the relay first runs Pi (Pi itself creates auth.json and models-store.json on its first
// run, as it does for any user), and ~/.npm must not appear.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { SshHost } = require('../../electron/ssh-host.cjs');
const { PI_RELEASE } = require('../../electron/host-pi.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [configDir, alias] = process.argv.slice(2);
const config = join(configDir, 'ssh_config');
const remote = (command) => execFileSync('ssh', ['-F', config, '-o', 'BatchMode=yes', alias, command], { encoding: 'utf8', timeout: 15 * 60_000 });
const piHash = () => remote('cd ~/.pi 2>/dev/null && find . -print0 | sort -z | xargs -0 sh -c \'for f; do if [ -f "$f" ]; then printf "%s %s\\n" "$f" "$(sha256sum < "$f" | cut -c1-64)"; else printf "%s dir\\n" "$f"; fi; done\' sh | sha256sum || echo none').trim();
const results = {};

async function setup(relay) {
  const ssh = new SshHost({ id: 'real', alias, relay, configFile: config });
  const reports = [];
  let afterPiStep = null;
  ssh.on('setup', (steps) => {
    reports.push(steps);
    if (afterPiStep === null && steps.find((step) => step.id === 'pi').status === 'ok') afterPiStep = piHash();
  });
  const started = Date.now();
  const error = await ssh.connect().then(() => null, (failure) => failure);
  ssh.close();
  const steps = reports.at(-1);
  return { ssh, error, steps, afterPiStep, seconds: Math.round((Date.now() - started) / 1000), pi: steps.find((step) => step.id === 'pi') };
}

// The setup gets as far as the Pi sign-in step: every step before it passed.
function reachedSignIn(run) {
  const index = run.steps.findIndex((step) => step.id === 'pi_signin');
  assert.ok(run.steps.slice(0, index).every((step) => step.status === 'ok'), JSON.stringify(run.steps.map((step) => [step.id, step.status, step.message])));
  assert.notEqual(run.steps[index].status, 'pending');
  return { status: run.steps[index].status, code: run.error?.code ?? null };
}

(async () => {
  const resetPi = 'rm -rf ~/.pi ~/.npm; mkdir -p ~/.pi/agent && echo \'{"defaultThinkingLevel":"low"}\' > ~/.pi/agent/settings.json';
  remote(`pkill -f "[r]ailyard-relay"; rm -rf ~/.railyard/pi ~/.railyard/relay ~/.npm-global; ${resetPi}; true`);
  const relay = buildRelay();

  // 1. An old Pi installed with npm into a prefix the user owns (on Railyard's extra PATH).
  remote('PATH=$HOME/.railyard/node/v22.24.0/bin:$PATH npm install -g --prefix ~/.npm-global --cache /tmp/harness-npm-cache --ignore-scripts --no-fund --no-audit --loglevel=error @earendil-works/pi-coding-agent@1.0.4 >/dev/null 2>&1 || { [ -d ~/.railyard/node ] || echo "run once without step 1 so Railyard installs Node.js"; exit 1; }');
  assert.equal(remote('PATH=$HOME/.railyard/node/v22.24.0/bin:$PATH ~/.npm-global/bin/pi --version').trim(), '1.0.4');
  remote('rm -rf /tmp/harness-npm-cache');
  let before = piHash();
  const update = await setup(relay);
  results.update = { note: update.pi.note, seconds: update.seconds, signIn: reachedSignIn(update), piUnchangedBySetup: update.afterPiStep === before, piFilesAfterPiRan: remote('ls -A ~/.pi/agent | tr "\\n" " "').trim(), npmCache: remote('[ -e ~/.npm ] && echo present || echo absent').trim() };
  assert.equal(results.update.piUnchangedBySetup, true);
  assert.equal(results.update.npmCache, 'absent');
  assert.equal(update.pi.note, `Updated Pi on ${alias} from 1.0.4 to ${PI_RELEASE.version}.`);
  results.update.version = remote(`PATH=$HOME/.railyard/node/v22.24.0/bin:$PATH ~/.npm-global/bin/pi --version`).trim();
  assert.equal(results.update.version, PI_RELEASE.version);

  // 2. No Pi: Railyard's own.
  remote(`pkill -f "[r]ailyard-relay"; rm -rf ~/.npm-global; ${resetPi}; true`);
  before = piHash();
  const install = await setup(relay);
  results.install = { note: install.pi.note, seconds: install.seconds, signIn: reachedSignIn(install), piUnchangedBySetup: install.afterPiStep === before, message: install.error?.message };
  assert.equal(results.install.piUnchangedBySetup, true);
  assert.equal(install.pi.note, `Installed Pi ${PI_RELEASE.version} in ~/.railyard/pi.`);
  const bin = `~/.railyard/pi/${PI_RELEASE.version}/node_modules/.bin/pi`;
  results.install.version = remote(`PATH=$HOME/.railyard/node/v22.24.0/bin:$PATH ${bin} --version`).trim();
  results.install.size = remote(`du -sh ~/.railyard/pi/${PI_RELEASE.version} | cut -f1`).trim();
  results.install.leftovers = remote('ls -A ~/.railyard/pi; ls -A ~ | tr "\\n" " "').trim();
  results.install.relayPi = remote('tr "\\0" "\\n" < /proc/$(cat ~/.railyard/relay/relay.pid)/environ | grep -E "^RAILYARD_(PI_PATH|RELAY_NODE)=" || true').trim();
  assert.equal(results.install.version, PI_RELEASE.version);

  // 3. Reconnect: the recorded Pi is used; nothing is installed again.
  const again = await setup(relay);
  results.reconnect = { note: again.pi.note, seconds: again.seconds };
  console.log(JSON.stringify(results, null, 2));
})().catch((error) => {
  console.error(JSON.stringify(results, null, 2));
  console.error(error);
  process.exit(1);
});
