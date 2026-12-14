// What the relay can learn about how this machine treats background processes.
const { execFileSync } = require('node:child_process');

// Whether systemd-logind stops this user's processes at logout (KillUserProcesses), and
// whether lingering is enabled for the user. Each is null when it cannot be determined
// (no logind, a container without systemd); both are false on macOS.
function loginPolicy() {
  if (process.platform !== 'linux') return { killUserProcesses: false, linger: false };
  const run = (command, args) => {
    try { return execFileSync(command, args, { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  };
  const kill = run('busctl', ['get-property', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', 'KillUserProcesses']);
  const linger = run('loginctl', ['show-user', String(process.getuid()), '--property=Linger', '--value']);
  return {
    killUserProcesses: kill === 'b true' ? true : kill === 'b false' ? false : null,
    linger: linger === 'yes' ? true : linger === 'no' ? false : null,
  };
}

module.exports = { loginPolicy };
