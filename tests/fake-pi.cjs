#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { appendFile } = require('node:fs/promises');
const { join } = require('node:path');

const args = process.argv.slice(2);
// Tests read this log to check how Railyard started Pi and what it sent.
function log(record) {
  if (process.env.RAILYARD_FAKE_ARGS_LOG) appendFileSync(process.env.RAILYARD_FAKE_ARGS_LOG, `${JSON.stringify({ pid: process.pid, ...record })}\n`);
}
log({ args, cwd: process.cwd(), ...(process.env.RAILYARD_FAKE_LOG_ENV === '1' ? { envNames: Object.keys(process.env).sort() } : {}) });
if (args[0] === '--version') {
  process.stdout.write(`${process.env.RAILYARD_FAKE_VERSION || '1.9.1'}\n`);
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'check') {
  const status = process.env.RAILYARD_FAKE_AUTH || 'ready';
  const authType = process.env.RAILYARD_FAKE_AUTH_TYPE || 'api_key';
  process.stdout.write(`${JSON.stringify({ status, provider: 'test', ...(status === 'ready' ? { authType } : {}) })}\n`);
  process.exit(status === 'ready' ? 0 : 1);
}

let messages = 0;
let active = false;
let aborting = false;
let promptToken = 0; // An aborted turn's loop must not resume when the next prompt starts.
let models = [{ id: 'test-model', name: 'Test Model', provider: 'test' }];
try { if (process.env.RAILYARD_FAKE_MODELS) models = JSON.parse(process.env.RAILYARD_FAKE_MODELS); } catch {}
const scopedModels = process.env.RAILYARD_FAKE_SCOPED?.split(',').map((id) => models.find((model) => model.id === id)).filter(Boolean) ?? [];
const cycleModels = scopedModels.length ? scopedModels : models;
let currentModel = cycleModels[0];
let sessionName;
// With --session-id and RAILYARD_FAKE_SESSION_FILES=1, keep a stand-in for Pi's session file so tests can check the full exchange.
const sessionIndex = args.indexOf('--session-id');
const sessionFile = sessionIndex >= 0 && process.env.RAILYARD_FAKE_SESSION_FILES === '1' && process.env.HOME
  ? join(process.env.HOME, '.pi', 'agent', 'sessions', 'railyard-fake', `${args[sessionIndex + 1]}.jsonl`) : null;
function saveMessage(role, content) {
  if (!sessionFile) return;
  require('node:fs').mkdirSync(require('node:path').dirname(sessionFile), { recursive: true });
  appendFileSync(sessionFile, `${JSON.stringify({ role, content })}\n`);
}
function send(record) { process.stdout.write(`${JSON.stringify(record)}\n`); }
function respond(request, data = {}) { send({ id: request.id, type: 'response', command: request.type, success: true, data }); }

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line) void handle(JSON.parse(line));
  }
});

async function handle(request) {
  switch (request.type) {
    case 'get_available_models':
      if (process.env.RAILYARD_FAKE_RPC === 'malformed') return process.stdout.write('not-json\n');
      return respond(request, { models });
    case 'get_state': return respond(request, { model: currentModel, ...(sessionName ? { sessionName } : {}) });
    case 'set_session_name':
      sessionName = request.name;
      log({ sessionName });
      return respond(request);
    case 'cycle_model': {
      if (cycleModels.length <= 1) return respond(request, null);
      const index = cycleModels.findIndex((model) => model.provider === currentModel?.provider && model.id === currentModel?.id);
      currentModel = cycleModels[(index + 1) % cycleModels.length];
      return respond(request, { model: currentModel, isScoped: scopedModels.length > 0 });
    }
    case 'set_model':
      currentModel = models.find((model) => model.provider === request.provider && model.id === request.modelId) ?? currentModel;
      return respond(request, { model: currentModel });
    case 'get_available_thinking_levels': return respond(request, { levels: ['low', 'medium', 'high'] });
    case 'set_thinking_level': return respond(request);
    case 'prompt': {
      if (process.env.RAILYARD_FAKE_ACCEPT_DELAY_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.RAILYARD_FAKE_ACCEPT_DELAY_MS)));
      respond(request, { disposition: 'started' });
      messages++;
      active = true;
      aborting = false;
      const token = ++promptToken;
      const cancelled = () => aborting || token !== promptToken;
      setImmediate(async () => {
        if (aborting) return;
        if (request.message === 'simulate crash') {
          send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Partial' } });
          setTimeout(() => process.exit(1), 50);
          return;
        }
        if (request.message === 'simulate failure') {
          await new Promise((resolve) => setTimeout(resolve, Number(process.env.RAILYARD_FAKE_DELAY_MS || 100)));
          send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
          send({ type: 'agent_settled', aborted: false });
          active = false;
          return;
        }
        await appendFile(join(process.cwd(), 'fake-pi.txt'), `${request.message}\n`);
        saveMessage('user', request.message);
        send({ type: 'tool_execution_start', toolName: 'write' });
        const text = `Fake Pi completed: ${request.message} (turn ${messages})`;
        // RAILYARD_FAKE_CHUNKS streams the reply in pieces spread over the delay.
        const chunks = Math.max(1, Number(process.env.RAILYARD_FAKE_CHUNKS || 1));
        const delay = Number(process.env.RAILYARD_FAKE_DELAY_MS || 100);
        const size = Math.ceil(text.length / chunks);
        for (let index = 0; index < chunks; index++) {
          if (cancelled()) return;
          const delta = text.slice(index * size, (index + 1) * size);
          if (delta) send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
          await new Promise((resolve) => setTimeout(resolve, delay / chunks));
        }
        if (cancelled()) return;
        saveMessage('assistant', text);
        send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
        send({ type: 'agent_settled', aborted: false });
        active = false;
      });
      return;
    }
    case 'abort':
      respond(request);
      aborting = true;
      if (active) {
        active = false;
        send({ type: 'agent_settled', aborted: true });
      }
      return;
    default: return respond(request);
  }
}
