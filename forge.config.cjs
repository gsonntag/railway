// node-pty is the one native module. Forge's own rebuild works only on modules copied with
// their sources (binding.gyp), and the allowlist below copies just the runtime files, so the
// prePackage hook rebuilds node-pty in place for the Electron version being packaged.
const ELECTRON_VERSION = require('electron/package.json').version;

// The node-pty files the main process loads at runtime on macOS and Linux.
const NODE_PTY = String.raw`\/node_modules(?:$|\/node-pty(?:$|\/(?:package\.json$|lib(?:$|\/(?:index|interfaces|types|terminal|unixTerminal|utils|eventEmitter2)\.js$)|build(?:$|\/Release(?:$|\/(?:pty\.node|spawn-helper)$)))))`;
// node-pty for macOS hosts, copied next to the relay by npm run build (electron/relay-pty.cjs):
// read as data and uploaded, never loaded here.
const RELAY_PTY = String.raw`\/node-pty(?:$|\/(?:package\.json$|lib(?:$|\/(?:index|interfaces|types|terminal|unixTerminal|utils|eventEmitter2)\.js$)|prebuilds(?:$|\/darwin-(?:arm64|x64)(?:$|\/(?:pty\.node|spawn-helper)$))))`;
// Vite has already bundled the renderer; the main process uses built-ins and node-pty.
const ALLOWED = new RegExp(String.raw`^(?:$|\/package\.json$|\/dist(?:\/|$)|\/electron(?:$|\/(?:main|preload|local-server|bridge-guard|session-store|ipc-handlers|terminal-handlers|git-handlers|session-folder|ssh-host|host-setup|host-node|host-pi|hosts|pi-setup-copy|remote-terminals|host-fixes|host-assist|host-maintenance|navigation-guard|relay-pty)\.cjs$|\/pi-release\.json$)|\/runner(?:$|\/(?:pi-runner|pi-setup|terminal|git|commit-message)\.cjs$)|\/relay(?:$|\/(?:client|protocol)\.cjs$)|\/dist-relay(?:$|\/railyard-relay\.(?:cjs|json)$|${RELAY_PTY})|${NODE_PTY})`);

module.exports = {
  packagerConfig: {
    // The native module (and macOS's spawn-helper) is loaded or run from outside the archive.
    asar: { unpack: '**/node_modules/node-pty/build/Release/*' },
    appBundleId: 'com.railyardworkspace.preview',
    ignore: (path) => !ALLOWED.test(path),
  },
  hooks: {
    prePackage: async (_config, _platform, arch) => {
      const { rebuild } = await import('@electron/rebuild');
      await rebuild({ buildPath: __dirname, electronVersion: ELECTRON_VERSION, arch, onlyModules: ['node-pty'], force: true });
    },
  },
};
