const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  inspect: () => ipcRenderer.invoke('local:inspect'),
  checkAuth: (modelId) => ipcRenderer.invoke('local:check-auth', modelId),
  thinkingLevels: (modelId) => ipcRenderer.invoke('local:thinking-levels', modelId),
  chooseProject: () => ipcRenderer.invoke('local:choose-project'),
  startSession: (options) => ipcRenderer.invoke('local:start-session', options),
  prompt: (options) => ipcRenderer.invoke('local:prompt', options),
  stopSession: (sessionId) => ipcRenderer.invoke('local:stop-session', sessionId),
  listSessions: () => ipcRenderer.invoke('local:list-sessions'),
  loadSession: (sessionId) => ipcRenderer.invoke('local:load-session', sessionId),
  onEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('An event callback is required.');
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('local:event', listener);
    return () => ipcRenderer.removeListener('local:event', listener);
  },
});

contextBridge.exposeInMainWorld('railyard', api);
