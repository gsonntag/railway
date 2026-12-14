// Host setup H6: the explain-only cases that need more than a message, the "Pi's environment"
// status, Test Pi's result, and "Remove Railyard from this host". Everything run on a host is
// a fixed script sent over stdin with no values at all; the relay's answers are checked here
// field by field, since the host is not trusted.
const { cleanErrorMessage } = require('../relay/protocol.cjs');
const { RAILYARD_SESSION } = require('./host-node.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

// ---- Relay folder ----------------------------------------------------------------------

// The automatic fix for a relay folder the user owns that others can access: no group or
// other permissions on it or anything in it (directories 700, files 600 as the relay makes
// them). chmod -R never follows symbolic links inside. A link, or a folder another user owns,
// is refused here too, even though the check already explained it.
const RELAY_FOLDER_FIX_SCRIPT = `
d="$HOME/.railyard/relay"
if [ -L "$d" ] || [ ! -d "$d" ]; then echo "result=notdir"; exit 0; fi
set -f
set -- $(ls -ldn "$d" 2>/dev/null)
[ "$3" = "$(id -u)" ] || { echo "result=foreign"; exit 0; }
chmod -R go-rwx "$d" 2>/dev/null || { echo "result=failed"; exit 0; }
echo "result=ok"
`;

// ---- A relay that won't start ------------------------------------------------------------

// The end of relay.log, which holds lifecycle notes only (never prompts, replies or tool
// output). Only a plain file is read.
const RELAY_LOG_LINES = 20;
const RELAY_LOG_SCRIPT = `
f="$HOME/.railyard/relay/relay.log"
if [ -f "$f" ] && [ ! -L "$f" ]; then tail -n ${RELAY_LOG_LINES} "$f" 2>/dev/null; fi
exit 0
`;
const MAX_LOG_LINE = 240;

// The log lines to show: at most RELAY_LOG_LINES, each without control characters or colour
// codes and at most MAX_LOG_LINE characters.
function cleanLogLines(text) {
  return String(text ?? '').split('\n')
    .map((line) => line.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]+/gu, ' ').replace(/ {2,}/gu, ' ').trim())
    .filter(Boolean)
    .slice(-RELAY_LOG_LINES)
    .map((line) => line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE - 1)}…` : line);
}

// ---- Pi's environment ----------------------------------------------------------------------

const ENV_REASONS = new Set(['no_shell', 'spawn', 'timeout', 'exit', 'no_markers', 'empty', 'too_large', 'not_resolved']);
const SHELL_NAME = /^[A-Za-z0-9._+-]{1,32}$/u;
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// The relay's `environment` answer, checked and copied: { status: 'ok' | 'fallback', reason?,
// shell? }. Anything else is null.
function checkEnvironment(value) {
  if (!isRecord(value) || (value.status !== 'ok' && value.status !== 'fallback')) return null;
  const shell = typeof value.shell === 'string' && SHELL_NAME.test(value.shell) ? value.shell : undefined;
  if (value.status === 'ok') return { status: 'ok', ...(shell ? { shell } : {}) };
  const reason = typeof value.reason === 'string' && ENV_REASONS.has(value.reason) ? value.reason : 'no_markers';
  return { status: 'fallback', reason, ...(shell ? { shell } : {}) };
}

// What the host panel says about Pi's environment on `label`.
function environmentMessage(environment, label) {
  if (!environment) return '';
  const shell = environment.shell ?? 'login shell';
  if (environment.status === 'ok') return `Pi on ${label} uses your login shell's environment (${shell}), as your terminal there does.`;
  const lead = `Pi on ${label} uses the plain SSH environment, so settings in your shell startup files (such as ~/.bashrc) don't reach it:`;
  const test = environment.shell ? `"${shell} -ilc true"` : 'your login shell';
  const reasons = {
    no_shell: `${label} does not say which shell you use (SHELL is not set and the user database names none).`,
    spawn: `your login shell (${shell}) could not be started.`,
    timeout: `your login shell (${shell}) did not finish starting within 10 seconds. Check that ${test} finishes quickly on ${label}.`,
    exit: `your login shell (${shell}) exited with an error while starting. Check that ${test} works on ${label}.`,
    no_markers: `${PRODUCT_NAME} could not read the environment from your login shell (${shell}). Check that ${test} works on ${label}.`,
    empty: `your login shell (${shell}) reported no environment.`,
    too_large: `your login shell's environment (${shell}) is larger than 4 MB.`,
    not_resolved: 'the relay has not read your shell environment.',
  };
  return `${lead} ${reasons[environment.reason] ?? reasons.no_markers} Then reload the environment.`;
}

// ---- Test Pi --------------------------------------------------------------------------------

// The relay's `test_pi` answer, checked and copied: { ok, modelId, modelName, reply } or
// { ok: false, modelId, modelName, errorMessage }, the texts cleaned again (at most 500
// characters, no control characters).
function checkTestPi(value) {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return null;
  const text = (field) => typeof field === 'string' && field.length <= 300 ? field : undefined;
  const model = { ...(text(value.modelId) ? { modelId: value.modelId } : {}), ...(text(value.modelName) ? { modelName: cleanErrorMessage(value.modelName) } : {}) };
  if (value.ok) {
    const reply = cleanErrorMessage(value.reply);
    return reply ? { ok: true, ...model, reply } : { ok: false, ...model, errorMessage: 'Pi answered with an empty reply.' };
  }
  return { ok: false, ...model, errorMessage: cleanErrorMessage(value.errorMessage) ?? 'Pi could not answer.' };
}

// ---- Remove Railyard from this host ----------------------------------------------------------

// Stops the relay (its SIGTERM handler closes its terminals and stops Pi) and deletes
// ~/.railyard: the relay, Railyard's Node.js and Railyard's Pi. Refuses a ~/.railyard that is a
// symbolic link, not a folder, or not the user's. Only a process whose command line is the
// relay daemon's is signalled. ~/.pi is never touched: rm -rf does not follow links.
// Holds the host's setup lock (electron/host-node.cjs RAILYARD_SESSION), so an install still
// running there (from another computer, or one that hasn't noticed its connection closed) ends
// before anything is deleted and can't put files back afterwards.
// Prints result=<ok|missing|link|notdir|foreign|running|busy|failed>.
const REMOVE_SCRIPT = `
d="$HOME/.railyard"
if [ -L "$d" ]; then echo "result=link"; exit 0; fi
if [ ! -e "$d" ]; then echo "result=missing"; exit 0; fi
if [ ! -d "$d" ]; then echo "result=notdir"; exit 0; fi
set -f
set -- $(ls -ldn "$d" 2>/dev/null)
[ "$3" = "$(id -u)" ] || { echo "result=foreign"; exit 0; }
set +f
${RAILYARD_SESSION}
railyard_watch
railyard_lock
set -f
r="$d/relay"
if [ -d "$r" ] && [ ! -L "$r" ] && [ -f "$r/relay.pid" ] && [ ! -L "$r/relay.pid" ]; then
  pid=; IFS= read -r pid < "$r/relay.pid" 2>/dev/null
  case "$pid" in ''|*[!0-9]*) pid= ;; esac
  if [ -n "$pid" ] && [ "$pid" -gt 1 ] && kill -0 "$pid" 2>/dev/null; then
    case "$(ps -o args= -p "$pid" 2>/dev/null)" in
      *railyard-relay*daemon*)
        kill -TERM "$pid" 2>/dev/null
        i=0
        while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.1 2>/dev/null || sleep 1; i=$((i + 1)); done
        if kill -0 "$pid" 2>/dev/null; then kill -KILL -- "-$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; sleep 1; fi
        if kill -0 "$pid" 2>/dev/null; then echo "result=running"; exit 0; fi ;;
    esac
  fi
fi
rm -rf -- "$d" 2>/dev/null
if [ -e "$d" ] || [ -L "$d" ]; then echo "result=failed"; exit 0; fi
echo "result=ok"
`;

// The message for each outcome of REMOVE_SCRIPT that removed nothing.
function removeFailure(result, label) {
  const failures = {
    link: `~/.railyard on ${label} is a symbolic link, so ${PRODUCT_NAME} deleted nothing there: it never follows a link it didn't make. Check where it points, then remove it yourself if it is ${PRODUCT_NAME}'s.`,
    notdir: `~/.railyard on ${label} is not a folder, so ${PRODUCT_NAME} deleted nothing there. Check what it is, then remove it yourself if it is ${PRODUCT_NAME}'s.`,
    foreign: `~/.railyard on ${label} belongs to another user, which can mean someone tampered with it. ${PRODUCT_NAME} deleted nothing there. Check who owns it (ls -ld ~/.railyard) before you remove it.`,
    running: `The relay on ${label} did not stop, so ${PRODUCT_NAME} deleted nothing there. Retry in a moment.`,
    busy: `A ${PRODUCT_NAME} setup is still running on ${label} (from another computer, or a connection that just closed), so ${PRODUCT_NAME} deleted nothing there. Retry in a minute.`,
    failed: `${PRODUCT_NAME} stopped the relay on ${label} but could not delete all of ~/.railyard there. Check that folder's permissions, then retry.`,
  };
  return failures[result] ?? `${PRODUCT_NAME} could not remove itself from ${label}. Check that "ssh ${label}" works in a terminal, then retry.`;
}

module.exports = {
  RELAY_FOLDER_FIX_SCRIPT, RELAY_LOG_SCRIPT, RELAY_LOG_LINES, cleanLogLines,
  checkEnvironment, environmentMessage, ENV_REASONS, checkTestPi, REMOVE_SCRIPT, removeFailure,
};
