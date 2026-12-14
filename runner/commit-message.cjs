// "Let AI write it": one Pi call that writes a commit message for a folder's uncommitted diff.
// Pi runs like the model catalog: no saved session, no tools, no extensions, skills, prompt
// templates or context files, in an empty private folder. The prompt (instruction plus diff)
// goes to Pi over its RPC stdin, never in argv, where other local users could read it with ps.
// The diff and the reply are returned, never logged. Plain CommonJS with only Node's standard
// library, so the desktop app and the remote relay share it.
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PiRpc } = require('./pi-runner.cjs');
const { cleanErrorMessage } = require('../relay/protocol.cjs');
const git = require('./git.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const DIFF_LIMIT = 64 * 1024;
const FILE_LIST_LIMIT = 200;
const SUBJECT_LIMIT = 72;
const MESSAGE_LIMIT = 16 * 1024;
const TIMEOUT_MS = 120_000;
// Shared with tests/fake-pi.cjs, which answers prompts that start with it.
const INSTRUCTION = `Write a git commit message for the uncommitted changes below.
Rules:
- Use the Conventional Commits style: "type(optional scope): summary", for example "fix(parser): handle empty input".
- Write the summary in the imperative mood ("add", not "added" or "adds").
- Keep the subject line at most ${SUBJECT_LIMIT} characters.
- If a body helps, add a blank line after the subject, then a short body (wrapped at ${SUBJECT_LIMIT} characters) that says what changed and why.
- Reply with the commit message only: no code fences, no quotes, no commentary.`;
const SYSTEM_PROMPT = 'You write concise, accurate git commit messages from diffs.';
const COMMIT_ARGS = [
  '--mode', 'rpc', '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills',
  '--no-prompt-templates', '--no-themes', '--no-context-files', '--system-prompt', SYSTEM_PROMPT,
];
// "Test Pi" (host setup H6): one word to the default model, run the same throwaway way, with
// Pi's own system prompt.
const TEST_PROMPT = 'Hello';
const TEST_ARGS = ['--mode', 'rpc', '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files'];
const TEST_TIMEOUT_MS = 60_000;
// The lowest thinking level the model offers, preferring low.
const THINKING_PREFERENCE = ['low', 'minimal', 'off'];

class CommitMessageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CommitMessageError';
    this.code = code;
  }
}

const LETTERS = { added: 'new file', modified: 'modified', deleted: 'deleted', renamed: 'renamed', copied: 'copied', typechange: 'type changed', unmerged: 'unmerged', unknown: 'changed' };

/**
 * The prompt for a git.diff(..., 'uncommitted') result: the instruction, a list of the changed
 * files, then the diff as unified text, cut at 64 KiB (UTF-8) with a note saying so.
 * Returns { prompt, truncated }.
 */
function buildPrompt(diff) {
  const files = Array.isArray(diff?.files) ? diff.files : [];
  const list = files.slice(0, FILE_LIST_LIMIT).map((file) => `- ${LETTERS[file.status] ?? 'changed'}: ${file.oldPath ? `${file.oldPath} -> ` : ''}${file.path}${file.binary ? ' (binary)' : ` (+${file.additions} -${file.deletions})`}`);
  if (files.length > FILE_LIST_LIMIT) list.push(`- …and ${files.length - FILE_LIST_LIMIT} more files`);

  const lines = [];
  for (const file of files) {
    lines.push(`diff --git ${git.quotePath(`a/${file.oldPath ?? file.path}`)} ${git.quotePath(`b/${file.path}`)}`);
    if (file.status === 'added') lines.push('new file');
    else if (file.status === 'deleted') lines.push('deleted file');
    else if (file.oldPath) lines.push(`${file.status} from ${file.oldPath}`);
    if (file.binary) { lines.push('Binary file, not shown'); continue; }
    for (const hunk of file.hunks ?? []) {
      lines.push(hunk.header);
      for (const line of hunk.lines) lines.push(line.type === 'add' ? `+${line.text}` : line.type === 'del' ? `-${line.text}` : line.type === 'note' ? `\\ ${line.text}` : ` ${line.text}`);
    }
    if (file.truncated || file.omitted) lines.push('(the rest of this file is not shown)');
  }
  let text = '';
  let used = 0;
  let truncated = false;
  for (const line of lines) {
    const size = Buffer.byteLength(line) + 1;
    if (used + size > DIFF_LIMIT) { truncated = true; break; }
    text += `${line}\n`;
    used += size;
  }
  const notes = [...(Array.isArray(diff?.notes) ? diff.notes : [])];
  if (truncated) notes.push('The diff below was cut at 64 KiB, so the end of it is not shown. The file list above is complete; describe the change as a whole.');
  const prompt = [
    INSTRUCTION,
    '',
    `Changed files (${files.length}):`,
    ...list,
    ...(notes.length ? ['', ...notes.map((note) => `Note: ${note}`)] : []),
    '',
    '<diff>',
    text.replace(/\n$/u, ''),
    '</diff>',
  ].join('\n');
  return { prompt, truncated };
}

/** Trims a subject to at most 72 characters, at a word boundary when one is near the end. */
function trimSubject(subject) {
  const chars = [...subject];
  if (chars.length <= SUBJECT_LIMIT) return subject;
  const cut = chars.slice(0, SUBJECT_LIMIT + 1).join('');
  const space = cut.lastIndexOf(' ');
  const trimmed = space >= SUBJECT_LIMIT / 2 ? cut.slice(0, space) : chars.slice(0, SUBJECT_LIMIT).join('');
  return trimmed.replace(/[\s,;:–—-]+$/u, '');
}

/**
 * Cleans a model reply into a commit message: no code fences, wrapping quotes or a leading
 * "Commit message:" label; a subject of at most 72 characters; a blank line before any body.
 * Returns '' when nothing is left.
 */
function cleanMessage(reply) {
  let text = String(reply ?? '').replace(/\r\n?/gu, '\n').trim();
  // A fenced block anywhere: keep what is inside the first one.
  const fenced = /```[^\n`]*\n([\s\S]*?)\n?```/u.exec(text);
  if (fenced) text = fenced[1].trim();
  text = text.replace(/^`{3,}[^\n]*\n?|\n?`{3,}$/gu, '').trim();
  for (let pass = 0; pass < 3; pass++) {
    const before = text;
    text = text.replace(/^(?:\*\*|__)?(?:suggested |proposed )?(?:git )?commit(?: message)?(?:\*\*|__)?\s*:(?:\*\*|__)?\s*/iu, '').trim();
    const quoted = /^(["'`“‘])([\s\S]*)(["'`”’])$/u.exec(text);
    if (quoted && '"\'`“‘'.indexOf(quoted[1]) === '"\'`”’'.indexOf(quoted[3])) text = quoted[2].trim();
    if (text === before) break;
  }
  if (!text) return '';
  const rows = text.split('\n').map((row) => row.replace(/\s+$/u, ''));
  const subject = trimSubject(rows[0].replace(/^#+\s+/u, '').replace(/^(["'`])(.*)\1$/u, '$2').trim());
  let body = rows.slice(1);
  while (body.length && !body[0].trim()) body.shift();
  const bodyText = body.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  let message = bodyText ? `${subject}\n\n${bodyText}` : subject;
  if (message.length > MESSAGE_LIMIT) message = message.slice(0, MESSAGE_LIMIT).replace(/\s+\S*$/u, '');
  return subject ? message : '';
}

function pickThinkingLevel(levels) {
  if (!Array.isArray(levels)) return null;
  return THINKING_PREFERENCE.find((level) => levels.includes(level)) ?? null;
}

function splitModelId(id) {
  const index = typeof id === 'string' ? id.indexOf('/') : -1;
  if (index < 1 || index === id.length - 1) throw new CommitMessageError('invalid_model', 'This session has no model to write with.');
  return [id.slice(0, index), id.slice(index + 1)];
}

function cancelled() {
  return new CommitMessageError('cancelled', 'Writing the message was cancelled.');
}

/**
 * Runs Pi once over a prompt and returns the reply text. The process is killed on abort, on
 * timeout and when the call ends. `onSpawn(pid)` is for tests.
 */
async function askPi({ executable, env, modelId, prompt, signal, timeoutMs = TIMEOUT_MS, onSpawn, args = COMMIT_ARGS }) {
  const [provider, modelName] = splitModelId(modelId);
  if (signal?.aborted) throw cancelled();
  // An empty, owner-only working folder: no project files, settings or context reach Pi.
  const folder = await mkdtemp(join(tmpdir(), 'railyard-commit-'));
  // A cancel while the folder was made: Pi never starts.
  if (signal?.aborted) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw cancelled();
  }
  let settle;
  let failTurn;
  const done = new Promise((resolve, reject) => { settle = resolve; failTurn = reject; });
  done.catch(() => {});
  let text = '';
  let failed = false;
  let piError;
  const rpc = new PiRpc(executable, folder, env, (event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta' && typeof event.assistantMessageEvent.delta === 'string') {
      text += event.assistantMessageEvent.delta;
      if (text.length > 4 * MESSAGE_LIMIT) failTurn(new CommitMessageError('too_long', 'Pi wrote too long a message.'));
    } else if (event.type === 'message_end' && event.message?.role === 'assistant' && event.message.stopReason === 'error') {
      failed = true;
      // Pi's own reason, e.g. Azure's "base URL is required", cleaned as for a session turn.
      piError = cleanErrorMessage(event.message.errorMessage) ?? piError;
    } else if (event.type === 'agent_settled') {
      if (event.aborted) failTurn(cancelled());
      else if (failed) {
        const error = new CommitMessageError('pi_failed', 'Pi could not write a message. Check the model’s sign-in and try again.');
        if (piError) error.piError = piError;
        failTurn(error);
      }
      else settle(text);
    } else if (event.type === 'exit') {
      failTurn(new CommitMessageError('pi_failed', 'Pi stopped before writing a message.'));
    }
  }, args);
  const kill = () => {
    if (rpc.closed) return;
    try { rpc.process.kill('SIGTERM'); } catch {}
    const force = setTimeout(() => { if (!rpc.closed) try { rpc.process.kill('SIGKILL'); } catch {} }, 1_000);
    force.unref();
  };
  const onAbort = () => { failTurn(cancelled()); kill(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  // An abort event fires once: one that came before the listener is caught here.
  if (signal?.aborted) onAbort();
  const timer = setTimeout(() => { failTurn(new CommitMessageError('timeout', 'Pi took too long to write a message.')); kill(); }, timeoutMs);
  timer.unref?.();
  try {
    if (typeof rpc.process.pid === 'number') onSpawn?.(rpc.process.pid);
    const step = (promise) => Promise.race([promise, done]);
    await step(rpc.request('set_model', { provider, modelId: modelName }));
    const level = pickThinkingLevel((await step(rpc.request('get_available_thinking_levels')))?.levels);
    if (level) await step(rpc.request('set_thinking_level', { level }));
    await step(rpc.request('prompt', { message: prompt }, 15_000));
    return await done;
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error instanceof CommitMessageError) throw error;
    throw new CommitMessageError('pi_failed', 'Pi could not write a message. Check that Pi and the model work, then try again.');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    clearTimeout(timer);
    kill();
    await new Promise((resolve) => {
      if (rpc.closed) return resolve();
      rpc.process.once('close', resolve);
      setTimeout(resolve, 2_000).unref();
    });
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Writes a commit message for `cwd`'s uncommitted changes (untracked files included) with the
 * given model. Throws a CommitMessageError or a git.GitError with a short, display-safe message.
 */
async function writeCommitMessage({ cwd, executable, env, modelId, signal, gitOptions = {}, timeoutMs, onSpawn }) {
  if (!executable) throw new CommitMessageError('pi_missing', `Pi was not found. Install Pi or set RAILYARD_PI_PATH, then restart ${PRODUCT_NAME}.`);
  splitModelId(modelId);
  const diff = await git.diff(cwd, 'uncommitted', gitOptions);
  if (signal?.aborted) throw cancelled();
  if (!diff.files.length) throw new CommitMessageError('nothing_to_describe', 'There are no uncommitted changes to describe.');
  const { prompt } = buildPrompt(diff);
  const reply = await askPi({ executable, env, modelId, prompt, signal, timeoutMs, onSpawn });
  const message = cleanMessage(reply);
  if (!message) throw new CommitMessageError('empty_reply', 'Pi returned an empty message. Try again or write one.');
  return message;
}

/**
 * "Test Pi": sends one word to `modelId` with no saved session and no tools, and returns
 * { ok: true, reply } or { ok: false, errorMessage } with Pi's own error when it gave one. Both
 * are cleaned for display (control characters removed, at most 500 characters).
 */
async function testPi({ executable, env, modelId, signal, timeoutMs = TEST_TIMEOUT_MS, onSpawn }) {
  if (!executable) return { ok: false, errorMessage: 'Pi was not found on this host.' };
  try {
    const reply = await askPi({ executable, env, modelId, prompt: TEST_PROMPT, signal, timeoutMs, onSpawn, args: TEST_ARGS });
    const text = cleanErrorMessage(reply);
    return text ? { ok: true, reply: text } : { ok: false, errorMessage: 'Pi answered with an empty reply.' };
  } catch (error) {
    if (!(error instanceof CommitMessageError)) throw error;
    if (error.piError) return { ok: false, errorMessage: error.piError };
    const messages = {
      pi_failed: 'Pi could not answer. Check the model’s sign-in and settings, then try again.',
      timeout: 'Pi did not answer within a minute.',
      cancelled: 'The test was cancelled.',
      invalid_model: 'Pi has no default model to test.',
    };
    return { ok: false, errorMessage: messages[error.code] ?? 'Pi could not answer.' };
  }
}

module.exports = {
  writeCommitMessage, testPi, TEST_PROMPT, TEST_ARGS, buildPrompt, cleanMessage, trimSubject, pickThinkingLevel, CommitMessageError,
  COMMIT_ARGS, INSTRUCTION, DIFF_LIMIT, SUBJECT_LIMIT,
};
