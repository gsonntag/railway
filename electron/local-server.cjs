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

  async closeSessions() {
    this.projects.clear();
    await super.closeSessions();
  }
}

module.exports = { LocalServer, PiRpc, CATALOG_ARGS, workerArgs, buildPath, isSupportedVersion, sessionTitle, validateId, canonicalDirectory };
