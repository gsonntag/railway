// Finds a session's local project folder from its ID alone, for the side panel's terminals and
// Diff tab. The renderer never sends a folder: main reads it from the session cache, or from the
// running Pi session for one not saved yet, and refuses when there is none.
const { validateSessionId } = require('./session-store.cjs');
const { canonicalDirectory } = require('../runner/pi-runner.cjs');

/**
 * @param {object} options
 * @param {{ get(id: string): any }} [options.store] the session cache
 * @param {{ sessions?: Map<string, { cwd?: string }> }} [options.server] the local Pi runner
 * @param {{ remote: string, none: string }} options.messages what to say for a remote session,
 *   and for a session with no folder yet
 */
function createFolderLookup({ store, server, messages }) {
  return async function sessionFolder(sessionId) {
    validateSessionId(sessionId);
    const saved = store?.get(sessionId);
    if (saved && saved.host?.kind !== 'local') throw new Error(messages.remote);
    const recorded = saved?.cwd ?? server?.sessions?.get(sessionId)?.cwd;
    // No folder means no access: never fall back to another folder such as HOME.
    if (typeof recorded !== 'string' || !recorded) throw new Error(messages.none);
    const directory = await canonicalDirectory(recorded);
    if (directory !== recorded) throw new Error('That project folder is unavailable.');
    return directory;
  };
}

module.exports = { createFolderLookup };
