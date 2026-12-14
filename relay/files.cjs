// The relay's folder, socket and log. Everything lives in ~/.railyard/relay, which must be
// owned by this user and closed to group and others.
const fs = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

const LOG_MAX_BYTES = Number(process.env.RAILYARD_RELAY_LOG_MAX_BYTES) || 5 * 1024 * 1024;

function relayPaths(home = homedir()) {
  const dir = join(home, '.railyard', 'relay');
  return { home, dir, socket: join(dir, 'relay.sock'), lock: join(dir, 'relay.pid'), log: join(dir, 'relay.log'), sessions: join(dir, 'sessions') };
}

class InsecureFolderError extends Error {}

// Creates the folder with mode 0700 if it is missing, then refuses one that another user
// owns, that is a symbolic link, or that group or others can access.
function secureFolder(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory()) throw new InsecureFolderError(`${dir} is not a folder.`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new InsecureFolderError(`${dir} is owned by another user.`);
  if ((info.mode & 0o077) !== 0) throw new InsecureFolderError(`${dir} can be accessed by other users. Run "chmod 700 ${dir}" and retry.`);
}

// Lifecycle notes only. Prompts, replies and tool output are never written here.
function createLogger(path, maxBytes = LOG_MAX_BYTES) {
  return (message) => {
    try {
      try { if (fs.statSync(path).size > maxBytes) fs.renameSync(path, `${path}.1`); } catch {}
      fs.appendFileSync(path, `${new Date().toISOString()} [${process.pid}] ${message}\n`, { mode: 0o600 });
    } catch {}
  };
}

// The daemon's stdout and stderr are relay.log as it was when the daemon started. After any
// relay process rotates the log, point them at the new relay.log so output never keeps going
// to relay.log.1. POSIX open() returns the lowest free descriptor, so closing 1 and opening
// gives 1 back; if something else took it meanwhile, the new descriptor is closed again and
// the next call retries. Descriptors that are not the rotated log are left alone.
function followLog(path) {
  let target;
  try { target = fs.statSync(path); } catch { return; }
  for (const fd of [1, 2]) {
    let current = null;
    try { current = fs.fstatSync(fd); } catch {}
    if (current) {
      if (!current.isFile() || (current.ino === target.ino && current.dev === target.dev)) continue;
      let rotated;
      try { rotated = fs.statSync(`${path}.1`); } catch { continue; }
      if (current.ino !== rotated.ino || current.dev !== rotated.dev) continue;
      try { fs.closeSync(fd); } catch { continue; }
    }
    try {
      const opened = fs.openSync(path, 'a', 0o600);
      if (opened !== fd) fs.closeSync(opened);
    } catch {}
  }
}

module.exports = { followLog, relayPaths, secureFolder, createLogger, InsecureFolderError, LOG_MAX_BYTES };
