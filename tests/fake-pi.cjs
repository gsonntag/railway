#!/usr/bin/env node
const { appendFileSync, existsSync } = require('node:fs');
const { appendFile } = require('node:fs/promises');
const { join } = require('node:path');

const args = process.argv.slice(2);
// Tests read this log to check how Railyard started Pi and what it sent.
function log(record) {
  if (process.env.RAILYARD_FAKE_ARGS_LOG) appendFileSync(process.env.RAILYARD_FAKE_ARGS_LOG, `${JSON.stringify({ pid: process.pid, ...record })}\n`);
}
log({ args, cwd: process.cwd(), ...(process.env.RAILYARD_FAKE_LOG_ENV === '1' ? { envNames: Object.keys(process.env).sort() } : {}),
  // RAILYARD_FAKE_LOG_PATH=1: the first PATH folder, where "#!/usr/bin/env node" finds node.
  ...(process.env.RAILYARD_FAKE_LOG_PATH === '1' ? { pathFirst: String(process.env.PATH).split(':')[0], version: process.env.RAILYARD_FAKE_VERSION || '1.9.1' } : {}) });
if (args[0] === '--version') {
  process.stdout.write(`${process.env.RAILYARD_FAKE_VERSION || '1.9.1'}\n`);
  process.exit(0);
}
// Pi's own `pi update --self` on a managed install (Pi's installer): the launcher sets
// PI_MANAGED_INSTALL_ROOT; the update makes 1.99.0 current there.
if (args[0] === 'update' && args.includes('--self') && process.env.PI_MANAGED_INSTALL_ROOT) {
  require('node:fs').mkdirSync(join(process.env.PI_MANAGED_INSTALL_ROOT, 'releases', '1.99.0'), { recursive: true });
  require('node:fs').writeFileSync(join(process.env.PI_MANAGED_INSTALL_ROOT, 'current-version'), '1.99.0\n');
  process.exit(0);
}
// Pi's agent folder: $PI_CODING_AGENT_DIR, else $HOME/.pi/agent.
function agentDir() {
  const configured = process.env.PI_CODING_AGENT_DIR;
  const home = process.env.HOME || '';
  return !configured ? join(home, '.pi', 'agent')
    : configured === '~' ? home : configured.startsWith('~/') ? join(home, configured.slice(2)) : configured;
}
function readAgentFile(name) {
  try { return JSON.parse(require('node:fs').readFileSync(join(agentDir(), name), 'utf8')); } catch (error) { return error.code === 'ENOENT' ? {} : null; }
}
// With RAILYARD_FAKE_AUTH_FROM_FILES=1, `auth check --provider <p>` (or `--model <p>/<id>`) reads
// Pi's agent folder the way Pi does: an auth.json entry first, then a literal models.json apiKey.
// Otherwise the check reports RAILYARD_FAKE_AUTH as before.
const providerIndex = args.indexOf('--provider');
const modelIndex = args.indexOf('--model');
const checkedProvider = providerIndex >= 0 ? args[providerIndex + 1]
  : modelIndex >= 0 && String(args[modelIndex + 1]).includes('/') ? args[modelIndex + 1].slice(0, args[modelIndex + 1].indexOf('/')) : undefined;
if (args[0] === 'auth' && args[1] === 'check' && process.env.RAILYARD_FAKE_AUTH_FROM_FILES === '1' && checkedProvider) {
  const provider = checkedProvider;
  const read = readAgentFile;
  // A usable key: not a !command, and every $NAME it reads is supplied by the credential's own `env`.
  const literal = (value, env = {}) => typeof value === 'string' && value !== '' && !value.startsWith('!')
    && [...value.replace(/\$[$!]/gu, '').matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/gu)].every(([, name]) => typeof env[name] === 'string' && env[name]);
  const auth = read('auth.json');
  const models = read('models.json');
  let result;
  if (!auth || !models) result = { status: 'invalid', provider, reason: 'invalid_state' };
  else {
    const entry = Object.prototype.hasOwnProperty.call(auth, provider) ? auth[provider] : undefined;
    const custom = models.providers && Object.prototype.hasOwnProperty.call(models.providers, provider) ? models.providers[provider] : undefined;
    if (entry && entry.type === 'oauth') result = { status: 'ready', provider, authType: 'oauth' };
    else if (entry && entry.type === 'api_key' && literal(entry.key, entry.env || {})) result = { status: 'ready', provider, authType: 'api_key' };
    else if (!entry && custom && literal(custom.apiKey)) result = { status: 'ready', provider, authType: 'api_key' };
    else result = { status: 'not_ready', provider, reason: 'credentials_not_configured' };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.status === 'ready' ? 0 : 1);
}
// Like Pi's --list-models: a models.json that breaks Pi's schema (here: a model whose
// contextWindow or maxTokens is not a number above 0, or an empty name) is reported as Pi does.
if (args[0] === '--list-models') {
  const dir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME || '', '.pi', 'agent');
  const errors = [];
  try {
    const config = JSON.parse(require('node:fs').readFileSync(join(dir, 'models.json'), 'utf8'));
    for (const [id, provider] of Object.entries(config.providers ?? {})) {
      (provider.models ?? []).forEach((model, index) => {
        for (const field of ['contextWindow', 'maxTokens']) {
          if (model[field] !== undefined && !(typeof model[field] === 'number' && model[field] > 0)) errors.push(`  - providers.${id}.models.${index}.${field}: must be number`);
        }
        if (model.name === '') errors.push(`  - providers.${id}.models.${index}.name: must NOT have fewer than 1 characters`);
      });
    }
  } catch {}
  if (errors.length) process.stderr.write(`Warning: models.json error: Invalid models.json schema:\n${errors.join('\n')}\n\nFile: ${join(dir, 'models.json')}\n`);
  // Like Pi, it lists the built-in models of providers with a key in auth.json (a small stand-in
  // catalog, plus RAILYARD_FAKE_MODELS or test/test-model) and every models.json model. Providers
  // it doesn't know (only an extension would) list nothing.
  const rows = [];
  let fakeModels = [{ id: 'test-model', provider: 'test' }];
  try { if (process.env.RAILYARD_FAKE_MODELS) fakeModels = JSON.parse(process.env.RAILYARD_FAKE_MODELS); } catch {}
  const builtin = { openai: ['gpt-5.4', 'gpt-5.4-mini'], azure: ['gpt-5.4', 'gpt-6-astra'], anthropic: ['claude-sonnet-5'], mistral: ['mistral-large'],
    groq: ['llama-4'], 'openai-codex': ['gpt-6-luna'] };
  for (const model of fakeModels) (builtin[model.provider] ??= []).push(model.id);
  let auth = {};
  let custom = {};
  try { auth = JSON.parse(require('node:fs').readFileSync(join(dir, 'auth.json'), 'utf8')); } catch {}
  try { if (!errors.length) custom = JSON.parse(require('node:fs').readFileSync(join(dir, 'models.json'), 'utf8')).providers ?? {}; } catch {}
  for (const provider of Object.keys(auth)) for (const id of builtin[provider] ?? []) rows.push(`${provider}  ${id}  128K  16.4K  no  no`);
  for (const [provider, entry] of Object.entries(custom)) for (const model of entry?.models ?? []) if (typeof model?.id === 'string') rows.push(`${provider}  ${model.id}  128K  16.4K  no  no`);
  if (!rows.length) { process.stdout.write('No models available. Use /login to log into a provider via OAuth or API key.\n'); process.exit(0); }
  process.stdout.write(`provider  model  context  max-out  thinking  images\n${rows.join('\n')}\n`);
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'check') {
  const status = process.env.RAILYARD_FAKE_AUTH || 'ready';
  const authType = process.env.RAILYARD_FAKE_AUTH_TYPE || 'api_key';
  process.stdout.write(`${JSON.stringify({ status, provider: 'test', ...(status === 'ready' ? { authType } : {}) })}\n`);
  process.exit(status === 'ready' ? 0 : 1);
}

// Pi 1.9.1's message for an Azure model without a base URL (pi-ai's azure-openai-config.js).
const AZURE_ERROR = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';
let messages = 0;
let active = false;
let aborting = false;
let promptToken = 0; // An aborted turn's loop must not resume when the next prompt starts.
let models = [{ id: 'test-model', name: 'Test Model', provider: 'test' }];
try { if (process.env.RAILYARD_FAKE_MODELS) models = JSON.parse(process.env.RAILYARD_FAKE_MODELS); } catch {}
// With RAILYARD_FAKE_MODELS_FROM_FILES=1, the custom providers' models in models.json are
// available too, read once at start as Pi does.
if (process.env.RAILYARD_FAKE_MODELS_FROM_FILES === '1') {
  const providers = readAgentFile('models.json')?.providers ?? {};
  for (const [provider, entry] of Object.entries(providers)) {
    for (const model of Array.isArray(entry?.models) ? entry.models : []) {
      if (typeof model?.id === 'string') models.push({ id: model.id, name: typeof model.name === 'string' ? model.name : model.id, provider });
    }
  }
}
// K3: like Pi, the resources a run loads depend on its flags and folders. Prompt templates
// (<agent>/prompts/*.md), skills (<agent>/skills/<name>/SKILL.md) and extensions
// (<agent>/extensions/*.js, each one command named after its file, plus one model
// ext/ext-model) load unless --no-prompt-templates, --no-skills or --no-extensions. A project's
// .pi/prompts and .pi/skills load only when Pi trusts the folder: <agent>/trust.json says true
// for it (or a parent), or <agent>/settings.json has defaultProjectTrust "always". Never asked.
const fs = require('node:fs');
function listDir(dir) { try { return fs.readdirSync(dir).sort(); } catch { return []; } }
function frontmatter(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const block = /^---\n([\s\S]*?)\n---/u.exec(text)?.[1] ?? '';
    const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'mu').exec(block)?.[1]?.replace(/^["']|["']$/gu, '').trim();
    return { name: field('name'), description: field('description') ?? text.replace(/^---[\s\S]*?---\n/u, '').split('\n').find(Boolean) ?? '' };
  } catch { return null; }
}
function projectTrusted() {
  const trust = readAgentFile('trust.json') ?? {};
  let dir = fs.realpathSync(process.cwd());
  for (;;) {
    if (trust[dir] === true) return true;
    if (trust[dir] === false) return false;
    const parent = require('node:path').dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return readAgentFile('settings.json')?.defaultProjectTrust === 'always';
}
const extensionsOn = !args.includes('--no-extensions');
const extensionNames = extensionsOn ? listDir(join(agentDir(), 'extensions')).filter((name) => name.endsWith('.js')).map((name) => name.slice(0, -3)) : [];
function piCommands() {
  const commands = [];
  for (const name of extensionNames) commands.push({ name, description: `Extension command ${name}`, source: 'extension', sourceInfo: { path: join(agentDir(), 'extensions', `${name}.js`), source: 'local', scope: 'user', origin: 'top-level' } });
  const trusted = projectTrusted();
  const roots = [['user', agentDir()], ...(trusted ? [['project', join(process.cwd(), '.pi')]] : [])];
  if (!args.includes('--no-prompt-templates')) {
    for (const [scope, root] of roots) for (const file of listDir(join(root, 'prompts')).filter((name) => name.endsWith('.md'))) {
      const path = join(root, 'prompts', file);
      commands.push({ name: file.slice(0, -3), description: frontmatter(path)?.description ?? '', source: 'prompt', sourceInfo: { path, source: 'local', scope, origin: 'top-level' } });
    }
  }
  if (!args.includes('--no-skills')) {
    for (const [scope, root] of roots) for (const dir of listDir(join(root, 'skills'))) {
      const path = join(root, 'skills', dir, 'SKILL.md');
      const meta = frontmatter(path);
      if (meta?.description) commands.push({ name: `skill:${meta.name || dir}`, description: meta.description, source: 'skill', sourceInfo: { path, source: 'local', scope, origin: 'top-level' } });
    }
  }
  return commands;
}
if (extensionNames.length) models.push({ id: 'ext-model', name: 'Extension Model', provider: 'ext' });
const scopedModels = process.env.RAILYARD_FAKE_SCOPED?.split(',').map((id) => models.find((model) => model.id === id)).filter(Boolean) ?? [];
const cycleModels = scopedModels.length ? scopedModels : models;
let currentModel = cycleModels[0];
let sessionName;
// With --session-id and RAILYARD_FAKE_SESSION_FILES=1, keep a stand-in for Pi's session file so tests can check the full exchange.
const sessionIndex = args.indexOf('--session-id');
const sessionFile = sessionIndex >= 0 && process.env.RAILYARD_FAKE_SESSION_FILES === '1' && process.env.HOME
  ? join(process.env.HOME, '.pi', 'agent', 'sessions', 'railyard-fake', `${args[sessionIndex + 1]}.jsonl`) : null;
// Like Pi, a resumed session keeps its name: the last session_info entry in its file.
if (sessionFile && existsSync(sessionFile)) {
  for (const line of require('node:fs').readFileSync(sessionFile, 'utf8').split('\n')) {
    try { const entry = JSON.parse(line); if (entry.type === 'session_info') sessionName = entry.name || undefined; } catch {}
  }
}
// Like Pi, nothing is written before the conversation has a message: a name set earlier is
// held and written with the first message.
let heldInfo = [];
function writeEntry(entry) {
  require('node:fs').mkdirSync(require('node:path').dirname(sessionFile), { recursive: true });
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
}
function saveMessage(role, content) {
  if (!sessionFile) return;
  for (const entry of heldInfo) writeEntry(entry);
  heldInfo = [];
  writeEntry({ role, content });
}
// Pi's set_session_name: the name with line breaks turned into spaces and trimmed, appended to
// the session file as a session_info entry (where `pi --resume` reads it).
function saveSessionName(name) {
  if (!sessionFile) return;
  const entry = { type: 'session_info', timestamp: new Date().toISOString(), name };
  if (existsSync(sessionFile)) writeEntry(entry);
  else heldInfo.push(entry);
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

// With RAILYARD_FAKE_LOG_REQUESTS=1, each RPC request's type and settings are logged too (never
// a prompt's text), so tests can check the model and thinking level a call used.
function logRequest(request) {
  if (process.env.RAILYARD_FAKE_LOG_REQUESTS !== '1') return;
  const { type, provider, modelId, level, customInstructions, outputPath } = request;
  log({ request: { type, ...(provider ? { provider } : {}), ...(modelId ? { modelId } : {}), ...(level ? { level } : {}),
    // K2: whether compact got instructions, and where export_html was told to write (a path, never content).
    ...(customInstructions !== undefined ? { instructions: true } : {}), ...(outputPath ? { outputPath } : {}),
    // K3: the command a "/name args" prompt names (never the rest of the message).
    ...(type === 'prompt' && /^\/(\S+)/u.test(request.message ?? '') ? { slash: /^\/(\S+)/u.exec(request.message)[1] } : {}) } });
}
// K2: what Pi's own session RPCs report. The last assistant reply, token totals and a count of
// compactions, as Pi's get_last_assistant_text, get_session_stats and compact would.
let lastAssistantText = null;
let compactions = 0;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// "Let AI write it": a prompt starting with runner/commit-message.cjs's instruction gets a commit
// message back. RAILYARD_FAKE_COMMIT_MESSAGE replaces the reply, RAILYARD_FAKE_COMMIT_DELAY_MS
// delays it (default 50), and RAILYARD_FAKE_COMMIT_FAIL=1 makes the turn fail as a provider error
// would. Like Pi, a run without --no-session leaves a session file in the agent folder.
const COMMIT_INSTRUCTION = 'Write a git commit message for the uncommitted changes below.';
async function commitMessageTurn(request) {
  respond(request, { disposition: 'started' });
  if (!args.includes('--no-session')) {
    const folder = join(agentDir(), 'sessions', 'railyard-fake-commit');
    require('node:fs').mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, `${process.pid}.jsonl`), `${JSON.stringify({ role: 'user', bytes: request.message.length })}\n`);
  }
  if (process.env.RAILYARD_FAKE_LOG_REQUESTS === '1') {
    log({ commitPrompt: { bytes: Buffer.byteLength(request.message), cut: request.message.includes('was cut at 64 KiB') } });
  }
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.RAILYARD_FAKE_COMMIT_DELAY_MS || 50)));
  if (process.env.RAILYARD_FAKE_COMMIT_FAIL === '1') {
    send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
    send({ type: 'agent_settled', aborted: false });
    return;
  }
  const files = /^Changed files \((\d+)\):$/mu.exec(request.message)?.[1] ?? '0';
  const reply = process.env.RAILYARD_FAKE_COMMIT_MESSAGE
    ?? `\`\`\`\nfeat: update the project files\n\nWritten by the fake Pi from ${files} changed ${files === '1' ? 'file' : 'files'}.\n\`\`\``;
  const middle = Math.ceil(reply.length / 2);
  for (const delta of [reply.slice(0, middle), reply.slice(middle)]) {
    if (delta) send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
  }
  send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  send({ type: 'agent_settled', aborted: false });
}

async function handle(request) {
  logRequest(request);
  if (request.type === 'prompt' && typeof request.message === 'string' && request.message.startsWith(COMMIT_INSTRUCTION)) return commitMessageTurn(request);
  switch (request.type) {
    case 'get_available_models':
      if (process.env.RAILYARD_FAKE_RPC === 'malformed') return process.stdout.write('not-json\n');
      return respond(request, { models });
    case 'get_state': return respond(request, { model: currentModel, ...(sessionName ? { sessionName } : {}) });
    case 'set_session_name': {
      const name = String(request.name ?? '').replace(/[\r\n]+/gu, ' ').trim();
      if (!name) return send({ id: request.id, type: 'response', command: request.type, success: false, error: 'Session name cannot be empty' });
      sessionName = name;
      log({ sessionName });
      saveSessionName(name);
      return respond(request);
    }
    case 'cycle_model': {
      if (cycleModels.length <= 1) return respond(request, null);
      const index = cycleModels.findIndex((model) => model.provider === currentModel?.provider && model.id === currentModel?.id);
      currentModel = cycleModels[(index + 1) % cycleModels.length];
      return respond(request, { model: currentModel, isScoped: scopedModels.length > 0 });
    }
    case 'set_model':
      currentModel = models.find((model) => model.provider === request.provider && model.id === request.modelId) ?? currentModel;
      return respond(request, { model: currentModel });
    case 'get_commands': return respond(request, { commands: piCommands() });
    case 'get_available_thinking_levels': return respond(request, { levels: ['low', 'medium', 'high'] });
    case 'set_thinking_level': return respond(request);
    // K2: Pi's session RPCs behind the app's slash commands. RAILYARD_FAKE_COMPACT_DELAY_MS
    // delays compact; RAILYARD_FAKE_COMPACT_FAIL=1 makes it fail as Pi does with nothing to compact.
    case 'compact': {
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.RAILYARD_FAKE_COMPACT_DELAY_MS || 20)));
      if (process.env.RAILYARD_FAKE_COMPACT_FAIL === '1' || messages === 0) return send({ id: request.id, type: 'response', command: request.type, success: false, error: 'Nothing to compact' });
      compactions++;
      const tokensBefore = usage.input + usage.output;
      return respond(request, { summary: `Summary ${compactions}${request.customInstructions ? ' (focused)' : ''}`, firstKeptEntryId: 'entry-1', tokensBefore, estimatedTokensAfter: Math.round(tokensBefore / 4),
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } }, details: {} });
    }
    case 'get_session_stats': {
      const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      return respond(request, { sessionFile: sessionFile ?? '/tmp/fake-session.jsonl', sessionId: sessionIndex >= 0 ? args[sessionIndex + 1] : 'none',
        userMessages: messages, assistantMessages: messages, toolCalls: messages, toolResults: messages, totalMessages: messages * 4,
        tokens: { ...usage, total }, cost: Math.round(total * 0.0003 * 100) / 100, contextUsage: { tokens: Math.round(total / (compactions + 1)), contextWindow: 200000, percent: Math.round(total / (compactions + 1) / 2000) } });
    }
    case 'export_html': {
      const path = request.outputPath || join(process.cwd(), `pi-session-${Date.now()}.html`);
      try { require('node:fs').writeFileSync(path, `<!doctype html><title>Pi session</title><p>${messages} messages</p>\n`); } catch (error) {
        return send({ id: request.id, type: 'response', command: request.type, success: false, error: error.message });
      }
      return respond(request, { path });
    }
    case 'get_last_assistant_text': return respond(request, { text: lastAssistantText });
    case 'prompt': {
      // K3: an extension command runs in Pi itself: "handled", with no turn.
      const extension = /^\/(\S+)/u.exec(request.message)?.[1];
      if (extension && extensionNames.includes(extension)) {
        log({ extensionCommand: extension });
        return respond(request, { disposition: 'handled' });
      }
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
        // A provider error with Pi's own reason, like Azure's on `dev` when its settings were only in
        // .bashrc. RAILYARD_FAKE_ERROR_MESSAGE replaces the reason.
        if (request.message === 'simulate provider error') {
          await new Promise((resolve) => setTimeout(resolve, Number(process.env.RAILYARD_FAKE_DELAY_MS || 100)));
          const errorMessage = process.env.RAILYARD_FAKE_ERROR_MESSAGE ?? AZURE_ERROR;
          send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage } });
          send({ type: 'agent_settled', aborted: false });
          active = false;
          return;
        }
        // RAILYARD_FAKE_REQUIRE_ENV=<NAME,...>: like an Azure model whose settings Pi reads from its
        // environment, every prompt fails with Pi's own error while one of them is missing.
        const missing = (process.env.RAILYARD_FAKE_REQUIRE_ENV ?? '').split(',').filter((key) => key && !process.env[key]);
        if (missing.length) {
          await new Promise((resolve) => setTimeout(resolve, Number(process.env.RAILYARD_FAKE_DELAY_MS || 100)));
          send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: missing.includes('AZURE_OPENAI_BASE_URL') ? AZURE_ERROR : `${missing[0]} is required.` } });
          send({ type: 'agent_settled', aborted: false });
          active = false;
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
        // With RAILYARD_FAKE_HOLD_FILE, the turn stays open after its text until that file exists,
        // so a test can do something while a turn is running without racing a timer.
        const hold = process.env.RAILYARD_FAKE_HOLD_FILE;
        while (hold && !existsSync(hold)) {
          if (cancelled()) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        if (cancelled()) return;
        saveMessage('assistant', text);
        lastAssistantText = text;
        usage.input += 1000 + request.message.length;
        usage.output += text.length;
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
