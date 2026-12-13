function assertWorkspaceFrame(event, window) {
  const frame = event.senderFrame;
  if (!window || event.sender !== window.webContents || frame !== event.sender.mainFrame) reject();
  try {
    const url = new URL(frame.url);
    if (url.protocol !== 'railyard:' || url.host !== 'workspace' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) reject();
  } catch {
    reject();
  }
}

function reject() {
  throw new Error('This request is not available to this window.');
}

module.exports = { assertWorkspaceFrame };
