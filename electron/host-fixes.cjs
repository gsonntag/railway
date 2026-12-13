// One-click fixes (docs/host-setup-plan.md, H4): trusting an unknown host key and keeping a
// host's processes running after logout. Nothing here runs on its own: each is started by a
// click in the host's checklist.
//
// Host keys. ssh's own output says whether a host's key is unknown or CHANGED. Only an
// unknown key can be trusted here: Railyard fetches it with ssh-keyscan (host and port from
// `ssh -G`) and shows its SHA256 fingerprints. On accept it connects once with
// StrictHostKeyChecking=yes and a private, temporary known_hosts file holding exactly the keys
// it showed, so ssh refuses any other key, and ssh never writes a known_hosts file of the
// user's. Only after that connection verified one of the shown keys does Railyard append that
// one key's line itself to the known_hosts file ssh is configured to use (ssh -G's first
// UserKnownHostsFile), hashed when HashKnownHosts is on. A key the host presents on any other
// connection is never written. A changed key is never accepted by Railyard: the window shows a
// warning and the ssh-keygen -R command.
const { createHash, createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { dirname, isAbsolute, join } = require('node:path');

const KEY_TYPES = new Set(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa',
  'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']);
const KEY_NAMES = { 'ssh-ed25519': 'ED25519', 'ecdsa-sha2-nistp256': 'ECDSA', 'ecdsa-sha2-nistp384': 'ECDSA', 'ecdsa-sha2-nistp521': 'ECDSA', 'ssh-rsa': 'RSA',
  'sk-ssh-ed25519@openssh.com': 'ED25519-SK', 'sk-ecdsa-sha2-nistp256@openssh.com': 'ECDSA-SK' };
// A host name or IP address as `ssh -G` prints it. ssh-keyscan gets it after "--".
const HOSTNAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,252}$/u;
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/u;
// The name the check's temporary known_hosts file lists the shown keys under.
const CHECK_ALIAS = 'railyard-host-key-check';
const SCAN_TIMEOUT_S = 10;
const MAX_KEYS = 8;

// The SHA256 fingerprint of a public key blob, as `ssh-keygen -lf` prints it.
function fingerprint(blob) {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '')}`;
}

// A public key from a known_hosts or ssh-keyscan line, checked: a known type, base64 whose
// blob starts with that same type. Returns { type, key, blob } or null.
function parseKey(type, key) {
  if (!KEY_TYPES.has(type) || typeof key !== 'string' || key.length > 16_384 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(key)) return null;
  const blob = Buffer.from(key, 'base64');
  if (blob.length < 4) return null;
  const length = blob.readUInt32BE(0);
  if (length !== Buffer.byteLength(type) || blob.subarray(4, 4 + length).toString('latin1') !== type || blob.length <= 4 + length) return null;
  return { type, key, blob };
}

// ssh-keyscan's output: "<host> <type> <base64>" lines, comments start with "#". Returns the
// distinct valid keys, each with its fingerprint.
function parseKeyscan(text) {
  const keys = [];
  for (const line of String(text).split('\n')) {
    const fields = line.trim().split(/\s+/u);
    if (!line.trim() || line.trim().startsWith('#') || fields.length < 3) continue;
    const parsed = parseKey(fields[1], fields[2]);
    if (!parsed || keys.some((key) => key.key === parsed.key)) continue;
    keys.push({ type: parsed.type, name: KEY_NAMES[parsed.type], key: parsed.key, fingerprint: fingerprint(parsed.blob) });
    if (keys.length >= MAX_KEYS) break;
  }
  // ED25519 first: the key ssh prefers, and the one users usually compare.
  const order = [...KEY_TYPES];
  return keys.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
}

// `ssh -G <alias>`'s output: the configuration ssh would use for that alias.
function parseSshConfig(text) {
  const values = {};
  for (const line of String(text).split('\n')) {
    const match = /^([a-z0-9]{1,40}) (.{1,4096})$/u.exec(line.trim());
    if (match && !(match[1] in values)) values[match[1]] = match[2];
  }
  const port = Number(values.port ?? 22);
  const files = (value) => (value ?? '').split(/\s+/u).filter(Boolean);
  return {
    hostname: values.hostname ?? '',
    port: Number.isInteger(port) && port > 0 && port < 65_536 ? port : null,
    hostKeyAlias: values.hostkeyalias && values.hostkeyalias !== 'none' ? values.hostkeyalias : null,
    knownHostsFiles: files(values.userknownhostsfile),
    hashKnownHosts: values.hashknownhosts === 'yes',
    proxy: Boolean((values.proxyjump && values.proxyjump !== 'none') || (values.proxycommand && values.proxycommand !== 'none')),
  };
}

// The name ssh looks the host up by in known_hosts.
function knownHostsName(config) {
  if (config.hostKeyAlias) return config.hostKeyAlias;
  return config.port === 22 ? config.hostname : `[${config.hostname}]:${config.port}`;
}

// What ssh's error output says about the host key: 'changed', 'unknown' or null.
function hostKeyProblem(stderr) {
  const text = String(stderr);
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .{1,300} has changed|Offending \S+ key in|POSSIBLE DNS SPOOFING/iu.test(text)) return 'changed';
  if (/Host key verification failed|No (?:ED25519|RSA|ECDSA|DSA)?[- ]?(?:SK )?host key is known/iu.test(text)) return 'unknown';
  return null;
}

// The fingerprint of the key the host sent, from `ssh -v`'s "Server host key:" line.
function serverKeyFingerprint(stderr) {
  const match = /Server host key: (\S{1,60}) (SHA256:[A-Za-z0-9+/]{43})\b/u.exec(String(stderr));
  return match ? { type: match[1], fingerprint: match[2] } : null;
}

// What the assisted command that removes a changed key needs, from ssh -G: the name ssh looks
// the host up by and the known_hosts file ssh uses (null for ~/.ssh/known_hosts, ssh-keygen's
// default). Railyard only shows and opens the command; the user runs it.
function removeKeyValues(config, home = os.homedir()) {
  let file = config.knownHostsFiles[0] ?? '~/.ssh/known_hosts';
  if (file.startsWith('~/')) file = join(home, file.slice(2));
  return { knownHostsName: knownHostsName(config), knownHostsFile: file === join(home, '.ssh', 'known_hosts') ? null : file };
}

// The command line for it, as shown, or null when a value is not valid.
function removeKeyCommand(config, home = os.homedir()) {
  try { return require('./host-assist.cjs').assistedCommand('remove_host_key', removeKeyValues(config, home)).display; } catch { return null; }
}

// The known_hosts file ssh writes new keys to: ssh -G's first UserKnownHostsFile (ssh -G has
// already expanded ~ and %-tokens; an older ssh's leading ~/ is the user's home folder, as ssh
// expands it). null when there is none Railyard can write ("none", a relative path).
function userKnownHostsFile(config, home = os.userInfo().homedir) {
  let file = config.knownHostsFiles[0];
  if (!file || file === 'none') return null;
  if (file.startsWith('~/')) file = join(home, file.slice(2));
  return isAbsolute(file) && !/[\0\n\r]/u.test(file) ? file : null;
}

// One known_hosts line for `name` and a checked key ({ type, key }), as ssh writes it: the
// name as is, or hashed (|1|<salt>|<HMAC-SHA1 of the name keyed with the salt>, both base64)
// when HashKnownHosts is on.
function knownHostsLine(name, { type, key }, hash = false, salt = randomBytes(20)) {
  if (!parseKey(type, key)) throw new Error('Invalid host key.');
  const field = hash ? `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update(name).digest('base64')}` : name;
  return `${field} ${type} ${key}\n`;
}

// Appends `line` to the known_hosts file in one write (O_APPEND), after a newline if the file
// doesn't end with one. A missing folder is created owner-only and a missing file 0600; an
// existing file keeps its mode. Refuses anything but a regular file (following a link, as ssh does).
function appendKnownHost(file, line) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOCTTY ?? 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('The known_hosts file is not a regular file.');
    let text = line;
    if (stat.size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, stat.size - 1);
      if (last[0] !== 0x0a) text = `\n${line}`;
    }
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

// A private temporary known_hosts file listing `keys` under CHECK_ALIAS, for the check before
// accepting. Returns { file, remove }.
function checkKnownHosts(keys) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'railyard-host-key-'));
  const file = join(dir, 'known_hosts');
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  if (/\s|"/u.test(file)) { remove(); throw new Error('The temporary folder path has spaces.'); }
  fs.writeFileSync(file, keys.map(({ type, key }) => `${CHECK_ALIAS} ${type} ${key}\n`).join(''), { mode: 0o600 });
  return { file, remove };
}

// ---- Linger -----------------------------------------------------------------------------
// Sent on stdin to `sh -s`. Asks logind, without a password prompt, to keep the user's
// processes after logout, then reads whether it now does. Prints key=value lines only.
const LINGER_SCRIPT = `
echo "user=$(id -un 2>/dev/null)"
echo "uid=$(id -u 2>/dev/null)"
loginctl --no-ask-password enable-linger </dev/null >/dev/null 2>&1; echo "code=$?"
echo "linger=$(loginctl show-user "$(id -u)" --property=Linger --value 2>/dev/null)"
`;
const USER_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/u;

// The user the assisted sudo command names for a host that refused: the user name when it is a
// plain one, else the user ID. null when neither is valid.
function lingerUser(values) {
  if (USER_PATTERN.test(values.user ?? '')) return values.user;
  if (/^\d{1,10}$/u.test(values.uid ?? '')) return values.uid;
  return null;
}

// The command as H4 showed it on the host itself.
function sudoLingerCommand(values) {
  const user = lingerUser(values);
  return user ? `sudo loginctl enable-linger ${user}` : null;
}

module.exports = {
  fingerprint, parseKey, parseKeyscan, parseSshConfig, knownHostsName, userKnownHostsFile, knownHostsLine, appendKnownHost, hostKeyProblem, serverKeyFingerprint, removeKeyValues, removeKeyCommand, checkKnownHosts,
  LINGER_SCRIPT, sudoLingerCommand, lingerUser, USER_PATTERN, HOSTNAME_PATTERN, FINGERPRINT_PATTERN, CHECK_ALIAS, SCAN_TIMEOUT_S,
};
