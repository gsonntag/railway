// `railyard-relay pi-setup <summary|export|apply>`: reads, exports or applies this host's Pi
// setup (runner/pi-setup.cjs) in Pi's agent folder ($PI_CODING_AGENT_DIR, else ~/.pi/agent).
// It needs no running daemon, so it works while Pi is not signed in yet.
//
// One JSON request on stdin, one JSON line on stdout. Secrets travel only on stdin (apply) and
// stdout (export), never in arguments or environment variables, and nothing about them is logged.
//   summary  { nonce }              → { ok: true, data: <summary> }
//   export   { choices }            → { ok: true, data: { items, leftOut } }
//   apply    { items, decisions }   → { ok: true, data: { result, reloaded } }
//   failure                         → { ok: false, error, code }
// After an apply, a running daemon is told (`reload_pi`) to stop its idle Pi processes and drop
// its model catalog; `reloaded` says whether it did. Working sessions are left alone.
const net = require('node:net');
const { PROTOCOL_VERSION, LineReader } = require('./protocol.cjs');
const { relayPaths } = require('./files.cjs');
const piSetup = require('../runner/pi-setup.cjs');
const { findPi, buildPath } = require('../runner/pi-runner.cjs');
const { resolveShellEnv, composeEnv, SHELL_ENV_TIMEOUT_MS } = require('./shell-env.cjs');

// Test-only switches for the fake Pi pass through to the models.json check; nothing else does.
const fakeEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('RAILYARD_FAKE_')));

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const NOTIFY_TIMEOUT_MS = 10_000;
const OPS = new Set(['summary', 'export', 'apply']);

class SetupError extends Error {
  constructor(message, code = 'invalid_request') {
    super(message);
    this.code = code;
  }
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function readRequest(stream = process.stdin, limit = MAX_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        stream.destroy();
        reject(new SetupError('The request is too large.', 'too_large'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', () => reject(new SetupError('The request could not be read.')));
    stream.on('end', () => {
      let request;
      try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
        reject(new SetupError('The request is not valid JSON.'));
        return;
      }
      if (!isObject(request)) reject(new SetupError('The request must be an object.'));
      else resolve(request);
    });
  });
}

// Tells a running daemon that the setup changed. Never starts one. Resolves to true when the
// daemon confirmed, false when none runs or it doesn't know the request (an older relay).
function notifyDaemon(socketPath, timeout = NOTIFY_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(false), timeout);
    socket.on('error', () => done(false));
    socket.on('close', () => done(false));
    const reader = new LineReader((line) => {
      let message;
      try { message = JSON.parse(line); } catch { done(false); return; }
      if (message?.type !== 'response') return;
      if (message.id === 'setup-hello') {
        if (!message.ok) done(false);
        else socket.write(`${JSON.stringify({ id: 'setup-reload', type: 'reload_pi' })}\n`);
      } else if (message.id === 'setup-reload') done(message.ok === true);
    }, () => done(false));
    socket.on('data', (chunk) => reader.push(chunk));
    socket.once('connect', () => {
      // No relayVersion: a daemon of another version must not restart because of this.
      socket.write(`${JSON.stringify({ id: 'setup-hello', type: 'hello', protocol: PROTOCOL_VERSION })}\n`);
    });
  });
}

// The environment Pi has on this host: the user's login shell environment, resolved as the
// daemon does (relay/shell-env.cjs), else the SSH one. A summary uses it for keys and base URLs
// set there; an export reads only the chosen keys and base URL variables from it.
async function hostEnvironment() {
  const configured = Number(process.env.RAILYARD_RELAY_SHELL_ENV_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configured) && configured > 0 ? configured : SHELL_ENV_TIMEOUT_MS;
  const result = await resolveShellEnv({ env: process.env, timeoutMs }).catch(() => ({ status: 'fallback' }));
  return result.status === 'ok' ? composeEnv(process.env, result.env) : process.env;
}

async function run(op, request, { dir = piSetup.agentDir(), socketPath = relayPaths().socket, env = null } = {}) {
  // Pi runs with the relay's own Node.js first on its PATH, as under the daemon (H3).
  const node = process.env.RAILYARD_RELAY_NODE?.startsWith('/') ? process.env.RAILYARD_RELAY_NODE : process.execPath;
  const piPath = [...new Set([require('node:path').dirname(node), ...String(process.env.PATH ?? '/usr/bin:/bin').split(':').filter(Boolean)])].join(':');
  const findPiPath = () => findPi(process.env.RAILYARD_PI_PATH, buildPath(process.env.PATH));
  const listModels = piSetup.piModelList(findPiPath, { extraEnv: { ...fakeEnv(), PATH: piPath } });
  const catalog = (providers) => listModels(null, providers);
  if (op === 'summary') {
    const keys = Object.keys(request);
    if (keys.some((key) => key !== 'nonce') || typeof request.nonce !== 'string' || !/^[0-9a-f]{32,128}$/u.test(request.nonce)) {
      throw new SetupError('summary needs { nonce }: 32 to 128 hex characters.');
    }
    return piSetup.summary(dir, request.nonce, { env: env ?? await hostEnvironment(), catalog });
  }
  if (op === 'export') {
    if (Object.keys(request).some((key) => key !== 'choices') || !isObject(request.choices)) throw new SetupError('export needs { choices }.');
    return piSetup.exportItems(dir, request.choices, { env: env ?? await hostEnvironment(), catalog });
  }
  if (Object.keys(request).some((key) => key !== 'items' && key !== 'decisions') || !isObject(request.items)) throw new SetupError('apply needs { items, decisions }.');
  const checkModels = piSetup.piModelsCheck(findPiPath, { extraEnv: { ...fakeEnv(), PATH: piPath } });
  const result = await piSetup.apply(dir, request.items, request.decisions, { checkModels, listModels });
  const changed = Object.values(result.files).some((state) => state === 'written');
  const reloaded = changed ? await notifyDaemon(socketPath) : false;
  return { result, reloaded };
}

async function main(argv, { stdin = process.stdin, stdout = process.stdout } = {}) {
  const op = argv[0];
  let reply;
  try {
    if (!OPS.has(op)) throw new SetupError('Usage: railyard-relay pi-setup summary | export | apply', 'usage');
    reply = { ok: true, data: await run(op, await readRequest(stdin)) };
  } catch (error) {
    // Messages from pi-setup.cjs name files, fields and providers, never values.
    const message = error instanceof Error && error.message ? error.message : 'The Pi setup could not be read or changed.';
    reply = { ok: false, error: message.slice(0, 1000), code: error instanceof SetupError ? error.code : error?.code === 'EACCES' ? 'permission' : 'failed', ...(error?.result ? { result: error.result } : {}) };
  }
  await new Promise((resolve) => { stdout.write(`${JSON.stringify(reply)}\n`, resolve); });
  if (!reply.ok) process.exitCode = 1;
}

module.exports = { main, run, notifyDaemon, readRequest, MAX_REQUEST_BYTES };
