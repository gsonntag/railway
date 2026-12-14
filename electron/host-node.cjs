// Node.js on a remote host (docs/host-setup-plan.md, H2). The relay needs Node.js 22.13 or
// newer. Railyard uses the one on the SSH PATH when it is new enough, otherwise the newest
// one it finds in the usual version managers and folders, and otherwise installs its own
// pinned Node.js 22 LTS into ~/.railyard/node/<version>/. Whichever it picks, it records the
// absolute path and starts the relay with it, so the shell's PATH no longer matters.
//
// Railyard never edits shell startup files, never touches the system's Node.js, and keeps at
// most two of its own Node.js versions.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');
const { fileURLToPath } = require('node:url');
const { PRODUCT_NAME } = require('../product.cjs');

// Node.js 22 LTS, pinned. SHA-256 values from https://nodejs.org/dist/v22.24.0/SHASUMS256.txt,
// whose signature (SHASUMS256.txt.sig) was checked against the Node.js releaser key
// 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356 (Antoine du Hamel) listed in nodejs/node's README.
// Updating Node.js is a change here: version, base and every hash.
const NODE_RELEASE = Object.freeze({
  version: 'v22.24.0',
  base: 'https://nodejs.org/dist/v22.24.0/',
  sha256: Object.freeze({
    'node-v22.24.0-darwin-arm64.tar.gz': '3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b',
    'node-v22.24.0-darwin-arm64.tar.xz': 'f9ae3f7a1f6b2824904a30a5c9bb0b9cd9ef0d8fbc1f1c9545adaa5bc8f071b8',
    'node-v22.24.0-darwin-x64.tar.gz': 'c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741',
    'node-v22.24.0-darwin-x64.tar.xz': '69056ebc84cffca68420333923a49f5add99040b42d3245d72d55f21b0f09322',
    'node-v22.24.0-linux-arm64.tar.gz': 'c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85',
    'node-v22.24.0-linux-arm64.tar.xz': '2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152',
    'node-v22.24.0-linux-x64.tar.gz': '041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463',
    'node-v22.24.0-linux-x64.tar.xz': 'd97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2',
  }),
});

const MIN_NODE = [22, 13, 0];
// An archive (up to ~57 MB) plus the extracted Node.js (~200 MB), with room to spare.
const NODE_SPACE_NEEDED_KB = 300 * 1024;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const NODE_INSTALL_TIMEOUT_MS = 10 * 60_000;
const VERSION_PATTERN = /^v(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/u;
const ARCHIVE_PATTERN = /^node-(v\d{1,4}\.\d{1,4}\.\d{1,4})-(linux|darwin)-(x64|arm64)\.tar\.(xz|gz)$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
// A node path Railyard runs on the host, single-quoted in the remote command. No quote,
// backslash, $, ` or control character can occur, so no shell (sh, bash, zsh, fish, tcsh)
// reads anything but a plain word.
const NODE_PATH_PATTERN = /^\/[A-Za-z0-9._+@/ ,=~-]{0,1000}\/node$/u;
const URL_PATTERN = /^(?:https:\/\/nodejs\.org\/dist\/v\d{1,4}\.\d{1,4}\.\d{1,4}\/|file:\/\/\/[A-Za-z0-9._/-]{1,1000}\/)node-v\d{1,4}\.\d{1,4}\.\d{1,4}-(?:linux|darwin)-(?:x64|arm64)\.tar\.(?:xz|gz)$/u;

// Where the read-only host check looks, after the SSH PATH. Each candidate is run with
// --version; no shell file is ever sourced. Railyard's own come last, so on a tie the user's wins.
const NODE_SEARCH = [
  '"$HOME"/.nvm/versions/node/*/bin/node',
  '"$HOME"/.local/share/fnm/node-versions/*/installation/bin/node',
  '"$HOME"/.fnm/node-versions/*/installation/bin/node',
  '"$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/node',
  '"$HOME"/.volta/tools/image/node/*/bin/node',
  '"$HOME"/.asdf/installs/nodejs/*/bin/node',
  '"$HOME"/.local/share/mise/installs/node/*/bin/node',
  '/opt/homebrew/opt/node@22/bin/node',
  '/usr/local/opt/node@22/bin/node',
  '/opt/homebrew/bin/node',
  '/usr/local/bin/node',
  '"$HOME"/.railyard/node/*/bin/node',
];

// Part of the host check (electron/ssh-host.cjs CHECK_SCRIPT). Prints, read-only:
//   nodePath=      the node on the SSH PATH        nodeFound=<version> <path>  per candidate
//   tools=         download, hash and unpack tools freeKb=     free space in $HOME
//   libc=musl      on musl Linux                   railyardNodes=  ~/.railyard/node/v* names
const NODE_CHECK_SCRIPT = `
set +f
echo "nodePath=$(command -v node 2>/dev/null | head -n 1)"
i=0
for n in ${NODE_SEARCH.join(' ')}; do
  [ -f "$n" ] && [ -x "$n" ] || continue
  i=$((i + 1)); [ "$i" -le 40 ] || break
  echo "nodeFound=$("$n" --version 2>/dev/null | head -n 1) $n"
done
t=; for tool in curl wget tar xz gzip sha256sum shasum; do command -v "$tool" >/dev/null 2>&1 && t="$t $tool"; done; echo "tools=$t"
df -Pk "$HOME" 2>/dev/null | { read -r _; read -r _ _ _ free _; echo "freeKb=$free"; }
for f in /lib/ld-musl-*; do [ -e "$f" ] && echo "libc=musl"; break; done
r=; for d in "$HOME"/.railyard/node/v*; do [ -d "$d" ] && r="$r \${d##*/}"; done; echo "railyardNodes=$r"
`;

// Shell, one line (it also goes inside `sh -c '...'`), with no single quote: `railyard_dir
// <folder> <name>` makes sure one of Railyard's folders under $HOME (name: .railyard,
// .railyard/node or .railyard/pi) is a real folder this user owns, creating it owner-only when
// it is missing. Otherwise nothing is written: it prints result=unsafe, unsafe=<link|notdir|
// foreign> and unsafeDir=<name> and ends the script (result=failed when it can't be created).
const RAILYARD_DIR_GUARD = 'railyard_dir() { if [ ! -e "$1" ] && [ ! -L "$1" ]; then mkdir -m 700 "$1" 2>/dev/null || { echo "result=failed"; exit 0; }; fi; '
  + 'if [ -L "$1" ]; then k=link; elif [ ! -d "$1" ]; then k=notdir; else set -f; set -- "$1" "$2" $(ls -ldn "$1" 2>/dev/null); set +f; '
  + '[ "$5" = "$(id -u)" ] && return 0; k=foreign; fi; echo "result=unsafe"; echo "unsafe=$k"; echo "unsafeDir=$2"; exit 0; }';

// Shell, for scripts that change Railyard's files on a host (installs, removal). Defines:
//   railyard_watch  ends this ssh session's work when the connection is gone. sshd without a
//                   terminal (ssh -T) does not stop a command when the client goes away, so a
//                   background loop writes an empty line every second (the key=value reader
//                   skips them); once the output is closed, the write fails and it sends TERM to
//                   the session's process group (everything this command started).
//   railyard_lock   one setup at a time per host, across connections and computers: the folder
//                   ~/.railyard/.setup.lock holding its owner's process ID. A live owner is waited
//                   for (up to RAILYARD_SETUP_LOCK_WAIT_S, default 60 s), then result=busy; a dead
//                   one's lock is taken over. Released on exit.
// Call railyard_lock only once ~/.railyard is checked (railyard_dir).
const RAILYARD_SESSION = `
railyard_watcher=; railyard_locked=
trap 'if [ -n "$railyard_watcher" ]; then kill "$railyard_watcher" 2>/dev/null; fi; if [ -n "$railyard_locked" ]; then rm -rf "$railyard_locked"; fi' EXIT
trap 'exit 1' HUP INT TERM PIPE
railyard_watch() {
  ( trap - TERM; while sleep 1; do (printf '\\n') 2>/dev/null || break; done; kill -TERM 0 2>/dev/null ) &
  railyard_watcher=$!
}
railyard_lock() {
  l="$HOME/.railyard/.setup.lock"; w=0
  while ! mkdir -m 700 "$l" 2>/dev/null; do
    p=; IFS= read -r p < "$l/pid" 2>/dev/null
    case "$p" in ''|*[!0-9]*) p= ;; esac
    if [ -n "$p" ] && [ "$p" -gt 1 ] && kill -0 "$p" 2>/dev/null; then :
    elif [ -n "$p" ] || [ "$w" -ge 3 ]; then rm -rf "$l"; continue; fi
    w=$((w + 1)); [ "$w" -le "\${RAILYARD_SETUP_LOCK_WAIT_S:-60}" ] || { echo "result=busy"; exit 0; }
    sleep 1
  done
  echo "$$" > "$l/pid"; railyard_locked=$l
}
`;

// Sent on stdin to `sh -s -- <mode> <version> <archive> <sha256> <url> [old versions...]`.
// mode "download": fetch the archive on the host. mode "uploaded": this computer has uploaded
// it already. Checks the SHA-256 (deleting the archive on a mismatch), unpacks it next to the
// others, checks that its node runs and prints the pinned version, moves it into place and
// removes the old versions named, holding the host's setup lock. Prints
// result=<ok|nodl|download|checksum|unpack|broken|failed|unsafe|busy>.
const NODE_INSTALL_SCRIPT = `
umask 077
mode=$1; version=$2; file=$3; expected=$4; url=$5; shift 5
base="$HOME/.railyard/node"; archive="$base/.$file.partial"; tmp="$base/.unpack-$version-$$"
${RAILYARD_DIR_GUARD}
${RAILYARD_SESSION}
railyard_dir "$HOME/.railyard" .railyard
railyard_watch
railyard_lock
railyard_dir "$base" .railyard/node
chmod 700 "$HOME/.railyard" "$base" 2>/dev/null
rm -rf "$base"/.unpack-*
if [ "$mode" = download ]; then
  rm -f "$archive"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https,file' --proto-redir '=https' --connect-timeout 20 --retry 2 -o "$archive" "$url" 2>/dev/null || { rm -f "$archive"; echo "result=download"; exit 0; }
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 20 -t 3 -O "$archive" "$url" 2>/dev/null || { rm -f "$archive"; echo "result=download"; exit 0; }
  else echo "result=nodl"; exit 0; fi
fi
[ -f "$archive" ] || { echo "result=failed"; exit 0; }
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$archive" 2>/dev/null)
elif command -v shasum >/dev/null 2>&1; then actual=$(shasum -a 256 "$archive" 2>/dev/null)
else actual=none; fi
actual=\${actual%% *}
if [ "$actual" = none ] && [ "$mode" = uploaded ]; then :
elif [ "$actual" != "$expected" ]; then rm -f "$archive"; echo "result=checksum"; exit 0; fi
mkdir "$tmp" || { rm -f "$archive"; echo "result=failed"; exit 0; }
case "$file" in *.xz) flag=J ;; *) flag=z ;; esac
tar -x\${flag}f "$archive" -C "$tmp" 2>/dev/null || { rm -rf "$tmp" "$archive"; echo "result=unpack"; exit 0; }
rm -f "$archive"
dir="$tmp/\${file%.tar.*}"
got=$("$dir/bin/node" --version 2>/dev/null | head -n 1)
[ "$got" = "$version" ] || { rm -rf "$tmp"; echo "result=broken"; exit 0; }
rm -rf "$base/$version"
mv "$dir" "$base/$version" || { rm -rf "$tmp"; echo "result=failed"; exit 0; }
rm -rf "$tmp"
for old in "$@"; do rm -rf "$base/$old"; done
echo "result=ok"
echo "path=$base/$version/bin/node"
`;

// Run as `sh -c '<this>' railyard-node-upload <archive>`: writes the uploaded archive where the
// install script expects it, after the same folder checks (result=unsafe and nothing read).
const NODE_UPLOAD_COMMAND = `sh -c 'umask 077; ${RAILYARD_DIR_GUARD}; railyard_dir "$HOME/.railyard" .railyard; railyard_dir "$HOME/.railyard/node" .railyard/node; chmod 700 "$HOME/.railyard" "$HOME/.railyard/node" && cat > "$HOME/.railyard/node/.$1.partial"' railyard-node-upload`;

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(value ?? '');
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
}

const isUsable = (version) => Boolean(version) && compareVersions(version, MIN_NODE) >= 0;
const validNodePath = (path) => typeof path === 'string' && NODE_PATH_PATTERN.test(path) && !path.split('/').includes('..');

// The Node.js release to install. Tests point RAILYARD_TEST_NODE_DIST at a local folder
// (a file:// URL ending in /) holding SHASUMS256.txt and fixture archives. Only file:// URLs
// are honored, so the override can never send a real install to another server.
function nodeRelease(env = process.env) {
  const override = env?.RAILYARD_TEST_NODE_DIST;
  if (!override) return NODE_RELEASE;
  if (!/^file:\/\/\/[A-Za-z0-9._/-]{1,1000}\/$/u.test(override)) throw new Error('RAILYARD_TEST_NODE_DIST must be a file:// folder URL ending in /.');
  const sha256 = {};
  let version = null;
  for (const line of fs.readFileSync(join(fileURLToPath(override), 'SHASUMS256.txt'), 'utf8').split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/u.exec(line.trim());
    const archive = match && ARCHIVE_PATTERN.exec(match[2]);
    if (!archive) continue;
    version ??= archive[1];
    if (archive[1] === version) sha256[match[2]] = match[1];
  }
  if (!version) throw new Error('RAILYARD_TEST_NODE_DIST has no Node.js archives.');
  return { version, base: override, sha256 };
}

function nodeSource(path, onPath) {
  if (onPath) return 'path';
  if (path.includes('/.railyard/node/')) return 'railyard';
  if (path.includes('/.nvm/')) return 'nvm';
  if (/\/\.?fnm\//u.test(path)) return 'fnm';
  if (path.includes('/.volta/')) return 'volta';
  if (path.includes('/.asdf/')) return 'asdf';
  if (path.includes('/mise/')) return 'mise';
  if (path.startsWith('/opt/homebrew/') || path.startsWith('/usr/local/opt/')) return 'homebrew';
  return 'usr-local';
}

const SOURCE_NAMES = { path: 'the SSH PATH', nvm: 'nvm', fnm: 'fnm', volta: 'Volta', asdf: 'asdf', mise: 'mise', homebrew: 'Homebrew', 'usr-local': '/usr/local/bin', railyard: PRODUCT_NAME };

// What the node step says it used.
function describeNode(node) {
  if (node.installed) return `Installed Node.js ${node.version} in ~/.railyard/node.`;
  if (node.source === 'railyard') return `Using Node.js ${node.version} that ${PRODUCT_NAME} installed.`;
  return `Using Node.js ${node.version} from ${SOURCE_NAMES[node.source] ?? node.source}.`;
}

// The candidates the host check found, each "<version> <path>" checked and parsed.
function nodeCandidates(lines) {
  const found = [];
  for (const line of lines ?? []) {
    const match = /^(v\d{1,4}\.\d{1,4}\.\d{1,4}) (\/.*)$/u.exec(line);
    if (match && validNodePath(match[2])) found.push({ version: match[1], path: match[2] });
  }
  return found;
}

// Picks the Node.js to use, read-only: the one recorded for this host if it is still there
// and new enough, else the SSH PATH's if new enough, else the newest found that is. Null when
// none is.
function selectNode(values, recorded = null) {
  const options = [];
  const pathVersion = parseVersion(values.node);
  if (isUsable(pathVersion) && validNodePath(values.nodePath)) options.push({ path: values.nodePath, version: `v${pathVersion.join('.')}`, source: 'path' });
  for (const candidate of nodeCandidates(values.nodeFound)) {
    if (isUsable(parseVersion(candidate.version))) options.push({ ...candidate, source: nodeSource(candidate.path, false) });
  }
  if (!options.length) return null;
  const kept = recorded && options.find((option) => option.path === recorded.path);
  if (kept) return kept;
  if (options[0].source === 'path') return options[0];
  // Newest first; on a tie, the earlier in the search order (the user's own before Railyard's).
  return options.reduce((best, option) => compareVersions(parseVersion(option.version), parseVersion(best.version)) > 0 ? option : best);
}

const PLATFORMS = { Linux: 'linux', Darwin: 'darwin' };
const ARCHES = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', arm64: 'arm64' };

// How Railyard would install its own Node.js on this host, read-only. Throws a HostError that
// explains why it can't (no official build, no tar, not enough space).
// H6: a host whose platform Node.js has no official build for, where Railyard would have to
// install it: each case has its own message (and code), shown on the platform step.
function checkNodeBuild(alias, values, HostError) {
  const platform = PLATFORMS[values.os];
  const arch = ARCHES[values.arch];
  const install = 'Install Node.js 22.13 or newer there yourself (for example with its package manager), then retry.';
  if (!platform) throw new HostError(`${alias} runs ${values.os || 'an unknown system'}, which Node.js has no official build for, so ${PRODUCT_NAME} can't install the Node.js its relay needs. ${install}`, 'unsupported_os');
  if (!arch) throw new HostError(`${alias} has a ${values.arch || 'unknown'} processor, which Node.js has no official build for on ${values.os}, so ${PRODUCT_NAME} can't install the Node.js its relay needs. ${install}`, 'unsupported_cpu');
  if (platform === 'linux' && values.libc === 'musl') {
    throw new HostError(`${alias} runs a musl-based Linux such as Alpine, which Node.js has no official build for, so ${PRODUCT_NAME} can't install the Node.js its relay needs. Install Node.js 22.13 or newer there with its package manager (on Alpine: apk add nodejs npm), then retry.`, 'unsupported_musl');
  }
}

function nodeInstallPlan(alias, values, release, HostError) {
  const tools = new Set(String(values.tools ?? '').split(/\s+/u).filter(Boolean));
  const unsupported = (why, code = 'node_unsupported') => new HostError(`${alias} needs Node.js 22.13 or newer for ${PRODUCT_NAME}'s relay, and ${PRODUCT_NAME} cannot install its own there: ${why} Install Node.js 22.13 or newer there, then retry.`, code);
  const platform = PLATFORMS[values.os];
  const arch = ARCHES[values.arch];
  checkNodeBuild(alias, values, HostError);
  if (!tools.has('tar')) throw unsupported('the host has no tar to unpack it.');
  // macOS's tar reads both formats itself; GNU tar runs xz or gzip.
  const formats = [...(tools.has('xz') || platform === 'darwin' ? ['xz'] : []), ...(tools.has('gzip') || platform === 'darwin' ? ['gz'] : [])];
  const file = formats.map((format) => `node-${release.version}-${platform}-${arch}.tar.${format}`).find((name) => release.sha256[name]);
  if (!file) throw unsupported('the host has neither xz nor gzip to unpack it.');
  const sha256 = release.sha256[file];
  const url = `${release.base}${file}`;
  if (!SHA256_PATTERN.test(sha256) || !URL_PATTERN.test(url) || !VERSION_PATTERN.test(release.version)) throw new HostError(`${PRODUCT_NAME}’s pinned Node.js release is invalid. Reinstall ${PRODUCT_NAME}.`, 'bundle');
  const freeKb = /^\d{1,15}$/u.test(values.freeKb ?? '') ? Number(values.freeKb) : null;
  if (freeKb !== null && freeKb < NODE_SPACE_NEEDED_KB) {
    throw new HostError(`${PRODUCT_NAME} needs about ${Math.round(NODE_SPACE_NEEDED_KB / 1024)} MB free in your home folder on ${alias} to install Node.js, and only ${Math.floor(freeKb / 1024)} MB is free. Free some space there, then retry.`, 'node_space');
  }
  // Railyard's other Node.js versions: the newest one stays, as a fallback; older ones go.
  const others = String(values.railyardNodes ?? '').split(/\s+/u).filter((name) => VERSION_PATTERN.test(name) && name !== release.version)
    .sort((a, b) => compareVersions(parseVersion(b), parseVersion(a)));
  return {
    version: release.version, file, sha256, url,
    hostDownload: (tools.has('curl') || tools.has('wget')) && (tools.has('sha256sum') || tools.has('shasum')),
    remove: others.slice(1),
    pinned: Object.keys(release.sha256),
  };
}

// The pinned archive on this computer: a verified copy in Railyard's data folder, or a fresh
// download that is checked before it is kept. Throws a HostError on failure.
async function localArchive(plan, cacheDir, alias, HostError) {
  const cached = cacheDir ? join(cacheDir, plan.file) : null;
  if (cached) {
    try {
      const data = fs.readFileSync(cached);
      if (sha256Of(data) === plan.sha256) return data;
      fs.rmSync(cached, { force: true });
    } catch {}
  }
  let data;
  try {
    data = await download(plan.url);
  } catch {
    throw new HostError(`${PRODUCT_NAME} could not download Node.js on ${alias} or on this computer. Check this computer's internet connection, then retry.`, 'node_download');
  }
  if (sha256Of(data) !== plan.sha256) {
    throw new HostError(`The Node.js archive downloaded on this computer for ${alias} did not match ${PRODUCT_NAME}'s pinned checksum, so it was deleted. Retry; if it happens again, something on your network may be changing downloads.`, 'node_checksum');
  }
  if (cached) {
    try {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      // Only the pinned archives are kept.
      for (const name of fs.readdirSync(cacheDir)) if (ARCHIVE_PATTERN.test(name) && !plan.pinned.includes(name)) fs.rmSync(join(cacheDir, name), { force: true });
      const temp = `${cached}.tmp-${process.pid}`;
      fs.writeFileSync(temp, data, { mode: 0o600 });
      fs.renameSync(temp, cached);
    } catch {}
  }
  return data;
}

const sha256Of = (data) => crypto.createHash('sha256').update(data).digest('hex');

async function download(url) {
  if (url.startsWith('file://')) {
    const data = fs.readFileSync(fileURLToPath(url));
    if (data.length > MAX_ARCHIVE_BYTES) throw new Error('too large');
    return data;
  }
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(NODE_INSTALL_TIMEOUT_MS) });
  if (!response.ok || !response.url.startsWith('https://')) throw new Error(`HTTP ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_ARCHIVE_BYTES) throw new Error('too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The remote command that runs the relay with an absolute node: `sh -c` adds the folders
// ssh's non-interactive PATH often misses (for Pi and the tools it runs), then execs node.
// With a Pi path (H3), the relay gets it as RAILYARD_PI_PATH, so it starts that Pi; "-" leaves
// the relay to find Pi on PATH as before. RAILYARD_RELAY_NODE names the Node.js chosen, whose
// folder the relay puts first on Pi's PATH. Built only from fixed text, validated paths and
// fixed arguments.
const PI_PATH_PATTERN = /^\/[A-Za-z0-9._+@/ ,=~-]{0,1000}\/pi$/u;
function relayCommand(nodePath, extraPath, args, piPath = null) {
  const node = nodePath === 'node' || validNodePath(nodePath) ? nodePath : null;
  if (!node) throw new Error('Invalid Node.js path.');
  const pi = piPath === null ? '-' : typeof piPath === 'string' && PI_PATH_PATTERN.test(piPath) && !piPath.split('/').includes('..') ? piPath : null;
  if (!pi) throw new Error('Invalid Pi path.');
  return `sh -c 'PATH="$PATH:${extraPath}"; export PATH; n=$1; p=$2; shift 2; RAILYARD_RELAY_NODE=$n; export RAILYARD_RELAY_NODE; if [ "$p" != - ]; then RAILYARD_PI_PATH=$p; export RAILYARD_PI_PATH; fi; exec "$n" "$HOME/.railyard/relay/current/railyard-relay.cjs" "$@"' railyard-relay '${node}' '${pi}' ${args.join(' ')}`;
}

module.exports = {
  RAILYARD_DIR_GUARD, RAILYARD_SESSION,
  NODE_RELEASE, NODE_CHECK_SCRIPT, NODE_INSTALL_SCRIPT, NODE_UPLOAD_COMMAND, NODE_INSTALL_TIMEOUT_MS, NODE_SPACE_NEEDED_KB, MIN_NODE,
  nodeRelease, selectNode, nodeInstallPlan, checkNodeBuild, localArchive, describeNode, relayCommand, validNodePath, parseVersion, compareVersions, VERSION_PATTERN,
};
