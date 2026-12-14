// The local host's backend: the shared Pi runner, plus project folders chosen in the
// desktop app's folder dialog. The renderer refers to a folder only by its project ID.
const { randomUUID } = require('node:crypto');
const { PiRunner, PiRpc, CATALOG_ARGS, workerArgs, buildPath, isSupportedVersion, sessionTitle, validateId, canonicalDirectory } = require('../runner/pi-runner.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

class LocalServer extends PiRunner {
  constructor(options) {
    super(options);
    this.projects = new Map();
  }

  async selectProject(path) {
    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    const directory = await canonicalDirectory(path);
    const id = randomUUID();
    this.projects.set(id, directory);
    return { id, path: directory };
  }

  async resolveDirectory({ projectId }, saved) {
    if (projectId === undefined) {
      // A saved session: the folder comes from the cache, never from the renderer.
      if (!saved || saved.host?.kind !== 'local') throw new Error('Choose a project folder before starting a session.');
      const directory = await canonicalDirectory(saved.cwd);
      if (directory !== saved.cwd) throw new Error('That project folder is unavailable. Choose it again and retry.');
      return directory;
    }
    const selectedDirectory = this.projects.get(projectId);
    if (!selectedDirectory) throw new Error('Choose a project folder before starting a session.');
    const directory = await canonicalDirectory(selectedDirectory);
    if (saved && saved.cwd !== directory) throw new Error('A session cannot change its project folder.');
    return directory;
  }

  // K2: /new on this computer: a project ID for a session's folder (its running Pi's, or the
  // one saved for it), so a new session can start there. The window never sends the path.
  async projectFromSession(sessionId) {
    validateId(sessionId, 'session');
    const saved = this.store?.get(sessionId);
    const folder = this.sessions.get(sessionId)?.cwd ?? (saved?.host?.kind === 'local' ? saved.cwd : undefined);
    if (!folder) throw new Error('This session is not saved.');
    return this.selectProject(folder);
  }

  // K2: a slash command for a session here. /export asks main's save dialog where to write
  // (chooseExportPath, suggested from the session's title); nothing reaches Pi when it is cancelled.
  async runSessionCommand(sessionId, command, args, chooseExportPath) {
    if (command !== 'export') return this.runCommand(sessionId, command, args);
    validateId(sessionId, 'session');
    if (!this.sessions.has(sessionId)) throw new Error('This Pi session has stopped. Send your message again to restart it.');
    if (typeof chooseExportPath !== 'function') throw new Error('Exporting is not available here.');
    const title = this.store?.get(sessionId)?.title ?? this.pendingNames.get(sessionId) ?? 'Pi session';
    const outputPath = await chooseExportPath(exportFileName(title));
    if (!outputPath) return { cancelled: true };
    return this.runCommand(sessionId, 'export', { ...args, outputPath });
  }

  async closeSessions() {
    this.projects.clear();
    await super.closeSessions();
  }
}

// A file name for a session's export: its title without characters file systems refuse.
function exportFileName(title) {
  const name = String(title).replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/gu, '-').replace(/^[.\s-]+|[\s-]+$/gu, '').slice(0, 100).trim();
  return `${name || 'Pi session'}.html`;
}

module.exports = { exportFileName, LocalServer, PiRpc, CATALOG_ARGS, workerArgs, buildPath, isSupportedVersion, sessionTitle, validateId, canonicalDirectory };
