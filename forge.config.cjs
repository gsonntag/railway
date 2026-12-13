module.exports = {
  packagerConfig: {
    asar: true,
    appBundleId: 'com.railyardworkspace.preview',
    // Vite has already bundled the renderer and the main process uses only built-ins.
    ignore: (path) => !/^(?:$|\/package\.json$|\/dist(?:\/|$)|\/electron(?:$|\/(?:main|preload|local-server|bridge-guard|session-store|ipc-handlers|ssh-host|hosts|pi-setup-copy)\.cjs$)|\/runner(?:$|\/pi-(?:runner|setup)\.cjs$)|\/relay(?:$|\/(?:client|protocol)\.cjs$)|\/dist-relay(?:$|\/railyard-relay\.(?:cjs|json)$))/.test(path),
  },
};
