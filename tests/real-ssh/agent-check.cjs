// Checks that a forwarded SSH agent never reaches the relay or Pi, even when the ssh
// configuration asks for agent forwarding. Uses a throwaway agent and key in the host.sh folder.
//   node tests/real-ssh/agent-check.cjs <config folder> <host>
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { SshHost, SSH_OPTIONS } = require('../../electron/ssh-host.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [configDir, alias] = process.argv.slice(2);
const agentSock = join(configDir, 'agent.sock');
const config = join(configDir, 'ssh_config.forward');
fs.writeFileSync(config, `${fs.readFileSync(join(configDir, 'ssh_config'), 'utf8').replace('IdentityAgent none', `IdentityAgent ${agentSock}`)}  ForwardAgent yes\n`);
const agent = execFileSync('ssh-agent', ['-s', '-a', agentSock], { encoding: 'utf8' });
const agentPid = Number(/SSH_AGENT_PID=(\d+)/u.exec(agent)[1]);
const env = { ...process.env, SSH_AUTH_SOCK: agentSock };
execFileSync('ssh-add', ['-q', join(configDir, 'id')], { env });
const ssh = (options, command) => execFileSync('ssh', [...options, '-F', config, '--', alias, command], { encoding: 'utf8', env }).trim();
const docker = (command) => execFileSync('docker', ['exec', alias, 'sh', '-c', command], { encoding: 'utf8' }).trim();
const results = {};

(async () => {
  try {
    docker('pkill -u railyard -f "[r]ailyard-relay"; rm -rf /home/railyard/.railyard; true');
    // The configuration really forwards the agent for a plain ssh…
    results.plainSsh = ssh(['-T', '-o', 'BatchMode=yes'], 'echo "${SSH_AUTH_SOCK:-none}"');
    assert.notEqual(results.plainSsh, 'none', 'the test configuration forwards the agent');
    // …but not with Railyard's options.
    results.railyardSsh = ssh(SSH_OPTIONS, 'echo "${SSH_AUTH_SOCK:-none}"');
    assert.equal(results.railyardSsh, 'none');

    // Through Railyard's SshHost: install, start the relay, run a Pi session, then read the
    // environment of the relay daemon and of every Pi process on the host.
    process.env.SSH_AUTH_SOCK = agentSock;
    const host = new SshHost({ id: 'agent', alias, relay: buildRelay(), configFile: config });
    await host.connect();
    await host.request('start_session', { sessionId: 'agent-check', cwd: '~', modelId: 'test/test-model', thinkingLevel: 'low' }, 60_000);
    await host.request('prompt', { sessionId: 'agent-check', turnId: 'turn-1', message: 'Agent check', modelId: 'test/test-model', thinkingLevel: 'low' }, 60_000);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const pids = docker('pgrep -u railyard -f "railyard-relay.cjs daemon|/usr/local/bin/pi" || true').split('\n').filter(Boolean);
    assert.ok(pids.length >= 2, `the daemon and a Pi worker are running (${pids.join(',')})`);
    results.processes = pids.map((pid) => {
      const names = docker(`tr '\\0' '\\n' < /proc/${pid}/environ | cut -d= -f1`).split('\n');
      return { command: docker(`tr '\\0' ' ' < /proc/${pid}/cmdline`).slice(0, 80), sshVariables: names.filter((name) => name.startsWith('SSH_')) };
    });
    for (const process of results.processes) assert.deepEqual(process.sshVariables, [], `${process.command} has no SSH_ variables`);
    host.close();
    docker('pkill -u railyard -f "[r]ailyard-relay"; rm -rf /home/railyard/.railyard /home/railyard/.pi/agent/sessions/railyard-fake; true');
    console.log(JSON.stringify(results, null, 2));
  } finally {
    try { process.kill(agentPid); } catch {}
    fs.rmSync(config, { force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
