const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  inspect: (hostId) => ipcRenderer.invoke('local:inspect', hostId),
  checkAuth: (modelId, hostId) => ipcRenderer.invoke('local:check-auth', modelId, hostId),
  thinkingLevels: (modelId, hostId) => ipcRenderer.invoke('local:thinking-levels', modelId, hostId),
  chooseProject: () => ipcRenderer.invoke('local:choose-project'),
  startSession: (options) => ipcRenderer.invoke('local:start-session', options),
  prompt: (options) => ipcRenderer.invoke('local:prompt', options),
  stopSession: (sessionId) => ipcRenderer.invoke('local:stop-session', sessionId),
  // J: a name given by hand, by session ID. Main cleans and saves it, and tells Pi (or the relay).
  renameSession: (sessionId, name) => ipcRenderer.invoke('local:rename-session', sessionId, name),
  // K2: the app's slash commands, by session ID, a command name and its arguments (never a path:
  // /export's file is chosen in main's save dialog, or by the host's relay).
  runCommand: (sessionId, command, args) => ipcRenderer.invoke('local:run-command', sessionId, command, args),
  // K2: /new on this computer: a project ID for a session's folder, found by main.
  projectFromSession: (sessionId) => ipcRenderer.invoke('local:project-from-session', sessionId),
  listCommands: (sessionId) => ipcRenderer.invoke('local:list-commands', sessionId),
  listSessions: () => ipcRenderer.invoke('local:list-sessions'),
  loadSession: (sessionId) => ipcRenderer.invoke('local:load-session', sessionId),
  openSession: (sessionId, hostId) => ipcRenderer.invoke('local:open-session', sessionId, hostId),
  // A1: by session ID only. Archiving keeps every file; it only hides the session.
  archiveSession: (sessionId) => ipcRenderer.invoke('local:archive-session', sessionId),
  unarchiveSession: (sessionId) => ipcRenderer.invoke('local:unarchive-session', sessionId),
  hosts: Object.freeze({
    list: () => ipcRenderer.invoke('hosts:list'),
    add: (alias, label) => ipcRenderer.invoke('hosts:add', alias, label),
    remove: (hostId, confirm) => ipcRenderer.invoke('hosts:remove', hostId, confirm),
    connect: (hostId) => ipcRenderer.invoke('hosts:connect', hostId),
    disconnect: (hostId) => ipcRenderer.invoke('hosts:disconnect', hostId),
    listDirectories: (hostId, path) => ipcRenderer.invoke('hosts:list-directories', hostId, path),
    setAutoReconnect: (hostId, enabled) => ipcRenderer.invoke('hosts:set-auto-reconnect', hostId, enabled),
    setExtensions: (hostId, enabled) => ipcRenderer.invoke('hosts:set-extensions', hostId, enabled),
    planPiSetupCopy: (hostId, direction) => ipcRenderer.invoke('hosts:plan-pi-setup-copy', hostId, direction),
    applyPiSetupCopy: (token, choices) => ipcRenderer.invoke('hosts:apply-pi-setup-copy', token, choices),
    cancelPiSetupCopy: (token) => ipcRenderer.invoke('hosts:cancel-pi-setup-copy', token),
    scanHostKey: (hostId) => ipcRenderer.invoke('hosts:scan-host-key', hostId),
    acceptHostKey: (hostId) => ipcRenderer.invoke('hosts:accept-host-key', hostId),
    cancelHostKey: (hostId) => ipcRenderer.invoke('hosts:cancel-host-key', hostId),
    enableLinger: (hostId) => ipcRenderer.invoke('hosts:enable-linger', hostId),
    reloadEnvironment: (hostId) => ipcRenderer.invoke('hosts:reload-environment', hostId),
    testPi: (hostId) => ipcRenderer.invoke('hosts:test-pi', hostId),
    removeRailyard: (hostId, confirm) => ipcRenderer.invoke('hosts:remove-railyard', hostId, confirm),
    // H5: a terminal tab running an assisted fix's command, by host ID and fix ID only.
    openFixTerminal: (hostId, fix, cols, rows) => ipcRenderer.invoke('hosts:open-fix-terminal', hostId, fix, cols, rows),
    terminals: (hostId) => ipcRenderer.invoke('hosts:terminals', hostId),
    closeTerminal: (hostId, terminalId) => ipcRenderer.invoke('hosts:close-terminal', hostId, terminalId),
  }),
  // Terminals are opened by session ID, or by host ID in the host's home folder (E2); main or
  // the host's relay finds the folder. Nothing here takes a path.
  terminals: Object.freeze({
    open: (sessionId, cols, rows) => ipcRenderer.invoke('terminals:open', sessionId, cols, rows),
    openHome: (hostId, cols, rows) => ipcRenderer.invoke('terminals:open-home', hostId, cols, rows),
    listHome: (hostId) => ipcRenderer.invoke('terminals:list-home', hostId),
    attachHome: (hostId, terminalId) => ipcRenderer.invoke('terminals:attach-home', hostId, terminalId),
    // A remote session's terminals keep running on its host: list them, and attach to one.
    list: (sessionId) => ipcRenderer.invoke('terminals:list', sessionId),
    attach: (sessionId, terminalId) => ipcRenderer.invoke('terminals:attach', sessionId, terminalId),
    input: (terminalId, data) => ipcRenderer.invoke('terminals:input', terminalId, data),
    resize: (terminalId, cols, rows) => ipcRenderer.invoke('terminals:resize', terminalId, cols, rows),
    ack: (terminalId, count) => ipcRenderer.invoke('terminals:ack', terminalId, count),
    busy: (terminalId) => ipcRenderer.invoke('terminals:busy', terminalId),
    close: (terminalId) => ipcRenderer.invoke('terminals:close', terminalId),
    onEvent: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('An event callback is required.');
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('terminals:event', listener);
      return () => ipcRenderer.removeListener('terminals:event', listener);
    },
  }),
  // git for the Diff tab, by session ID; main finds the folder. Only a view name, a base branch
  // name and a commit message go with it.
  git: Object.freeze({
    status: (sessionId, base) => ipcRenderer.invoke('git:status', sessionId, base),
    diff: (sessionId, view, base) => ipcRenderer.invoke('git:diff', sessionId, view, base),
    branches: (sessionId) => ipcRenderer.invoke('git:branches', sessionId),
    commit: (sessionId, message) => ipcRenderer.invoke('git:commit', sessionId, message),
    push: (sessionId) => ipcRenderer.invoke('git:push', sessionId),
    // "Let AI write it": main finds the session's model and diff. The request ID (made up by the
    // renderer) lets this window cancel it.
    commitMessage: (sessionId, requestId) => ipcRenderer.invoke('git:commit-message', sessionId, requestId),
    cancelCommitMessage: (requestId) => ipcRenderer.invoke('git:cancel-commit-message', requestId),
  }),
  onEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('An event callback is required.');
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('local:event', listener);
    return () => ipcRenderer.removeListener('local:event', listener);
  },
});

contextBridge.exposeInMainWorld('railyard', api);

// Railyard is one page and never navigates, not even within the page. Cancel every navigation the
// page starts (link, form, script, meta refresh, hash or history change) before it begins: Chromium
// commits about:blank without asking main. This listener lives in the preload's isolated world, so
// the page's scripts cannot remove it. Main still refuses and undoes navigations on its side.
navigation.addEventListener('navigate', (event) => {
  if (event.cancelable) event.preventDefault();
});
