// Assisted fixes (docs/host-setup-plan.md, H5): when a human has to type a secret (a password,
// a passphrase, an account sign-in or sudo), Railyard opens a local terminal tab running the
// exact command, and checks the host again when that command exits.
//
// Each command is an argument array built here from validated values only: a host alias that
// passed validateAlias, a plain user name, a provider ID, and file paths that come from ssh's
// own configuration (ssh -G) or Railyard's. It is started without a shell (node-pty runs the
// program with these arguments), and shown to the user exactly as it will run, quoted the way a
// shell would show it. Commands that run on the host go through `ssh -t <alias> ...`, which
// joins the words for the host's shell, so every word sent there must be a plain one that needs
// no quoting at all.
//
// Railyard never types into these terminals and never reads what is typed or printed there:
// the terminal's output goes only to the window, and Railyard is told only its exit code.
const { isAbsolute } = require('node:path');
const { validateAlias, HostError, SSH_OPTIONS } = require('./ssh-host.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

// The fixes a window can ask for, by ID. Each is one command below.
const ASSIST_FIXES = new Set(['copy_ssh_key', 'add_ssh_key', 'create_ssh_key', 'remove_host_key', 'sudo_linger', 'pi_login', 'install_git']);
// Fixes that change the host's setup: when their command exits, the setup runs again.
const SETUP_FIXES = new Set(['copy_ssh_key', 'add_ssh_key', 'create_ssh_key', 'remove_host_key', 'sudo_linger', 'pi_login']);
// A word a shell shows without quotes. Also the only words sent to the host's shell.
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/u;
// A plain user name (as H4's linger fix shows it), or a user ID.
const USER_OR_ID = /^(?:[A-Za-z_][A-Za-z0-9_.-]{0,31}|\d{1,10})$/u;
const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
// A remote absolute path that the host's shell takes as one word, unchanged.
const REMOTE_PATH = /^\/[A-Za-z0-9_@%+=:,./-]{1,1000}$/u;
// The name ssh looks a host up by in known_hosts: a host name or address, or [host]:port.
const KNOWN_HOSTS_NAME = /^(?:\[[A-Za-z0-9._:-]{1,253}\]:\d{1,5}|[A-Za-z0-9_][A-Za-z0-9._:-]{0,252})$/u;

function validateFix(fix) {
  if (typeof fix !== 'string' || !ASSIST_FIXES.has(fix)) throw new Error('Invalid fix.');
  return fix;
}

// A word as a shell would show it: as is when it needs no quoting, else in single quotes
// ('\'' for a single quote inside).
function shellWord(value) {
  if (PLAIN_WORD.test(value)) return value;
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

// The command line as the user sees it. Typing it into a shell runs the same argument array.
const displayCommand = (file, args) => [file, ...args].map(shellWord).join(' ');

// A local file path from ssh's configuration or Railyard's: absolute, no control characters.
function localPath(value, what) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > 4096 || /[\0-\x1f\x7f]/u.test(value)) throw new Error(`Invalid ${what}.`);
  return value;
}

// A word for the host's shell: refused unless it needs no quoting.
function remoteWord(value, pattern, what) {
  if (typeof value !== 'string' || !pattern.test(value) || !PLAIN_WORD.test(value)) throw new Error(`Invalid ${what}.`);
  return value;
}

// Railyard's own ssh options (no agent, X11 or port forwarding, whatever ~/.ssh/config says),
// minus the two a terminal can't have: -T (no terminal) and BatchMode=yes (no prompts), since a
// human may type a password or passphrase here.
const TERMINAL_SSH_OPTIONS = SSH_OPTIONS.filter((word, index) => word !== '-T' && word !== 'BatchMode=yes' && SSH_OPTIONS[index + 1] !== 'BatchMode=yes');

// `ssh -t <Railyard's options> [-F <config>] <alias> <words...>`: a terminal on the host for a
// command that asks for a secret there (sudo's password, Pi's sign-in).
function onHost({ alias, configFile }, words) {
  return ['-t', ...TERMINAL_SSH_OPTIONS, ...(configFile ? ['-F', localPath(configFile, 'SSH configuration file')] : []), validateAlias(alias), ...words];
}

// The package manager command that installs git on a host, from its OS and the PRETTY_NAME in
// /etc/os-release (the host check's osVersion). null when Railyard doesn't know it.
function installGitWords(os, osVersion) {
  if (os === 'Darwin') return ['xcode-select', '--install'];
  if (os !== 'Linux' || typeof osVersion !== 'string') return null;
  if (/\b(?:Ubuntu|Debian|Linux Mint|Pop!_OS|Raspbian|elementary|Kali|Zorin|Devuan)\b/iu.test(osVersion)) return ['sudo', 'apt-get', 'install', 'git'];
  if (/\bAmazon Linux 2\b(?!\d)/iu.test(osVersion)) return ['sudo', 'yum', 'install', 'git'];
  if (/\b(?:Fedora|Red Hat|RHEL|CentOS|Rocky|AlmaLinux|Alma Linux|Oracle Linux|Amazon Linux)\b/iu.test(osVersion)) return ['sudo', 'dnf', 'install', 'git'];
  if (/\b(?:Arch Linux|Manjaro|EndeavourOS)\b/iu.test(osVersion)) return ['sudo', 'pacman', '-S', 'git'];
  if (/\b(?:openSUSE|SUSE)\b/iu.test(osVersion)) return ['sudo', 'zypper', 'install', 'git'];
  if (/\bAlpine\b/iu.test(osVersion)) return ['sudo', 'apk', 'add', 'git'];
  return null;
}

/**
 * The exact command for an assisted fix. Throws when a value is not valid. Returns
 * { fix, file, args, display }: run `file` with `args` (no shell); show `display`.
 *
 * values: alias (the host's SSH alias), configFile (the ssh -F file Railyard uses, if any),
 * platform (this computer's), knownHostsFile and knownHostsName (from ssh -G), user (from the
 * host's `id -un`, or its user ID), provider (Pi's, from the host), piPath and nodePath (the
 * absolute paths recorded for the host), os and osVersion (from the host check).
 */
function assistedCommand(fix, values) {
  validateFix(fix);
  let file;
  let args;
  switch (fix) {
    // Copies this computer's public key to the host; ssh-copy-id asks for the password once.
    case 'copy_ssh_key':
      file = 'ssh-copy-id';
      args = [...(values.configFile ? ['-F', localPath(values.configFile, 'SSH configuration file')] : []), validateAlias(values.alias)];
      break;
    // Loads this computer's keys into the SSH agent; asks for each key's passphrase.
    case 'add_ssh_key':
      file = 'ssh-add';
      args = values.platform === 'darwin' ? ['--apple-use-keychain'] : [];
      break;
    // Makes a key when this computer has none; asks where to save it and for a passphrase.
    case 'create_ssh_key':
      file = 'ssh-keygen';
      args = ['-t', 'ed25519'];
      break;
    // Removes a CHANGED host key from the known_hosts file ssh uses. Only after the warning.
    case 'remove_host_key': {
      const name = values.knownHostsName;
      if (typeof name !== 'string' || !KNOWN_HOSTS_NAME.test(name)) throw new Error('Invalid host name.');
      file = 'ssh-keygen';
      args = [...(values.knownHostsFile ? ['-f', localPath(values.knownHostsFile, 'known_hosts file')] : []), '-R', name];
      break;
    }
    // Linger refused without sudo: sudo on the host asks for the password there.
    case 'sudo_linger':
      file = 'ssh';
      args = onHost(values, ['sudo', 'loginctl', 'enable-linger', remoteWord(values.user, USER_OR_ID, 'user name')]);
      break;
    // An account sign-in for Pi on the host, with the Pi (and Node.js) Railyard recorded there.
    case 'pi_login': {
      const provider = remoteWord(values.provider, PROVIDER_PATTERN, 'provider');
      const pi = values.piPath ? remoteWord(values.piPath, REMOTE_PATH, 'Pi path') : 'pi';
      if (values.piPath && !pi.endsWith('/pi')) throw new Error('Invalid Pi path.');
      let words = [pi, 'auth', 'login', provider];
      // An npm Pi starts with "#!/usr/bin/env node": put the recorded Node.js first on its PATH.
      if (values.nodePath) {
        const node = remoteWord(values.nodePath, REMOTE_PATH, 'Node.js path');
        if (!node.endsWith('/node') || node.split('/').includes('..')) throw new Error('Invalid Node.js path.');
        words = ['env', `PATH=${node.slice(0, -'/node'.length)}:/usr/local/bin:/usr/bin:/bin`, ...words];
      }
      if (pi.split('/').includes('..')) throw new Error('Invalid Pi path.');
      file = 'ssh';
      args = onHost(values, words);
      break;
    }
    // git missing on the host: its package manager, run with sudo there (or Apple's tools).
    case 'install_git': {
      const words = installGitWords(values.os, values.osVersion);
      if (!words) throw new HostError(`${PRODUCT_NAME} doesn't know the package manager on ${values.alias}. Install git there with its package manager, then refresh.`, 'git_unknown_os');
      file = 'ssh';
      args = onHost(values, words);
      break;
    }
    default:
      throw new Error('Invalid fix.');
  }
  // Every word is checked once more as a whole: no control characters anywhere.
  for (const word of [file, ...args]) {
    if (typeof word !== 'string' || !word || word.length > 4096 || /[\0-\x1f\x7f]/u.test(word)) throw new Error('Invalid command.');
  }
  return { fix, file, args, display: displayCommand(file, args) };
}

// "Permission denied (publickey,password)." → ['publickey', 'password']. Method names only.
function authMethods(stderr) {
  const match = /Permission denied \(([a-z0-9@.,-]{1,200})\)/u.exec(String(stderr));
  return match ? match[1].split(',').filter((name) => /^[a-z0-9@.-]{1,40}$/u.test(name)).slice(0, 8) : null;
}

// ssh -G's identity files: "identityfile ~/.ssh/id_ed25519" lines, each its own.
function identityFiles(text, home) {
  const files = [];
  for (const line of String(text).split('\n')) {
    const match = /^identityfile (.{1,4096})$/u.exec(line.trim());
    if (!match) continue;
    const path = match[1].startsWith('~/') && home ? `${home.replace(/\/+$/u, '')}/${match[1].slice(2)}` : match[1];
    if (isAbsolute(path)) files.push(path);
  }
  return files;
}

// What to offer for a refused key (the plan's "Key refused" and "password or 2FA every time"):
//   methods: the methods the host listed (null when unknown)
//   keys: whether this computer has a key file; agent: 'keys' | 'empty' | 'none' (ssh-add -l)
// Returns { primary, secondary, explain }.
function signInPlan({ methods, keys, agent }) {
  // The host takes no keys at all, or asks for a password or code even after a key (2FA).
  if (methods && !methods.includes('publickey')) return { primary: null, secondary: null, explain: 'no_keys_accepted' };
  if (!keys && agent !== 'keys') return { primary: 'create_ssh_key', secondary: null, explain: null };
  return { primary: 'copy_ssh_key', secondary: agent === 'empty' ? 'add_ssh_key' : null, explain: null };
}

const terminalSize = (value) => {
  if (!Number.isInteger(value) || value < 1 || value > 1000) throw new Error('Invalid terminal size.');
  return value;
};

/**
 * The bridge handler that opens an assisted fix's terminal, registered like the terminals:*
 * handlers (registerTerminalHandlers: assertWorkspaceFrame, and the sending window as owner).
 * The window sends a host ID and a fix ID only. The terminal belongs to that window, which types
 * into it, sizes it and closes it through terminals:*; it is not tied to any session and starts
 * in the user's home folder. This code only opens it: it never writes to it, and gets no
 * output, only the exit code (TerminalService.open's onExit).
 *
 * @param {object} options
 * @param {{ open(options: object): Promise<{ terminalId: string }> }} options.terminals the local TerminalService
 * @param {{ assistedCommand(hostId: string, fix: string): Promise<object>, afterAssist(hostId: string, fix: string, exitCode: number | null): void }} options.hosts
 * @param {string} options.home where the terminal starts
 */
function createAssistHandlers({ terminals, hosts, home }) {
  const { validateHostId } = require('./hosts.cjs');
  return {
    'hosts:open-fix-terminal': async (owner, hostId, fix, cols, rows) => {
      validateHostId(hostId);
      validateFix(fix);
      const columns = terminalSize(cols);
      const lines = terminalSize(rows);
      let command;
      try {
        command = await hosts.assistedCommand(hostId, fix);
      } catch (error) {
        // A message the window can show; never a stack or raw output.
        throw new Error(error instanceof HostError ? error.message : `${PRODUCT_NAME} could not build this command. Check the host again.`);
      }
      const { terminalId } = await terminals.open({
        owner, cwd: home, cols: columns, rows: lines, command: { file: command.file, args: command.args },
        onExit: ({ exitCode }) => hosts.afterAssist(hostId, fix, exitCode),
      });
      return { terminalId, command: command.display };
    },
  };
}

module.exports = { createAssistHandlers, ASSIST_FIXES, SETUP_FIXES, validateFix, shellWord, displayCommand, assistedCommand, installGitWords, authMethods, identityFiles, signInPlan, PROVIDER_PATTERN };
