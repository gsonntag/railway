// Railyard's Pi runner: starts Pi, speaks its RPC, translates Pi events into Railyard
// events, stops turns and checks sign-in. Plain CommonJS with only Node's standard
// library, so the desktop app's local host and the remote relay share it.
const { spawn, execFile } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { promisify } = require('node:util');
const { access, readdir, realpath, stat } = require('node:fs/promises');
const { constants } = require('node:fs');
const { delimiter, dirname, isAbsolute, join } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { cleanErrorMessage, cleanSessionName, cleanCommandResult, cleanPiCommands, sessionCommandArgs } = require('../relay/protocol.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const execFileAsync = promisify(execFile);
const MIN_PI_VERSION = [1, 9, 1];
const TOOLS = 'read,bash,edit,write,grep,find,ls';
// K3: session workers load Pi's prompt templates and skills (a project's own only when Pi
// trusts its folder; Railyard never approves one). Extensions load only when the host's
// setting is on; MCP never. The catalog only reads models, so it loads no templates or skills,
// but it loads extensions with the setting on, since an extension can add models.
const baseArgs = (extensions) => ['--mode', 'rpc', ...(extensions ? [] : ['--no-extensions']), '--no-mcp', '--tools', TOOLS];
// The model catalog never saves a Pi session. Session workers save to Pi's
// normal per-project session folder under the Railyard session ID.
const catalogArgs = (extensions = false) => ['--no-session', ...baseArgs(extensions), '--no-skills', '--no-prompt-templates'];
const CATALOG_ARGS = catalogArgs();
const workerArgs = (sessionId, extensions = false) => ['--session-id', sessionId, ...baseArgs(extensions)];
// Pi's dialogs from an extension (select, confirm, input, editor) wait for an answer that
// Railyard has no UI for: each is cancelled at once, so Pi never hangs on one.
const EXTENSION_DIALOGS = new Set(['select', 'confirm', 'input', 'editor']);
const TITLE_LENGTH = 44;
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const STOPPED_SESSION = 'This Pi session has stopped. Send your message again to restart it.';
const SAFE_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
// K2: a manual compaction asks the model for a summary of the whole conversation.
const COMPACT_TIMEOUT_MS = 15 * 60_000;
const BUSY_COMPACT = 'Pi is working on this session. Try /compact when it finishes.';

class PiRpc {
  constructor(executable, cwd, env, onEvent = () => {}, args = CATALOG_ARGS) {
    this.onEvent = onEvent;
    this.pending = new Map();
    this.sequence = 0;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.closed = false;
    this.closePromise = null;
    this.process = spawn(executable, [...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.process.stdout.on('data', (chunk) => this.read(chunk));
    // Pi's diagnostics can include user and provider data. Keep stderr drained but private.
    this.process.stderr.resume();
    this.process.on('error', () => this.fail(new Error('Could not start Pi.')));
    this.process.on('close', () => {
      this.closed = true;
      this.fail(new Error('The Pi process exited.'));
      this.onEvent({ type: 'exit' });
    });
  }

  read(chunk) {
    this.buffer += this.decoder.write(chunk);
    if (Buffer.byteLength(this.buffer) > MAX_RECORD_BYTES && !this.buffer.includes('\n')) {
      this.process.kill();
      this.fail(new Error('Pi returned an invalid response.'));
      return;
    }
    let end;
    while ((end = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, end).replace(/\r$/u, '');
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      let record;
      try { record = JSON.parse(line); } catch {
        this.process.kill();
        this.fail(new Error('Pi returned an invalid response.'));
        return;
      }
      if (record.type === 'response' && typeof record.id === 'string') {
        const pending = this.pending.get(record.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(record.id);
        if (record.success) pending.resolve(record.data);
        else {
          // Pi's own reason, cleaned, for callers that show it (such as /compact); never logged.
          const error = new Error('Pi could not complete that request.');
          error.piError = cleanErrorMessage(record.error);
          pending.reject(error);
        }
      } else if (record.type === 'extension_ui_request' && typeof record.id === 'string' && EXTENSION_DIALOGS.has(record.method)) {
        if (this.process.stdin.writable) this.process.stdin.write(`${JSON.stringify({ type: 'extension_ui_response', id: record.id, cancelled: true })}\n`, () => {});
      } else if (typeof record.type === 'string') {
        this.onEvent(record);
      }
    }
    if (Buffer.byteLength(this.buffer) > MAX_RECORD_BYTES) {
      this.process.kill();
      this.fail(new Error('Pi returned an invalid response.'));
    }
  }

  request(type, args = {}, timeout = 30_000) {
    if (this.closed || !this.process.stdin.writable) return Promise.reject(new Error('The Pi process is not running.'));
    const id = `railyard-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Pi did not respond in time.'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(`${JSON.stringify({ id, type, ...args })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Could not communicate with Pi.'));
      });
    });
  }

  fail(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = new Promise((resolve) => {
      if (this.closed) return resolve();
      let forceTimer;
      const finish = () => { clearTimeout(timer); clearTimeout(forceTimer); resolve(); };
      const timer = setTimeout(() => {
        this.process.kill('SIGTERM');
        forceTimer = setTimeout(() => { this.process.kill('SIGKILL'); finish(); }, 1_000);
        forceTimer.unref();
      }, 1_500);
      timer.unref();
      this.process.once('close', finish);
      this.process.stdin.end();
    });
    return this.closePromise;
  }
}

class PiRunner {
  constructor({ executablePath = process.env.RAILYARD_PI_PATH, env = process.env, platform = process.platform, emit = () => {}, store = null, extensions = false } = {}) {
    this.executablePath = executablePath;
    this.env = { ...env, PATH: buildPath(env.PATH) };
    this.platform = platform;
    this.emit = emit;
    // Optional session cache (electron/session-store.cjs). Main records into it
    // from the same Pi events it forwards to the renderer.
    this.store = store;
    this.sessions = new Map();
    this.startingSessions = new Set();
    this.startingPromises = new Map();
    this.cancelledStarts = new Set();
    this.cancelledPrompts = new Set();
    // J: names given by hand to sessions that run but are not saved yet (a draft's first send).
    this.pendingNames = new Map();
    this.workers = new Set();
    this.closing = false;
    this.catalog = null;
    this.models = [];
    this.inspectPromise = null;
    this.catalogQueue = Promise.resolve();
    this.catalogGeneration = 0;
    // K3: whether Pi loads extensions on this host (the host's setting, off by default).
    this.extensions = extensions === true;
  }

  // K3: turns extensions on or off. The catalog is read again, and each idle session's Pi stops
  // so its next start uses the setting; working sessions pick it up when their Pi next starts.
  async setExtensions(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Invalid setting.');
    if (enabled === this.extensions) return { changed: false };
    this.extensions = enabled;
    for (const sessionId of [...this.sessions.keys()]) await this.releaseSession(sessionId).catch(() => false);
    await this.resetCatalog();
    return { changed: true };
  }

  // K3: Pi's own commands for a running session, read when its Pi started. Empty otherwise.
  listCommands(sessionId) {
    validateId(sessionId, 'session');
    const session = this.sessions.get(sessionId);
    return { commands: session?.commands ? session.commands.map((command) => ({ ...command })) : [] };
  }

  // Pi's get_commands, cleaned, plus the project's own templates and skills that Pi left out
  // because it does not trust the folder: shown as needing approval in Pi, never offered.
  async readCommands(worker, directory) {
    let data;
    try { data = await worker.request('get_commands', {}, 10_000); } catch { return []; }
    const commands = cleanPiCommands(data, { extensions: this.extensions });
    const projectLoaded = Array.isArray(data?.commands) && data.commands.some((command) => command?.sourceInfo?.scope === 'project');
    if (projectLoaded) return commands;
    const offered = new Set(commands.map(({ name }) => name.toLowerCase()));
    for (const name of await projectResources(directory)) {
      if (offered.has(name.toLowerCase())) continue;
      offered.add(name.toLowerCase());
      commands.push({ name, description: '', source: name.startsWith('skill:') ? 'skill' : 'prompt', needsApproval: true });
    }
    return cleanPiCommands({ commands }, { extensions: this.extensions, keepApproval: true });
  }

  // Forgets the cached model catalog and closes its Pi process, so the next inspect() starts
  // Pi again and reads the current setup (after a Pi setup copy). Session processes are left
  // alone. A catalog that a load running now is about to create is dropped too.
  async resetCatalog() {
    const generation = ++this.catalogGeneration;
    const loading = this.inspectPromise;
    this.inspectPromise = null;
    await loading?.catch(() => {});
    await this.withCatalog(async () => {
      const catalog = this.catalog;
      if (!catalog || catalog.generation >= generation) return;
      this.catalog = null;
      await catalog.close();
    });
  }

  async inspect() {
    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    if (this.platform !== 'darwin' && this.platform !== 'linux') {
      return { status: 'unsupported', message: 'The local Pi runner supports macOS and Ubuntu Linux.' };
    }
    if (this.inspectPromise) return this.inspectPromise;
    this.inspectPromise = this.loadCatalog().catch((error) => {
      this.inspectPromise = null;
      throw error;
    });
    return this.inspectPromise;
  }

  async loadCatalog() {
    const executable = await findPi(this.executablePath, this.env.PATH);
    if (!executable) return { status: 'missing', message: `Pi was not found. Install Pi or set RAILYARD_PI_PATH, then restart ${PRODUCT_NAME}.` };

    let version;
    try {
      const result = await execFileAsync(executable, ['--version'], { env: this.env, timeout: 10_000, windowsHide: true, maxBuffer: 16_384 });
      version = String(result.stdout).trim();
    } catch {
      throw new Error(`${PRODUCT_NAME} could not run Pi. Check the Pi executable and restart the app.`);
    }
    if (!isSupportedVersion(version)) {
      return { status: 'unsupported', version, message: `Pi ${version || 'version unknown'} is not supported. Install Pi 1.9.1 or newer.` };
    }

    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    const catalog = new PiRpc(executable, homedir(), this.env, () => {}, catalogArgs(this.extensions));
    catalog.generation = this.catalogGeneration;
    this.track(catalog);
    this.catalog = catalog;
    try {
      const [data, state] = await Promise.all([
        catalog.request('get_available_models'),
        catalog.request('get_state'),
      ]);
      if (!Array.isArray(data?.models)) throw new Error('Pi did not return a model list.');
      const available = data.models.filter(validModel).map(toUiModel);
      const availableById = new Map(available.map((model) => [model.id, model]));
      const cycle = await catalog.request('cycle_model');
      if (cycle?.isScoped === true) {
        const scoped = [];
        const seen = new Set();
        let next = cycle.model;
        for (let index = 0; next && index < available.length; index++) {
          const id = modelId(next);
          if (seen.has(id)) break;
          const model = availableById.get(id);
          if (!model) break;
          scoped.push(model);
          seen.add(id);
          const result = await catalog.request('cycle_model');
          if (result?.isScoped !== true) break;
          next = result.model;
        }
        const currentId = validModel(state?.model) ? modelId(state.model) : undefined;
        const currentIndex = scoped.findIndex(({ id }) => id === currentId);
        this.models = currentIndex > 0 ? [...scoped.slice(currentIndex), ...scoped.slice(0, currentIndex)] : scoped;
      } else if (cycle?.isScoped === false) {
        this.models = available;
      } else if (available.length === 1) {
        this.models = available;
      } else {
        const current = validModel(state?.model) ? availableById.get(modelId(state.model)) : undefined;
        this.models = current ? [current] : [];
      }
      if (!this.models.length) {
        return { status: 'no-models', version, models: [], message: `Pi has no models in its current scope. Enable models in Pi and restart ${PRODUCT_NAME}.` };
      }
      return { status: 'ready', version, models: this.models };
    } catch {
      await catalog.close();
      this.catalog = null;
      throw new Error(`${PRODUCT_NAME} could not read Pi’s model list. Check the Pi installation and restart the app.`);
    }
  }

  async thinkingLevels(modelId) {
    const model = this.models.find(({ id }) => id === modelId);
    if (!model || !this.catalog) throw new Error('Choose a model provided by Pi.');
    return this.withCatalog(async () => {
      const [provider, modelName] = splitModelId(modelId);
      await this.catalog.request('set_model', { provider, modelId: modelName });
      const result = await this.catalog.request('get_available_thinking_levels');
      const levels = Array.isArray(result?.levels) ? result.levels.filter((level) => SAFE_EFFORTS.has(level)) : [];
      if (!levels.length) throw new Error('Pi did not return thinking levels for this model.');
      return levels;
    });
  }

  track(worker) {
    this.workers.add(worker);
    worker.process.once('close', () => this.workers.delete(worker));
  }

  withCatalog(operation) {
    const next = this.catalogQueue.then(operation, operation);
    this.catalogQueue = next.catch(() => {});
    return next;
  }

  async checkAuth(modelId) {
    const model = this.models.find(({ id }) => id === modelId);
    if (!model) throw new Error('Choose a model provided by Pi.');
    const executable = this.catalog?.process.spawnfile || await findPi(this.executablePath, this.env.PATH);
    if (!executable) throw new Error(`Pi was not found. Install Pi or set RAILYARD_PI_PATH, then restart ${PRODUCT_NAME}.`);
    try {
      const result = await execFileAsync(executable, ['auth', 'check', '--model', modelId, '--json'], {
        env: this.env, timeout: 20_000, windowsHide: true, maxBuffer: 32_768,
      });
      const auth = JSON.parse(String(result.stdout).trim());
      if (auth.status === 'not_ready') return { status: 'not_ready', provider: model.provider };
      if (auth.status === 'invalid') return { status: 'invalid', provider: model.provider };
      if (auth.status !== 'ready') return { status: 'invalid', provider: model.provider };
      if (auth.authType === 'oauth') return { status: 'ready', provider: model.provider, source: 'sign-in' };
      if (auth.authType === 'api_key') return { status: 'ready', provider: model.provider, source: 'api-key' };
      return { status: 'invalid', provider: model.provider };
    } catch (error) {
      try {
        const auth = JSON.parse(String(error.stdout ?? '').trim());
        if (auth.status === 'not_ready') return { status: 'not_ready', provider: model.provider };
      } catch {}
      return { status: 'invalid', provider: model.provider };
    }
  }

  // The saved record for a session, if any. A saved session keeps its folder and its name.
  savedSession(sessionId) {
    return this.store?.get(sessionId);
  }

  // Resolves the folder a session runs in. The base runner takes an explicit `cwd`, or the
  // folder saved for the session; LocalServer replaces this so the renderer never names a path.
  async resolveDirectory({ cwd }, saved) {
    if (saved) {
      const directory = await canonicalDirectory(saved.cwd);
      if (directory !== saved.cwd) throw new Error('That project folder is unavailable. Choose it again and retry.');
      if (cwd !== undefined && (await canonicalDirectory(cwd)) !== directory) throw new Error('A session cannot change its project folder.');
      return directory;
    }
    if (cwd === undefined) throw new Error('Choose a project folder before starting a session.');
    return canonicalDirectory(cwd);
  }

  // Stops an idle session's Pi process without reporting it as a failure. Pi saved the
  // session, so a later startSession with the same ID resumes it.
  async releaseSession(sessionId) {
    validateId(sessionId, 'session');
    const session = this.sessions.get(sessionId);
    if (!session || session.activeTurn || session.configuring || session.compacting) return false;
    this.sessions.delete(sessionId);
    await session.worker.close();
    return true;
  }

  // J: the name the user gave a session by hand, if any. A saved session's is in the cache.
  manualName(sessionId) {
    const saved = this.store?.get(sessionId);
    if (saved?.titleSource === 'manual') return saved.title;
    return this.pendingNames.get(sessionId);
  }

  // J: renames a session by hand. A saved session's name goes into the cache; a session that
  // runs but is not saved yet keeps it until its first message is recorded. Pi gets it now if
  // it runs for the session, else the next time it starts for it (createSession).
  async renameSession(sessionId, name) {
    validateId(sessionId, 'session');
    const title = cleanSessionName(name);
    if (title === undefined) throw new Error('Enter a session name.');
    if (this.store?.get(sessionId)) this.store.renameSession(sessionId, title);
    else if (this.sessions.has(sessionId) || this.startingSessions.has(sessionId)) this.pendingNames.set(sessionId, title);
    else throw new Error('This session is not saved.');
    await this.sendName(sessionId, title);
    return { title };
  }

  // Gives Pi a session's name if Pi runs for it. Pi writes it to its session file, where
  // `pi --resume` reads it. Returns whether Pi took it.
  async sendName(sessionId, title) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.named = true;
    return session.worker.request('set_session_name', { name: title }).then(() => true, () => false);
  }

  // The host recorded with a new saved session.
  hostRecord() {
    return { kind: 'local' };
  }

  hasSession(sessionId) {
    return this.sessions.has(sessionId);
  }

  isWorking(sessionId) {
    const session = this.sessions.get(sessionId);
    return Boolean(session?.activeTurn || session?.configuring || session?.compacting);
  }

  // K2: one of the app's slash commands for a running session, through Pi's RPC. Never a
  // message to the model. /model and /thinking change a running Pi now; when Pi is not running
  // (or is busy) they report applied: false and the next prompt sets them as it always does.
  // An export's outputPath comes from main's save dialog or the relay, never from the window.
  async runCommand(sessionId, command, args = {}) {
    validateId(sessionId, 'session');
    const { outputPath, ...rest } = args ?? {};
    const checked = sessionCommandArgs(command, rest);
    const session = this.sessions.get(sessionId);
    if (command === 'model' || command === 'thinking') {
      if (command === 'model' && !this.models.some(({ id }) => id === checked.modelId)) throw new Error('Choose a model provided by Pi.');
      if (!session || session.activeTurn || session.configuring || session.compacting) return { applied: false };
      if (command === 'model') {
        const [provider, modelName] = splitModelId(checked.modelId);
        await session.worker.request('set_model', { provider, modelId: modelName });
        return { applied: true, modelId: checked.modelId };
      }
      const levels = await session.worker.request('get_available_thinking_levels');
      if (!Array.isArray(levels?.levels) || !levels.levels.includes(checked.level)) throw new Error('The selected thinking level is not supported by this model.');
      await session.worker.request('set_thinking_level', { level: checked.level });
      return { applied: true, level: checked.level };
    }
    if (!session) throw new Error(STOPPED_SESSION);
    if (command === 'compact') {
      if (session.activeTurn || session.configuring || session.compacting) throw new Error(BUSY_COMPACT);
      session.compacting = true;
      try {
        const result = await session.worker.request('compact', checked.instructions ? { customInstructions: checked.instructions } : {}, COMPACT_TIMEOUT_MS)
          .catch((error) => { throw new Error(error?.piError ? `Pi could not compact this conversation: ${error.piError}` : 'Pi could not compact this conversation.'); });
        return cleanCommandResult('compact', result);
      } finally { session.compacting = false; }
    }
    if (command === 'stats') {
      const stats = await session.worker.request('get_session_stats');
      return cleanCommandResult('stats', { ...stats, messages: { user: stats?.userMessages, assistant: stats?.assistantMessages, toolCalls: stats?.toolCalls } });
    }
    if (command === 'export') {
      if (typeof outputPath !== 'string' || !isAbsolute(outputPath) || outputPath.includes('\0')) throw new Error('Choose where to save the export.');
      const result = await session.worker.request('export_html', { outputPath }, 120_000);
      return cleanCommandResult('export', { path: typeof result?.path === 'string' ? result.path : outputPath });
    }
    return cleanCommandResult('copy', await session.worker.request('get_last_assistant_text'));
  }

  async startSession(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid session options.');
    validateId(options.sessionId, 'session');
    if (this.startingSessions.has(options.sessionId)) throw new Error('This Pi session is already starting.');
    this.startingSessions.add(options.sessionId);
    const pending = this.createSession(options);
    this.startingPromises.set(options.sessionId, pending);
    try { return await pending; }
    finally {
      this.startingSessions.delete(options.sessionId);
      this.startingPromises.delete(options.sessionId);
      this.cancelledStarts.delete(options.sessionId);
    }
  }

  async createSession(options) {
    const { sessionId, modelId, thinkingLevel } = options;
    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    const model = this.models.find(({ id }) => id === modelId);
    if (!model) throw new Error('Choose a model provided by Pi.');
    if (!SAFE_EFFORTS.has(thinkingLevel)) throw new Error('Choose a supported thinking level.');
    const saved = this.savedSession(sessionId);
    const directory = await this.resolveDirectory(options, saved);
    if (this.sessions.has(sessionId)) {
      const existing = this.sessions.get(sessionId);
      if (existing.cwd !== directory) throw new Error('A session cannot change its project folder.');
      return { sessionId };
    }
    const auth = await this.checkAuth(modelId);
    if (this.cancelledStarts.delete(sessionId)) throw new Error('Pi session startup was stopped.');
    if (auth.status !== 'ready') {
      const issue = auth.status === 'not_ready' ? 'Pi is not signed in for this model. Sign in or add a key in Pi, then retry.' : 'Pi could not verify credentials for this model. Check its sign-in and retry.';
      throw new Error(issue);
    }
    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    const executable = this.catalog?.process.spawnfile || await findPi(this.executablePath, this.env.PATH);
    if (!executable) throw new Error(`Pi was not found. Install Pi or set RAILYARD_PI_PATH, then restart ${PRODUCT_NAME}.`);
    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    const worker = new PiRpc(executable, directory, this.env, (event) => this.handleEvent(sessionId, event), workerArgs(sessionId, this.extensions));
    this.track(worker);
    try {
      const available = await worker.request('get_available_models');
      if (!available?.models?.some((item) => item.provider === model.provider && item.id === modelId.slice(modelId.indexOf('/') + 1))) {
        throw new Error('The selected model is no longer available. Refresh Pi setup and try again.');
      }
      const [provider, modelName] = splitModelId(modelId);
      await worker.request('set_model', { provider, modelId: modelName });
      const levels = await worker.request('get_available_thinking_levels');
      if (!Array.isArray(levels?.levels) || !levels.levels.includes(thinkingLevel)) {
        throw new Error('The selected thinking level is not supported by this model.');
      }
      // A resumed Pi session keeps the name it was given on its first message. A name given by
      // hand (J) that Pi does not have yet, because Pi was not running then, is sent now.
      const state = await worker.request('get_state').catch(() => null);
      const manual = this.manualName(sessionId);
      if (manual && state?.sessionName !== manual) await worker.request('set_session_name', { name: manual }).catch(() => {});
      const named = Boolean(manual) || Boolean(saved) || (typeof state?.sessionName === 'string' && state.sessionName.length > 0);
      const commands = await this.readCommands(worker, directory);
      if (this.cancelledStarts.delete(sessionId)) throw new Error('Pi session startup was stopped.');
      this.sessions.set(sessionId, { worker, cwd: directory, named, commands, activeTurn: null, hasPrompt: false, configuring: false, stopRequested: false, stopping: false, turnFailed: false, turnError: undefined, authenticatedModels: new Set([modelId]) });
      return { sessionId };
    } catch (error) {
      await worker.close();
      throw error;
    }
  }

  async prompt(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid prompt options.');
    const { sessionId, turnId, message, modelId, thinkingLevel, delivery } = options;
    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    validateId(sessionId, 'session');
    if (this.cancelledPrompts.delete(sessionId)) return { accepted: false, aborted: true };
    validateId(turnId, 'turn');
    if (typeof message !== 'string' || !message.trim() || message.length > 100_000) throw new Error('Enter a message under 100,000 characters.');
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(STOPPED_SESSION);
    if (session.activeTurn || session.configuring) throw new Error('Pi is already working on this session.');
    if (session.compacting) throw new Error('Pi is compacting this session. Send your message when it finishes.');
    if (!this.models.some(({ id }) => id === modelId)) throw new Error('Choose a model provided by Pi.');
    if (!SAFE_EFFORTS.has(thinkingLevel)) throw new Error('Choose a supported thinking level.');
    if (delivery !== undefined && delivery !== 'next' && delivery !== 'queued') throw new Error('Invalid message delivery.');

    session.activeTurn = turnId;
    // Collects this turn's output until Pi accepts the prompt and it can be recorded.
    session.record = { turnId, text: '', activity: 'Working…', recorded: false, final: null };
    session.hasPrompt = true;
    session.configuring = true;
    session.stopRequested = false;
    session.turnFailed = false;
    session.turnError = undefined;
    try {
      if (!session.authenticatedModels.has(modelId)) {
        const auth = await this.checkAuth(modelId);
        if (auth.status !== 'ready') throw new Error(auth.status === 'not_ready'
          ? 'Pi is not signed in for this model. Sign in or add a key in Pi, then retry.'
          : 'Pi could not verify credentials for this model. Check its sign-in and retry.');
        session.authenticatedModels.add(modelId);
      }

      const [provider, modelName] = splitModelId(modelId);
      await session.worker.request('set_model', { provider, modelId: modelName });
      const levels = await session.worker.request('get_available_thinking_levels');
      if (!Array.isArray(levels?.levels) || !levels.levels.includes(thinkingLevel)) throw new Error('The selected thinking level is not supported by this model.');
      await session.worker.request('set_thinking_level', { level: thinkingLevel });
      if (session.stopRequested) {
        session.activeTurn = null;
        this.emit({ type: 'settled', sessionId, turnId, aborted: true, failed: false });
        return { accepted: false, aborted: true };
      }

      session.configuring = false;
      const startedAt = new Date().toISOString();
      const accepted = await session.worker.request('prompt', { message }, 15_000);
      this.recordAccepted(sessionId, session, { turnId, message, modelId, thinkingLevel, delivery, startedAt });
      // K3: Pi ran an extension command itself ("handled"): no turn starts and none settles.
      if (accepted?.disposition === 'handled' && session.activeTurn === turnId) {
        session.activeTurn = null;
        this.recordSettled(sessionId, session, turnId, 'done', 'idle');
        this.emit({ type: 'settled', sessionId, turnId, aborted: false, failed: false });
      }
      if (!session.named) {
        session.named = true;
        session.worker.request('set_session_name', { name: this.manualName(sessionId) ?? sessionTitle(message) }).catch(() => {});
      }
      return { accepted: true };
    } catch (error) {
      if (session.activeTurn === turnId) {
        session.activeTurn = null;
        session.turnFailed = true;
      }
      throw error;
    } finally {
      session.configuring = false;
      session.stopRequested = false;
    }
  }

  async stopSession(sessionId) {
    validateId(sessionId, 'session');
    const session = this.sessions.get(sessionId);
    if (!session && this.startingSessions.has(sessionId)) {
      this.cancelledStarts.add(sessionId);
      return { stopped: true };
    }
    // K2: a compaction runs to its end; Stop is for turns.
    if (session?.compacting && !session.activeTurn) return { stopped: false };
    if (session && !session.activeTurn && !session.hasPrompt) {
      this.sessions.delete(sessionId);
      this.cancelledPrompts.add(sessionId);
      await session.worker.close();
      return { stopped: true };
    }
    if (!session?.activeTurn) return { stopped: false };
    if (session.configuring) {
      session.stopRequested = true;
      return { stopped: true };
    }
    if (session.stopping) return { stopped: true };
    session.stopping = true;
    try {
      await session.worker.request('abort', {}, 60_000);
      return { stopped: true };
    } finally { session.stopping = false; }
  }

  recordAccepted(sessionId, session, { turnId, message, modelId, thinkingLevel, delivery, startedAt }) {
    const record = session.record;
    if (!this.store || record?.turnId !== turnId) return;
    try {
      const fields = { modelId, effort: thinkingLevel, state: record.final?.state ?? 'working' };
      // A name given by hand before the first message (J) is kept, not replaced by the message.
      const manual = this.manualName(sessionId);
      if (this.store.get(sessionId)) this.store.updateSession(sessionId, fields);
      else this.store.createSession({ id: sessionId, host: this.hostRecord(), title: manual ?? sessionTitle(message), ...(manual ? { titleSource: 'manual' } : {}), cwd: session.cwd, ...fields });
      this.pendingNames.delete(sessionId);
      this.store.addTurn(sessionId, {
        id: turnId, prompt: message, modelId, modelName: this.models.find(({ id }) => id === modelId)?.name ?? modelId,
        effort: thinkingLevel, ...(delivery ? { delivery } : {}), text: record.text, activity: record.activity,
        status: record.final?.status ?? 'active', startedAt, ...(record.final ? { settledAt: record.final.settledAt } : {}),
        ...(record.final?.errorMessage ? { errorMessage: record.final.errorMessage } : {}),
      });
      record.recorded = true;
      // Railyard closed this session while Pi was accepting the prompt.
      if (session.closedByRailyard) this.store.interruptSession(sessionId);
    } catch {}
  }

  // Records a turn's final status and the session's last known state.
  // errorMessage is Pi's own error for a failed turn, already cleaned.
  recordSettled(sessionId, session, turnId, status, state, errorMessage) {
    const record = session.record;
    if (!this.store || record?.turnId !== turnId) return;
    const settledAt = new Date().toISOString();
    const error = errorMessage ? { errorMessage } : {};
    if (!record.recorded) {
      record.final = { status, state, settledAt, ...error };
      return;
    }
    try {
      this.store.updateTurn(sessionId, turnId, { status, activity: record.activity, settledAt, ...error });
      this.store.updateSession(sessionId, { state });
    } catch {}
  }

  handleEvent(sessionId, event) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const turnId = session.activeTurn;
    const record = turnId && session.record?.turnId === turnId ? session.record : null;
    if (event.type === 'message_update' && turnId) {
      const update = event.assistantMessageEvent;
      if (update?.type === 'text_delta' && typeof update.delta === 'string') {
        if (record) {
          record.text += update.delta;
          if (record.recorded) try { this.store.appendText(sessionId, turnId, update.delta); } catch {}
        }
        this.emit({ type: 'text', sessionId, turnId, text: update.delta });
      }
    } else if (event.type === 'tool_execution_start' && turnId && typeof event.toolName === 'string') {
      const label = `Using ${safeToolName(event.toolName)}`;
      if (record) {
        record.activity = label;
        if (record.recorded) try { this.store.updateTurn(sessionId, turnId, { activity: label }, { flush: false }); } catch {}
      }
      this.emit({ type: 'activity', sessionId, turnId, label });
    } else if (event.type === 'message_end' && event.message?.role === 'assistant' && turnId) {
      if (event.message.stopReason === 'error') {
        session.turnFailed = true;
        // Pi's own reason, for example "Azure OpenAI base URL is required…". The last one wins.
        session.turnError = cleanErrorMessage(event.message.errorMessage) ?? session.turnError;
      }
    } else if (event.type === 'agent_settled' && turnId) {
      const aborted = event.aborted === true;
      const failed = session.turnFailed;
      const errorMessage = !aborted && failed ? session.turnError : undefined;
      session.activeTurn = null;
      session.stopping = false;
      session.turnFailed = false;
      session.turnError = undefined;
      this.recordSettled(sessionId, session, turnId, aborted ? 'stopped' : failed ? 'error' : 'done', aborted ? 'stopped' : failed ? 'failed' : 'idle', errorMessage);
      this.emit({ type: 'settled', sessionId, turnId, aborted, failed, ...(errorMessage ? { errorMessage } : {}) });
    } else if (event.type === 'exit') {
      // Forget the dead process: the next message starts Pi again and resumes the
      // saved Pi session by ID. An exit while idle loses nothing, so it is not a failure.
      this.sessions.delete(sessionId);
      if (turnId) {
        session.activeTurn = null;
        session.stopping = false;
        this.recordSettled(sessionId, session, turnId, 'error', 'failed');
        this.emit({ type: 'settled', sessionId, turnId, aborted: false, failed: true });
      }
      this.emit({ type: 'exit', sessionId });
    }
  }

  async closeSessions() {
    for (const sessionId of this.startingSessions) this.cancelledStarts.add(sessionId);
    const pending = [...this.startingPromises.values()];
    const workers = [...this.workers].filter((worker) => worker !== this.catalog);
    // Work stopped by closing is recorded as interrupted, not as a failure.
    for (const [sessionId, session] of this.sessions) {
      session.closedByRailyard = true;
      if (session.activeTurn && session.record?.recorded) try { this.store.interruptSession(sessionId); } catch {}
    }
    this.sessions.clear();
    this.cancelledPrompts.clear();
    this.pendingNames.clear();
    await Promise.all(workers.map((worker) => worker.close()));
    await Promise.allSettled(pending);
    this.cancelledStarts.clear();
  }

  // Last resort when the process is about to die: kill every Pi process at once, synchronously.
  killAll() {
    for (const worker of this.workers) {
      try { worker.process.kill('SIGKILL'); } catch {}
    }
  }

  async close() {
    this.closing = true;
    await this.closeSessions();
    await Promise.all([...this.workers].map((worker) => worker.close()));
    this.workers.clear();
    this.catalog = null;
    this.store?.close();
  }
}

function validModel(model) {
  return model && typeof model.id === 'string' && model.id.length > 0 && typeof model.provider === 'string' && model.provider.length > 0;
}

function modelId(model) {
  return `${model.provider}/${model.id}`;
}

function toUiModel({ id, name, provider }) {
  return { id: `${provider}/${id}`, name: typeof name === 'string' && name ? name : id, provider };
}

function splitModelId(id) {
  const index = id.indexOf('/');
  if (index < 1 || index === id.length - 1) throw new Error('Choose a model provided by Pi.');
  return [id.slice(0, index), id.slice(index + 1)];
}

function sessionTitle(prompt) {
  return prompt.trim().split('\n')[0].slice(0, TITLE_LENGTH) || 'New session';
}

function validateId(id, name) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9](?:[\w-]{0,78}[A-Za-z0-9])?$/u.test(id)) throw new Error(`Invalid ${name} identifier.`);
}

async function canonicalDirectory(value) {
  if (typeof value !== 'string' || !value || value.length > 4096) throw new Error('Choose a project folder before sending a message.');
  try {
    const path = await realpath(value);
    if (!(await stat(path)).isDirectory()) throw new Error('Choose a project folder before sending a message.');
    return path;
  } catch {
    throw new Error('That project folder is unavailable. Choose it again and retry.');
  }
}

function isSupportedVersion(value) {
  const match = /(?:^|\D)(\d+)\.(\d+)\.(\d+)(?:\D|$)/u.exec(value);
  if (!match) return false;
  const version = match.slice(1).map(Number);
  for (let i = 0; i < 3; i++) {
    if (version[i] > MIN_PI_VERSION[i]) return true;
    if (version[i] < MIN_PI_VERSION[i]) return false;
  }
  return true;
}

function buildPath(current = '') {
  const home = homedir();
  const paths = [
    current,
    join(home, '.pi', 'agent', 'bin'), join(home, '.local', 'bin'), join(home, '.bun', 'bin'),
    join(home, '.npm-global', 'bin'), join(home, 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
  ].filter(Boolean);
  return [...new Set(paths.join(delimiter).split(delimiter))].join(delimiter);
}

async function findPi(override, searchPath) {
  const candidates = override ? [override] : [
    ...searchPath.split(delimiter).map((directory) => join(directory, 'pi')),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function safeToolName(name) {
  return /^[a-zA-Z0-9_-]{1,32}$/u.test(name) ? name : 'tool';
}

// K3: the names of a project folder's own prompt templates and skills, the ones Pi loads only
// from a folder it trusts: <cwd>/.pi/prompts/*.md, <cwd>/.pi/skills/<name>/SKILL.md, and
// .agents/skills/<name>/SKILL.md in the folder or a parent (not the one in the home folder).
// Only names are read, never a file's contents.
async function projectResources(directory) {
  const names = [];
  const list = async (dir) => { try { return (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)); } catch { return []; } };
  const skills = async (dir) => {
    for (const entry of await list(dir)) {
      if (entry.isDirectory() && await access(join(dir, entry.name, 'SKILL.md')).then(() => true, () => false)) names.push(`skill:${entry.name}`);
    }
  };
  for (const entry of await list(join(directory, '.pi', 'prompts'))) {
    if (entry.isFile() && entry.name.endsWith('.md')) names.push(entry.name.slice(0, -3));
  }
  await skills(join(directory, '.pi', 'skills'));
  const home = homedir();
  for (let dir = directory, depth = 0; depth < 64; depth++) {
    if (dir !== home) await skills(join(dir, '.agents', 'skills'));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return names;
}

module.exports = { PiRunner, PiRpc, findPi, MIN_PI_VERSION, SAFE_EFFORTS, CATALOG_ARGS, catalogArgs, workerArgs, buildPath, isSupportedVersion, sessionTitle, validateId, canonicalDirectory };
