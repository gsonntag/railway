// railyard-relay: `connect` bridges an SSH session to the relay daemon, `daemon` runs the
// daemon itself, `version` prints the bundle's version and protocol, and `pi-setup` reads,
// exports or applies this host's Pi setup (relay/pi-setup.cjs) without the daemon.
const { PROTOCOL_VERSION } = require('./protocol.cjs');
const { RELAY_VERSION } = require('./version.cjs');

async function main(argv, script) {
  const command = argv[0];
  if (command === 'version') {
    process.stdout.write(`${JSON.stringify({ version: RELAY_VERSION, protocol: PROTOCOL_VERSION })}\n`);
    return;
  }
  if (command === 'connect') {
    await require('./connect.cjs').connect({ script });
    return;
  }
  if (command === 'pi-setup') {
    await require('./pi-setup.cjs').main(argv.slice(1));
    return;
  }
  if (command === 'daemon') {
    const { RelayDaemon } = require('./daemon.cjs');
    const daemon = new RelayDaemon({ followStdio: true, script });
    process.on('SIGTERM', () => daemon.shutdown('SIGTERM'));
    process.on('SIGINT', () => daemon.shutdown('SIGINT'));
    process.on('SIGHUP', () => {});
    const crash = (error) => {
      daemon.crash(error);
      process.exit(1);
    };
    process.on('uncaughtException', crash);
    process.on('unhandledRejection', crash);
    if (!(await daemon.start())) process.exit(0); // Another daemon already runs for this user.
    return;
  }
  process.stderr.write('Usage: railyard-relay connect | daemon | pi-setup | version\n');
  process.exitCode = 2;
}

module.exports = { main };
if (require.main === module) main(process.argv.slice(2), __filename).catch((error) => {
  process.stderr.write(`railyard-relay: ${error?.message ?? 'failed'}\n`);
  process.exit(1);
});
