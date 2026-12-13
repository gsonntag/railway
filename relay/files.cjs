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

module.exports = { relayPaths, secureFolder, createLogger, InsecureFolderError, LOG_MAX_BYTES };
