// Run by npm after `npm ci` / `npm install` (the "postinstall" script). node-pty 1.1.0 ships its
// macOS spawn-helper in prebuilds/<platform>/ without the executable bit (0644), and its own
// install scripts don't change that, so on macOS, where node-pty uses the prebuild, every
// local terminal fails to start ("posix_spawnp failed"). This makes each prebuilt spawn-helper
// 0755; nothing happens when node-pty or its prebuilds aren't there. The packaged app is not
// affected: `npm run package` rebuilds node-pty.
// Usage: node scripts/fix-spawn-helper.cjs [project folder] (default: this repository)
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const prebuilds = path.join(root, 'node_modules', 'node-pty', 'prebuilds');
let platforms = [];
try { platforms = fs.readdirSync(prebuilds); } catch {}
for (const platform of platforms) {
  const helper = path.join(prebuilds, platform, 'spawn-helper');
  try {
    if (fs.statSync(helper).isFile()) fs.chmodSync(helper, 0o755);
  } catch {}
}
