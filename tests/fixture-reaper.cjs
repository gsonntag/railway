// Run by a fake-ssh fixture's watchdog (tests/ssh-helpers.cjs) after its test process ended
// without cleaning up: ends what the fixture started and removes its folder.
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname } = require('node:path');
const { killFixture } = require('./ssh-helpers.cjs');

const root = process.argv[2];
// Only a fixture folder: <tmpdir>/railyard-ssh-XXXXXX.
if (root && dirname(root) === tmpdir() && /^railyard-ssh-[A-Za-z0-9]{6}$/u.test(basename(root))) {
  killFixture(root);
  fs.rmSync(root, { recursive: true, force: true });
}
