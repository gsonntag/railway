// node-pty for macOS hosts. BSD `script` refuses to run with a pipe as its input
// ("tcgetattr/ioctl: Operation not supported on socket"), so the relay on a Mac runs terminals
// with node-pty instead. node-pty 1.1.0 ships N-API prebuilds for darwin-arm64 and darwin-x64
// (no V8 symbols, so any Node.js with N-API 8 loads them; Railyard's minimum, 22.13, has 9).
// Railyard copies the few files node-pty needs at runtime into dist-relay/node-pty when it
// builds the relay, and uploads them to a macOS host as one "pack" next to the relay:
// ~/.railyard/relay/<version>/node-pty. The pack's SHA-256 is part of the relay's version, so
// a host has the node-pty that its relay was built with, and the host checks the pack and every
// file in it before anything is put in place. Linux keeps `script` (node-pty has no Linux
// prebuilds).
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');

// The JavaScript node-pty's Unix side loads (lib/index.js and what it requires, without the
// Windows modules), its package.json (for "main"), and the macOS prebuilds.
const NODE_PTY_LIB = ['index', 'interfaces', 'types', 'terminal', 'unixTerminal', 'utils', 'eventEmitter2'].map((name) => `lib/${name}.js`);
const NODE_PTY_PREBUILDS = ['darwin-arm64', 'darwin-x64'];
// spawn-helper is run by node-pty on macOS, so it must be executable; the npm tarball's copy
// is not, so the mode is set here rather than copied.
const PREBUILD_FILES = { 'pty.node': 0o644, 'spawn-helper': 0o755 };
// What a pack may hold. linux-* exists only for tests on a Linux machine, where a fake macOS
// host loads this machine's own build (tests/ssh-helpers.cjs testRelay).
const PACK_PATH = /^(?:lib\/[A-Za-z0-9]{1,40}\.js|package\.json|prebuilds\/(?:darwin|linux)-(?:arm64|x64)\/(?:pty\.node|spawn-helper))$/u;
const PACK_FORMAT = 'railyard-node-pty-1';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * The files to ship, read from an installed node-pty: [{ path, mode, data }]. extraPrebuilds
 * maps another prebuild name (linux-arm64) to a folder holding pty.node (tests only).
 */
function collectNodePty(moduleDir, { extraPrebuilds = {} } = {}) {
  const files = [...NODE_PTY_LIB, 'package.json'].map((path) => ({ path, mode: 0o644, data: fs.readFileSync(join(moduleDir, path)) }));
  const prebuilds = [...NODE_PTY_PREBUILDS.map((name) => [name, join(moduleDir, 'prebuilds', name), true]), ...Object.entries(extraPrebuilds).map(([name, dir]) => [name, dir, false])];
  for (const [name, dir, required] of prebuilds) {
    for (const [file, mode] of Object.entries(PREBUILD_FILES)) {
      const source = join(dir, file);
      // Linux builds have no spawn-helper.
      if (!required && !fs.existsSync(source)) continue;
      files.push({ path: `prebuilds/${name}/${file}`, mode, data: fs.readFileSync(source) });
    }
  }
  for (const file of files) if (!PACK_PATH.test(file.path)) throw new Error(`node-pty file ${file.path} can't be shipped.`);
  return files;
}

/** The manifest ([{ path, size, sha256, mode }]) and the pack: one JSON header line, then the files' bytes. */
function packNodePty(files) {
  const manifest = files.map(({ path, mode, data }) => ({ path, size: data.length, sha256: sha256(data), mode }));
  const pack = Buffer.concat([Buffer.from(`${JSON.stringify({ format: PACK_FORMAT, files: manifest })}\n`), ...files.map((file) => file.data)]);
  return { manifest, pack, sha256: sha256(pack) };
}

/**
 * Reads the node-pty files written next to the bundled relay (dist-relay/node-pty), checks each
 * against the manifest in railyard-relay.json and the pack against its SHA-256. Returns
 * { pack, sha256 }, or null when anything is missing or different.
 */
function readNodePty(dir, meta) {
  try {
    if (!meta || !Array.isArray(meta.files) || !/^[0-9a-f]{64}$/u.test(meta.sha256)) return null;
    const files = meta.files.map(({ path, mode, sha256: expected }) => {
      if (!PACK_PATH.test(path)) throw new Error('unexpected file');
      const data = fs.readFileSync(join(dir, path));
      if (sha256(data) !== expected) throw new Error('changed file');
      return { path, mode, data };
    });
    const built = packNodePty(files);
    return built.sha256 === meta.sha256 ? { pack: built.pack, sha256: built.sha256 } : null;
  } catch {
    return null;
  }
}

// Run on the host by the relay install (electron/ssh-host.cjs FINALIZE_SCRIPT) as
// `<node> - <pack> <sha256> <target>`, with this text on its standard input. Checks the pack's
// SHA-256, then each file's path, size, mode and SHA-256, writes them to <target>.new and swaps
// that in for <target>. Exits 0 when installed, 3 when a checksum didn't match, 4 otherwise;
// the pack is deleted in every case.
const UNPACK_SCRIPT = `
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const [file, expected, target] = process.argv.slice(2);
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const PACK_PATH = ${PACK_PATH};
const fresh = target + ".new";
const done = (result) => {
  if (result !== "ok") { try { fs.rmSync(fresh, { recursive: true, force: true }); } catch {} }
  try { fs.rmSync(file, { force: true }); } catch {}
  process.exit(result === "ok" ? 0 : result === "checksum" ? 3 : 4);
};
try {
  const pack = fs.readFileSync(file);
  if (sha256(pack) !== expected) done("checksum");
  const end = pack.indexOf(10);
  const header = JSON.parse(pack.subarray(0, end).toString("utf8"));
  if (header.format !== ${JSON.stringify(PACK_FORMAT)} || !Array.isArray(header.files)) done("failed");
  fs.rmSync(fresh, { recursive: true, force: true });
  let offset = end + 1;
  for (const entry of header.files) {
    if (!entry || !PACK_PATH.test(entry.path) || !Number.isSafeInteger(entry.size) || entry.size < 0 || (entry.mode !== 0o644 && entry.mode !== 0o755)) done("failed");
    const data = pack.subarray(offset, offset + entry.size);
    offset += entry.size;
    if (data.length !== entry.size || sha256(data) !== entry.sha256) done("checksum");
    const dest = path.join(fresh, entry.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, data, { flag: "wx", mode: 0o600 });
    fs.chmodSync(dest, entry.mode);
  }
  if (offset !== pack.length) done("checksum");
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(fresh, target);
  done("ok");
} catch {
  done("failed");
}
`;

module.exports = { NODE_PTY_LIB, NODE_PTY_PREBUILDS, PACK_PATH, PACK_FORMAT, UNPACK_SCRIPT, collectNodePty, packNodePty, readNodePty };
