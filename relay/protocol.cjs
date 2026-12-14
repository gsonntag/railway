// The relay protocol: JSON lines in both directions, independent of the transport that
// carries them (SSH today). Shared by the relay and Railyard's main process.
//
//   client → relay   { id, type, ...params }                       a request
//   relay  → client  { type: 'response', id, ok: true, data }      or { ok: false, error, code? }
//   relay  → client  { type: 'event', sessionId, seq, event }      a logged session event
//   relay  → client  { type: 'terminal', event: 'data' | 'exit', sessionId, terminalId, ... }
//                                                                  terminal output, never logged
//
// The first request on a connection must be `hello`. Its reply lists the relay's `features`:
// a relay without 'terminals' and 'git' predates the side panel (T6). The protocol stays 1
// because those requests were only added: older relays answer them with unknown_request.
const PROTOCOL_VERSION = 1;
const MAX_LINE_BYTES = 1024 * 1024;
// Session and turn IDs follow Pi's --session-id rule.
const ID_PATTERN = /^[A-Za-z0-9](?:[\w-]{0,78}[A-Za-z0-9])?$/u;
const REQUEST_ID_PATTERN = /^[\w-]{1,64}$/u;
const VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9a-f]{12})?$/u;
const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
// 'use_pi' (H3): the relay accepts use_pi, so Railyard can name the Pi a running relay starts.
// 'shell_env' (H6): Pi gets the user's login shell environment; `environment` reports how that
// went and `reload_environment` resolves it again. 'test_pi' (H6): the throwaway Test Pi prompt.
// 'rename_session' (J): a session's name given by hand, logged as a `renamed` event.
// 'home_terminals' (E2): terminal requests take `home: true` in place of a session ID, for a
// host terminal in the relay's own home folder.
// 'session_commands' (K2): the app's slash commands for a session (session_command).
// 'pi_commands' (K3): Pi's own commands for a session (list_commands), and whether Pi loads
// extensions on this host (set_extensions).
const FEATURES = ['terminals', 'git', 'use_pi', 'shell_env', 'test_pi', 'rename_session', 'home_terminals', 'session_commands', 'pi_commands'];
const TERMINAL_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u;
const COMMIT_REQUEST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/u;
const DIFF_VIEWS = new Set(['uncommitted', 'unpushed', 'branch']);
// One terminal_input carries at most this many characters (Railyard splits a large paste), so
// even fully escaped it stays well under the line limit.
const MAX_TERMINAL_INPUT = 64 * 1024;
const MAX_COMMIT_MESSAGE = 100_000;
// Pi's own error for a failed turn (its assistant message's errorMessage), as shown to the user.
const MAX_ERROR_MESSAGE = 500;
// A session name given by hand (J): at most this many characters once cleaned. A longer input
// is cut; one over MAX_SESSION_NAME_INPUT characters is refused outright.
const MAX_SESSION_NAME = 200;
const MAX_SESSION_NAME_INPUT = 10_000;

/** True when cutting `text` at `index` would split a surrogate pair (one emoji) in two. */
function splitsPair(text, index) {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

// Pi's error text made safe to store and show: terminal colour codes are removed, control and bidirectional-formatting characters
// become spaces, runs of spaces collapse, and the result is cut to MAX_ERROR_MESSAGE characters
// (never inside an emoji). Returns undefined when nothing is left. Applied by the runner and
// again by Railyard to anything a host sends, since the host is not trusted.
function cleanErrorMessage(value) {
  if (typeof value !== 'string') return undefined;
  const limit = splitsPair(value, MAX_ERROR_MESSAGE * 8) ? MAX_ERROR_MESSAGE * 8 - 1 : MAX_ERROR_MESSAGE * 8;
  let text = value.slice(0, limit).replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]+/gu, ' ')
    .replace(/ {2,}/gu, ' ').trim();
  if (!text) return undefined;
  if (text.length > MAX_ERROR_MESSAGE) {
    let end = MAX_ERROR_MESSAGE - 1;
    if (splitsPair(text, end)) end--;
    text = `${text.slice(0, end).trimEnd()}…`;
  }
  return text;
}

// A session name made safe to store, show and give Pi: line breaks and tabs become spaces, other
// control and bidirectional-formatting characters go, the ends are trimmed, and it is cut to
// MAX_SESSION_NAME characters (never inside an emoji). Returns undefined when nothing is left or
// the input is not a string of at most MAX_SESSION_NAME_INPUT characters. Pi's set_session_name
// keeps such a name as it is.
function cleanSessionName(value) {
  if (typeof value !== 'string' || value.length > MAX_SESSION_NAME_INPUT) return undefined;
  let text = value.replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/gu, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim();
  if (text.length > MAX_SESSION_NAME) text = text.slice(0, splitsPair(text, MAX_SESSION_NAME) ? MAX_SESSION_NAME - 1 : MAX_SESSION_NAME).trimEnd();
  return text || undefined;
}

class RequestError extends Error {
  constructor(message, code = 'invalid_request') {
    super(message);
    this.code = code;
  }
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const id = (value) => typeof value === 'string' && ID_PATTERN.test(value);
const modelId = (value) => typeof value === 'string' && value.length > 2 && value.length <= 200 && /^[^/\s]+\/\S+$/u.test(value);
const effort = (value) => typeof value === 'string' && EFFORTS.has(value);
const path = (value) => typeof value === 'string' && value.length <= 4096 && !value.includes('\0');
const optional = (check) => (value) => value === undefined || check(value);
const terminalId = (value) => typeof value === 'string' && TERMINAL_ID_PATTERN.test(value);
const yes = (value) => value === true;
const dimension = (value) => Number.isInteger(value) && value >= 1 && value <= 1000;
// The full check (git check-ref-format rules) runs in runner/git.cjs before git does.
const branch = (value) => typeof value === 'string' && value.length > 0 && value.length <= 255 && !value.startsWith('-') && !/[\0\s]/u.test(value);

// K2: the app's slash commands that go through Pi's RPC (/name and /new stay in the app), with
// the arguments each takes. Compact's instructions go to Pi's compaction, never as a message.
const MAX_COMPACT_INSTRUCTIONS = 10_000;
const COMMAND_ARGUMENTS = {
  instructions: (value) => typeof value === 'string' && value.length <= MAX_COMPACT_INSTRUCTIONS && !value.includes('\0'),
  modelId,
  level: effort,
};
const SESSION_COMMANDS = {
  compact: { allowed: ['instructions'], required: [] },
  model: { allowed: ['modelId'], required: ['modelId'] },
  thinking: { allowed: ['level'], required: ['level'] },
  stats: { allowed: [], required: [] },
  export: { allowed: [], required: [] },
  copy: { allowed: [], required: [] },
};

// Checks one command and its arguments (a plain object) and returns a fresh object with only
// those arguments. Throws a RequestError naming what is wrong.
function sessionCommandArgs(command, args) {
  if (typeof command !== 'string' || !Object.hasOwn(SESSION_COMMANDS, command)) throw new RequestError('Unknown command.');
  if (!isObject(args) || Object.getPrototypeOf(args) !== Object.prototype) throw new RequestError(`Invalid ${command} arguments.`);
  const { allowed, required } = SESSION_COMMANDS[command];
  const checked = {};
  for (const [key, value] of Object.entries(args)) {
    if (!allowed.includes(key) || !COMMAND_ARGUMENTS[key](value)) throw new RequestError(`Invalid ${command} argument: ${key.slice(0, 40)}.`);
    checked[key] = value;
  }
  for (const key of required) if (checked[key] === undefined) throw new RequestError(`Missing ${command} argument: ${key}.`);
  return checked;
}

// K2: a command's result as the window may see it: counts, a model ID or level, an export's
// path and Pi's last reply. Anything else (Pi's summary, its session file) is dropped. The same
// check runs on what Pi returns and on what a host's relay sends back.
const MAX_COPY_TEXT = 1_000_000;
const count = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
const countOrNull = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
function cleanCommandResult(command, data) {
  const value = isObject(data) ? data : {};
  switch (command) {
    case 'compact': return { tokensBefore: count(value.tokensBefore), estimatedTokensAfter: count(value.estimatedTokensAfter) };
    case 'model': return value.applied === true && modelId(value.modelId) ? { applied: true, modelId: value.modelId } : { applied: false };
    case 'thinking': return value.applied === true && effort(value.level) ? { applied: true, level: value.level } : { applied: false };
    case 'stats': {
      const tokens = isObject(value.tokens) ? value.tokens : {};
      const messages = isObject(value.messages) ? value.messages : {};
      const context = isObject(value.contextUsage) ? value.contextUsage : null;
      return {
        messages: { user: count(messages.user), assistant: count(messages.assistant), toolCalls: count(messages.toolCalls) },
        tokens: { input: count(tokens.input), output: count(tokens.output), cacheRead: count(tokens.cacheRead), cacheWrite: count(tokens.cacheWrite), total: count(tokens.total) },
        cost: count(value.cost),
        contextUsage: context && countOrNull(context.contextWindow) ? { tokens: countOrNull(context.tokens), contextWindow: count(context.contextWindow), percent: countOrNull(context.percent) } : null,
      };
    }
    case 'export':
      if (value.cancelled === true) return { cancelled: true };
      if (typeof value.path !== 'string' || !value.path.startsWith('/') || value.path.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value.path)) throw new RequestError('Pi did not say where it saved the export.', 'invalid_response');
      return { path: value.path };
    case 'copy': return { text: typeof value.text === 'string' && value.text.length <= MAX_COPY_TEXT ? value.text : null };
    default: throw new RequestError('Unknown command.');
  }
}

// K3: Pi's own commands (get_commands) as the window may see them: a name, a one-line
// description and where it came from. Paths and Pi's other details are dropped. Extension
// commands only with extensions on; needsApproval only on entries the runner added itself.
const PI_COMMAND_SOURCES = new Set(['prompt', 'skill', 'extension']);
const PI_COMMAND_NAME = /^[A-Za-z0-9][\w.:-]{0,79}$/u;
const MAX_PI_COMMANDS = 300;
const MAX_PI_COMMAND_DESCRIPTION = 300;
function cleanPiCommands(data, { extensions = false, keepApproval = false } = {}) {
  const list = isObject(data) && Array.isArray(data.commands) ? data.commands : [];
  const commands = [];
  const seen = new Set();
  for (const command of list) {
    if (commands.length >= MAX_PI_COMMANDS) break;
    if (!isObject(command) || typeof command.name !== 'string' || !PI_COMMAND_NAME.test(command.name) || !PI_COMMAND_SOURCES.has(command.source)) continue;
    if (command.source === 'extension' && !extensions) continue;
    if (seen.has(command.name.toLowerCase())) continue;
    seen.add(command.name.toLowerCase());
    const description = typeof command.description === 'string'
      ? command.description.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, MAX_PI_COMMAND_DESCRIPTION) : '';
    commands.push({ name: command.name, description, source: command.source, ...(keepApproval && command.needsApproval === true ? { needsApproval: true } : {}) });
  }
  return commands;
}

// Every request type, with a check per allowed parameter. Unknown parameters are rejected.
const REQUESTS = {
  hello: { protocol: (value) => Number.isInteger(value) && value > 0 && value < 1000, relayVersion: optional((value) => typeof value === 'string' && VERSION_PATTERN.test(value)) },
  inspect: {},
  check_auth: { modelId },
  thinking_levels: { modelId },
  list_directories: { path: optional(path) },
  list_sessions: {},
  start_session: { sessionId: id, cwd: optional((value) => path(value) && value.length > 0), modelId, thinkingLevel: effort },
  prompt: {
    sessionId: id, turnId: id,
    message: (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 100_000,
    modelId, thinkingLevel: effort, delivery: optional((value) => value === 'next' || value === 'queued'),
  },
  stop: { sessionId: id },
  subscribe: { sessionId: id, afterSeq: (value) => Number.isSafeInteger(value) && value >= 0 },
  unsubscribe: { sessionId: id },
  ping: {},
  // H3 updates of Pi in place: whether any Pi work runs here (a turn, a commit message, Test Pi),
  // and a hold that the update's own connection keeps while it replaces Pi's files.
  pi_busy: {},
  pi_hold: {},
  // The Pi setup on this host changed (railyard-relay pi-setup apply): stop idle Pi processes
  // and drop the model catalog, so the next prompt reads the new setup.
  reload_pi: {},
  // The Pi this host's relay starts (H3): an absolute path to an executable named pi, chosen by
  // Railyard's setup. reload: true after Pi was updated in place, so idle Pi processes restart.
  use_pi: { path: (value) => typeof value === 'string' && value.startsWith('/') && value.endsWith('/pi') && value.length <= 4096 && !value.includes('\0') && !value.split('/').includes('..'),
    reload: optional((value) => typeof value === 'boolean') },
  // H6: whether Pi got the user's shell environment (never the variables), resolving it again,
  // and one throwaway prompt with the default model (or the one named) to test Pi.
  environment: {},
  reload_environment: {},
  test_pi: { modelId: optional(modelId) },
  // Terminals (T6): a login shell in the session's recorded folder, or with `home: true` (E2) a
  // host terminal in the relay's own home folder. Exactly one of the two names the terminal's
  // owner. Only keystrokes, sizes and acknowledgements travel this way, never a path or a
  // command line.
  terminal_open: { sessionId: id, home: yes, cols: dimension, rows: dimension },
  terminal_attach: { sessionId: id, home: yes, terminalId },
  terminal_detach: { sessionId: id, home: yes, terminalId },
  terminal_input: { sessionId: id, home: yes, terminalId, data: (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_TERMINAL_INPUT },
  terminal_resize: { sessionId: id, home: yes, terminalId, cols: dimension, rows: dimension },
  terminal_ack: { terminalId, count: (value) => Number.isInteger(value) && value >= 0 && value <= 64 * 1024 * 1024 },
  terminal_busy: { sessionId: id, home: yes, terminalId },
  terminal_close: { sessionId: id, home: yes, terminalId },
  // Without either, every terminal on the host.
  terminal_list: { sessionId: id, home: yes },
  // git for the Diff tab, in the session's recorded folder: fixed operations, a view name, a
  // base branch name and a commit message.
  git_status: { sessionId: id, base: optional(branch) },
  git_diff: { sessionId: id, view: (value) => DIFF_VIEWS.has(value), base: optional(branch) },
  git_branches: { sessionId: id },
  git_commit: { sessionId: id, message: (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_COMMIT_MESSAGE && !value.includes('\0') },
  git_push: { sessionId: id },
  // "Let AI write it": one Pi call with the session's model. requestId lets the client cancel it.
  commit_message: { sessionId: id, requestId: (value) => typeof value === 'string' && COMMIT_REQUEST_PATTERN.test(value) },
  commit_message_cancel: { requestId: (value) => typeof value === 'string' && COMMIT_REQUEST_PATTERN.test(value) },
  // J: a name given by hand. The relay cleans it again with cleanSessionName.
  rename_session: { sessionId: id, name: (value) => cleanSessionName(value) !== undefined },
  // K2: one of the app's slash commands for a session. Which arguments go with which command is
  // checked by sessionCommandArgs; an export's file is always named by the relay.
  session_command: { sessionId: id, command: (value) => typeof value === 'string' && Object.hasOwn(SESSION_COMMANDS, value), ...COMMAND_ARGUMENTS },
  // K3: Pi's own commands for a session whose Pi runs, and the host's extensions setting.
  list_commands: { sessionId: id },
  set_extensions: { enabled: (value) => typeof value === 'boolean' },
};
const REQUIRED = {
  hello: ['protocol'], use_pi: ['path'], check_auth: ['modelId'], thinking_levels: ['modelId'], start_session: ['sessionId', 'modelId', 'thinkingLevel'], prompt: ['sessionId', 'turnId', 'message', 'modelId', 'thinkingLevel'], stop: ['sessionId'], subscribe: ['sessionId', 'afterSeq'], unsubscribe: ['sessionId'],
  terminal_open: ['cols', 'rows'], terminal_attach: ['terminalId'], terminal_detach: ['terminalId'], terminal_input: ['terminalId', 'data'],
  terminal_resize: ['terminalId', 'cols', 'rows'], terminal_ack: ['terminalId', 'count'], terminal_busy: ['terminalId'], terminal_close: ['terminalId'],
  git_status: ['sessionId'], git_diff: ['sessionId', 'view'], git_branches: ['sessionId'], git_commit: ['sessionId', 'message'], git_push: ['sessionId'],
  commit_message: ['sessionId', 'requestId'], commit_message_cancel: ['requestId'], rename_session: ['sessionId', 'name'],
  session_command: ['sessionId', 'command'], list_commands: ['sessionId'], set_extensions: ['enabled'],
};

// A terminal request names its owner: a session, or (E2) the host's home. One of them is
// required, except to list terminals; never both.
const TERMINAL_OWNER = new Set(['terminal_open', 'terminal_attach', 'terminal_detach', 'terminal_input', 'terminal_resize', 'terminal_busy', 'terminal_close']);

// Returns { id, type, params } or throws a RequestError. The request ID is returned when it
// is valid even if the rest is not, so the error can be answered.
function parseRequest(line) {
  let message;
  try { message = JSON.parse(line); } catch { throw new RequestError('The request is not valid JSON.'); }
  if (!isObject(message)) throw new RequestError('The request must be an object.');
  const { id: requestId, type, ...params } = message;
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) throw new RequestError('The request has an invalid ID.');
  const fail = (text, code) => { const error = new RequestError(text, code); error.requestId = requestId; throw error; };
  if (typeof type !== 'string' || !Object.hasOwn(REQUESTS, type)) fail('Unknown request type.', 'unknown_request');
  const checks = REQUESTS[type];
  for (const [key, value] of Object.entries(params)) {
    if (!Object.hasOwn(checks, key) || !checks[key](value)) fail(`Invalid ${type} parameter: ${key.slice(0, 40)}.`);
  }
  for (const key of REQUIRED[type] ?? []) if (params[key] === undefined) fail(`Missing ${type} parameter: ${key}.`);
  if (params.home !== undefined && params.sessionId !== undefined) fail(`Invalid ${type} parameter: home.`);
  if (TERMINAL_OWNER.has(type) && params.home === undefined && params.sessionId === undefined) fail(`Missing ${type} parameter: sessionId.`);
  if (type === 'session_command') {
    const { sessionId: _session, command, ...args } = params;
    try { sessionCommandArgs(command, args); } catch (error) { fail(`Invalid session_command parameter: ${error.message}`); }
  }
  return { id: requestId, type, params };
}

// Splits a byte stream into lines, refusing a line longer than the limit.
class LineReader {
  constructor(onLine, onOverflow, limit = MAX_LINE_BYTES) {
    const { StringDecoder } = require('node:string_decoder');
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.onLine = onLine;
    this.onOverflow = onOverflow;
    this.limit = limit;
    this.stopped = false;
  }

  push(chunk) {
    if (this.stopped) return;
    this.buffer += this.decoder.write(chunk);
    let end;
    while (!this.stopped && (end = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, end).replace(/\r$/u, '');
      this.buffer = this.buffer.slice(end + 1);
      if (Buffer.byteLength(line) > this.limit) return this.overflow();
      if (line) this.onLine(line);
    }
    if (Buffer.byteLength(this.buffer) > this.limit) this.overflow();
  }

  overflow() {
    this.stopped = true;
    this.buffer = '';
    this.onOverflow();
  }
}

// Rebuilds a session's turns from its event log. Railyard applies events to its cache with
// the same rules, so a cached transcript and the log can be compared exactly.
function turnFromStarted(event) {
  return {
    id: event.turnId, prompt: event.prompt, modelId: event.modelId, modelName: event.modelName, effort: event.effort,
    ...(event.delivery ? { delivery: event.delivery } : {}),
    text: '', activity: 'Working…', status: 'active', startedAt: event.at,
  };
}

function settledStatus(event) {
  return event.aborted ? 'stopped' : event.failed ? 'error' : 'done';
}

function settledState(event) {
  if (event.interrupted) return 'interrupted';
  return event.aborted ? 'stopped' : event.failed ? 'failed' : 'idle';
}

function applyEvent(turns, event) {
  const turn = event.turnId ? turns.find((entry) => entry.id === event.turnId) : undefined;
  if (event.type === 'turn_started') {
    if (!turn) turns.push(turnFromStarted(event));
  } else if (event.type === 'text' && turn) {
    turn.text += event.text;
  } else if (event.type === 'activity' && turn) {
    turn.activity = event.label;
  } else if (event.type === 'settled' && turn) {
    turn.status = settledStatus(event);
    turn.settledAt = event.at;
    const errorMessage = turn.status === 'error' ? cleanErrorMessage(event.errorMessage) : undefined;
    if (errorMessage) turn.errorMessage = errorMessage;
  }
  return turns;
}

function turnsFromEvents(events) {
  const turns = [];
  for (const event of events) applyEvent(turns, event);
  return turns;
}

module.exports = {
  PROTOCOL_VERSION, MAX_LINE_BYTES, MAX_ERROR_MESSAGE, cleanErrorMessage, MAX_SESSION_NAME, cleanSessionName, ID_PATTERN, VERSION_PATTERN, FEATURES, TERMINAL_ID_PATTERN, MAX_TERMINAL_INPUT, MAX_COMMIT_MESSAGE, RequestError, LineReader, splitsPair,
  parseRequest, SESSION_COMMANDS, sessionCommandArgs, cleanCommandResult, cleanPiCommands, turnFromStarted, settledStatus, settledState, applyEvent, turnsFromEvents,
};
