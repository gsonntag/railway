// A host's setup as an ordered list of steps (docs/host-setup-plan.md, H1). Each step has:
//   check(ctx)  read-only. Resolves when the step is fine, throws a HostError (with its code
//               and the message the window shows) when it is not, or returns NEEDS_FIX when an
//               automatic fix exists and has not run yet.
//   fix(ctx)    automatic only. Runs only in a full run, after which the check runs again.
//   action      for one-click and assisted fixes: what the window offers. `available: false`
//               marks the ones a later goal adds; until then the window offers Retry. It may
//               be a function of (alias, error), when the fix depends on the failure. Each
//               available one has a `description` of what will happen.
// The runner reports each step's progress, so the host row can show a checklist.
//
// Everything a step runs on the host is one of SshHost's fixed scripts or commands, sent over
// stdin with validated values only. The probe (the R4 host check) runs once per run and is
// shared by every step that reads from it, so a full run makes the same ssh calls as before.
const { HostError, checkPlatform, checkLinger, checkRelayFolder, relayFolderState } = require('./ssh-host.cjs');
const { describeNode, checkNodeBuild } = require('./host-node.cjs');
const { describePi } = require('./host-pi.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const NEEDS_FIX = Symbol('needs fix');
// What a check that needs a running relay reports in a checks-only run, which starts nothing.
const NEEDS_RELAY = Symbol('needs relay');

// Probe failures that belong to the host key and sign-in steps; any other (unreachable,
// timeout, no ssh) is the reach step's.
const LATER_PROBE_CODES = new Set(['host_key', 'host_key_changed', 'auth']);

// ctx.probe() runs the host check once per run; its failure is kept so each of the first
// three steps can tell whether the failure is its own.
async function probeError(ctx) {
  try {
    await ctx.probe();
    return null;
  } catch (error) {
    if (error instanceof HostError) return error;
    throw error;
  }
}

const STEPS = [
  {
    id: 'reach', label: 'Reach the host', resolution: 'explain',
    async check(ctx) {
      const error = await probeError(ctx);
      // A host-key or sign-in failure means ssh did reach the host: those are the next steps.
      if (error && !LATER_PROBE_CODES.has(error.code)) throw error;
    },
  },
  {
    id: 'host_key', label: 'Host key', resolution: 'one-click',
    // H4: an unknown key can be trusted with one click, after the user compares its
    // fingerprint. A CHANGED key never can: only the assisted removal of the old key is offered.
    action: (alias, error) => error?.code === 'host_key_changed'
      ? { id: 'remove_host_key', kind: 'assisted', label: 'Remove the old host key', available: true, ...(error.command ? { command: error.command } : {}),
        description: `Only if you know ${alias} was reinstalled or its key was replaced: run this command in a terminal to remove the old key from this computer's known_hosts, then check again. ${PRODUCT_NAME} then shows the new key's fingerprint for you to compare.` }
      : { id: 'accept_host_key', kind: 'one-click', label: 'Check and trust the host key…', available: true,
        description: `${PRODUCT_NAME} fetches ${alias}'s host key and shows its fingerprint. Nothing is trusted until you compare it with the host's and accept it; then ${PRODUCT_NAME} adds that key to the known_hosts file ssh uses.` },
    async check(ctx) {
      const error = await probeError(ctx);
      if (error?.code === 'host_key') throw error;
      if (error?.code === 'host_key_changed') {
        // Reads ssh's configuration only (ssh -G), to show the exact command.
        const failure = new HostError(error.message, error.code);
        failure.command = await ctx.ssh.hostKeyRemoval?.();
        throw failure;
      }
    },
  },
  {
    // H5: a refused key is fixed in a terminal the user types in: ssh-copy-id (the password
    // once), ssh-add (a key's passphrase), or ssh-keygen when there is no key. A host that takes
    // no keys, or asks for a code after the key, can only be explained.
    id: 'sign_in', label: 'SSH sign-in', resolution: 'assisted',
    action: (alias, error) => signInAction(alias, error),
    async check(ctx) {
      const error = await probeError(ctx);
      if (error?.code !== 'auth') return;
      const help = ctx.ssh.signInHelp ? await ctx.ssh.signInHelp(error.methods).catch(() => null) : null;
      const failure = new HostError(help?.explain === 'no_keys_accepted' ? noKeysMessage(ctx.alias) : error.message, error.code);
      if (help) failure.signIn = help;
      throw failure;
    },
  },
  {
    id: 'platform', label: 'Platform', resolution: 'explain',
    async check(ctx) {
      const values = await ctx.probe();
      checkPlatform(ctx.alias, values);
      // H6: where Railyard would have to install Node.js, the platform must have an official
      // build (CPU, musl/Alpine), each with its own message. A usable Node.js needs none.
      if (!ctx.ssh.findNode?.(values)) checkNodeBuild(ctx.alias, values, HostError);
    },
  },
  {
    // H2: the SSH PATH's Node.js if new enough, else the newest found in the version managers
    // and usual folders (electron/host-node.cjs); finding one needs no fix. Otherwise the fix
    // installs Railyard's own, after the check has made sure it can (platform, tar, space).
    id: 'node', label: 'Node.js', resolution: 'automatic',
    async check(ctx) {
      const values = await ctx.probe();
      const node = ctx.ssh.findNode(values);
      if (node) return { note: describeNode(node) };
      ctx.ssh.nodeInstallPlan(values);
      return NEEDS_FIX;
    },
    async fix(ctx) {
      await ctx.ssh.installNode(await ctx.probe());
      // The later steps look again: a Pi that needs Node.js may only now run.
      ctx.reprobe();
    },
  },
  {
    // H3: a supported Pi found anywhere in the search list (electron/host-pi.cjs) is used as
    // is. Otherwise the fix updates an old Pi in place when it updates itself, waiting while a
    // Pi turn runs on the host, or installs Railyard's own. The check makes sure one of them
    // can work (Node.js new enough, disk space) before anything changes.
    id: 'pi', label: 'Pi', resolution: 'automatic',
    async check(ctx) {
      const values = await ctx.probe();
      const pi = ctx.ssh.findPi(values);
      if (pi) return { note: describePi(pi, ctx.alias, values.home) };
      // Without Node.js yet (a checks-only run on a host that will get Railyard's), Railyard
      // can only say it will do this when it connects.
      if (ctx.ssh.node) ctx.ssh.piPlan(values);
      return NEEDS_FIX;
    },
    async fix(ctx) {
      await ctx.ssh.fixPi(await ctx.probe(), { onWait: (note) => ctx.note(note), stopIfCancelled: ctx.stopIfCancelled });
    },
  },
  {
    id: 'linger', label: 'Keep work running after logout', resolution: 'one-click',
    action: (alias) => ({ id: 'enable_linger', kind: 'one-click', label: `Keep work running after you log out of ${alias}`, available: true,
      description: `Runs "loginctl enable-linger" on ${alias}, without sudo, so the relay and Pi keep running after you log out or ${PRODUCT_NAME} disconnects. "loginctl disable-linger" there undoes it.` }),
    async check(ctx) { checkLinger(ctx.alias, await ctx.probe()); },
  },
  {
    // H6: a relay folder the user owns that others can access is closed automatically (chmod
    // go-rwx) and the step says so. One that is not a folder or is another user's is explained
    // and never touched.
    id: 'relay_files', label: 'Relay folder', resolution: 'automatic',
    async check(ctx) {
      const values = await ctx.probe();
      const state = relayFolderState(values);
      if (state === 'open' && !ctx.folderFixed && ctx.ssh.fixRelayFolder) return NEEDS_FIX;
      checkRelayFolder(ctx.alias, values);
      if (ctx.folderFixed) return { note: `Closed ~/.railyard/relay on ${ctx.alias} to other users (others could read it).` };
      return undefined;
    },
    async fix(ctx) {
      await ctx.ssh.fixRelayFolder();
      ctx.folderFixed = true;
      ctx.reprobe();
    },
  },
  {
    id: 'relay_install', label: 'Install the relay', resolution: 'automatic',
    async check(ctx) {
      await ctx.probe();
      return ctx.ssh.facts?.relay === ctx.ssh.relay?.version ? undefined : NEEDS_FIX;
    },
    async fix(ctx) {
      const { uploaded } = await ctx.ssh.install();
      ctx.uploaded = uploaded;
    },
  },
  {
    id: 'relay_start', label: 'Start the relay', resolution: 'automatic',
    async check(ctx) {
      if (ctx.ssh.connected) return undefined;
      return ctx.checksOnly ? NEEDS_RELAY : NEEDS_FIX;
    },
    // H6: a relay that doesn't start is started once more, then explained with relay.log's end.
    async fix(ctx) { ctx.hello = await (ctx.ssh.startRelay ?? ctx.ssh.openRelay).call(ctx.ssh, ctx.stopIfCancelled); },
  },
  {
    // Needs the relay connection: Pi is asked over it which models it has and whether it is
    // signed in. That is why it runs after the relay starts.
    id: 'pi_signin', label: 'Pi sign-in', resolution: 'one-click',
    action: (alias, error) => ({ id: 'copy_pi_setup', kind: 'one-click', label: 'Copy Pi setup from this computer…', available: true,
      description: `Shows which of this computer's Pi providers and models can be copied to ${alias}. Nothing is copied until you choose; then ${PRODUCT_NAME} checks Pi there again.`,
      ...(error?.loginCommand ? { secondary: { id: 'pi_login', kind: 'assisted', label: `Sign in to ${error.provider} on ${alias}…`, available: true, command: error.loginCommand,
        description: `Or sign in with your ${error.provider} account on ${alias}: a terminal here runs Pi's own sign-in there. You type or open what it asks for; ${PRODUCT_NAME} doesn't see it. When it finishes, ${PRODUCT_NAME} checks Pi again.` } } : {}) }),
    async check(ctx) {
      if (!ctx.ssh.connected) return NEEDS_RELAY;
      try {
        ctx.runtime = await ctx.ssh.verifyPi();
      } catch (error) {
        // H5: an account sign-in is assisted: "pi auth login <provider>" on the host, in a terminal.
        if (error?.code === 'pi_signin' && error.provider && ctx.ssh.assistedCommand) {
          error.loginCommand = await ctx.ssh.assistedCommand('pi_login', { provider: error.provider, piPath: ctx.ssh.pi?.path ?? null, nodePath: ctx.ssh.node?.path ?? null })
            .then((command) => command.display, () => null);
        }
        throw error;
      }
      return undefined;
    },
  },
];

const STEP_IDS = STEPS.map(({ id }) => id);

const noKeysMessage = (alias) => `${alias} asks for a password or a code at every sign-in and does not accept an SSH key alone, so ${PRODUCT_NAME} can't connect to it. Ask ${alias}'s administrator to allow SSH keys without a second factor (PubkeyAuthentication yes and no AuthenticationMethods that require a code in sshd_config), then run "ssh-copy-id ${alias}" in a terminal and retry.`;

// The sign-in step's fix (H5), from SshHost.signInHelp: the assisted command to open in a
// terminal, plus ssh-add when the agent holds no keys. null: explain only.
function signInAction(alias, error) {
  const help = error?.signIn;
  if (!help) return { id: 'copy_ssh_key', kind: 'assisted', label: 'Set up key sign-in…', available: false };
  if (!help.primary || !help.command) return null;
  const secondary = help.secondary && help.secondaryCommand ? { id: help.secondary, kind: 'assisted', label: 'Add your key to the SSH agent…', available: true, command: help.secondaryCommand,
    description: `Your SSH agent has no keys loaded. If your key has a passphrase, ${PRODUCT_NAME} can use it only from the agent: ssh-add asks for the passphrase once${process.platform === 'darwin' ? ' and keeps it in your keychain' : ''}.` } : undefined;
  if (help.primary === 'create_ssh_key') {
    return { id: 'create_ssh_key', kind: 'assisted', label: 'Create an SSH key…', available: true, command: help.command,
      description: `This computer has no SSH key yet. A terminal here runs ssh-keygen, which asks where to save the key and for a passphrase. Then ${PRODUCT_NAME} checks again and offers to copy the key to ${alias}.` };
  }
  return { id: 'copy_ssh_key', kind: 'assisted', label: `Copy your SSH key to ${alias}…`, available: true, command: help.command,
    description: `A terminal here runs ssh-copy-id, which asks for your password on ${alias} once and adds this computer's public key there. ${PRODUCT_NAME} doesn't see what you type. When it finishes, ${PRODUCT_NAME} checks ${alias} again.`,
    ...(secondary ? { secondary } : {}) };
}

// The window's view of a step. Messages are the HostErrors' own, which never hold raw ssh output.
// A step whose fix depends on the failure may have none for it: then it is explain-only (✕).
function stepView(step, status, error, alias) {
  const view = { id: step.id, label: step.label, status };
  if (error) {
    view.code = error.code ?? 'failed';
    view.message = error.message;
    // H6: a relay that won't start shows the end of its log (cleaned, never prompts or replies).
    if (Array.isArray(error.log) && error.log.length) view.log = error.log.filter((line) => typeof line === 'string').slice(-20);
  }
  if (status === 'action' && step.action) {
    const action = typeof step.action === 'function' ? step.action(alias, error) : step.action;
    if (action) view.action = { ...action, ...(action.secondary ? { secondary: { ...action.secondary } } : {}) };
    else view.status = 'failed';
  }
  return view;
}

// Runs the steps in order. A full run (the default) applies automatic fixes and checks again
// after each; it throws the first failure, after reporting it on its step. A checks-only run
// changes nothing on the host: it never fixes, never starts the relay, and returns the steps
// instead of throwing.
async function runSetup(ssh, { checksOnly = false, onProgress = () => {}, stopIfCancelled = () => {} } = {}) {
  let probed = null;
  let current = 0;
  const views = STEPS.map((step) => stepView(step, 'pending'));
  const report = () => onProgress(views.map((view) => ({ ...view, ...(view.action ? { action: { ...view.action, ...(view.action.secondary ? { secondary: { ...view.action.secondary } } : {}) } } : {}) })));
  const ctx = {
    ssh, alias: ssh.alias, checksOnly, stopIfCancelled, uploaded: false, hello: null, runtime: null,
    probe: () => (probed ??= ssh.probe()),
    // After a fix that changes what the host check sees, the next step checks again.
    reprobe: () => { probed = null; },
    // A running step says what it is waiting for, e.g. a Pi turn before an update.
    note: (text) => {
      if (views[current].status !== 'running' || views[current].note === text) return;
      views[current] = { ...views[current], note: text };
      report();
    },
  };
  report();
  for (const [index, step] of STEPS.entries()) {
    stopIfCancelled();
    current = index;
    views[index] = stepView(step, 'running');
    report();
    let outcome;
    try {
      outcome = await step.check(ctx);
      if (outcome === NEEDS_FIX && !checksOnly && step.fix) {
        await step.fix(ctx);
        stopIfCancelled();
        outcome = await step.check(ctx);
      }
    } catch (error) {
      if (error?.code === 'cancelled') throw error;
      // A failure the plan's table doesn't list gets a generic message and a log line (its kind
      // only: an unexpected error's text may hold anything).
      if (!(error instanceof HostError)) console.error(`${PRODUCT_NAME} host setup: the ${step.id} step failed unexpectedly (${error?.name ?? typeof error}${typeof error?.code === 'string' ? ` ${error.code.slice(0, 40)}` : ''}).`);
      const failure = error instanceof HostError ? error : new HostError(`${PRODUCT_NAME} could not check ${step.label.toLowerCase()} on ${ssh.alias}. Retry to check again.`, 'failed');
      views[index] = stepView(step, step.action ? 'action' : 'failed', failure, ssh.alias);
      report();
      if (checksOnly) return { ok: false, steps: views.map((view) => ({ ...view })) };
      throw failure;
    }
    if (outcome === NEEDS_FIX || outcome === NEEDS_RELAY) {
      // Only a checks-only run gets here: the fix would run in a full run.
      views[index] = { ...stepView(step, 'unchecked'), note: outcome === NEEDS_FIX ? `${PRODUCT_NAME} will do this when it connects.` : `Checked when ${PRODUCT_NAME} connects.` };
    } else {
      // A check may say what it found or did, e.g. which Node.js the relay uses.
      views[index] = { ...stepView(step, 'ok'), ...(typeof outcome?.note === 'string' ? { note: outcome.note } : {}) };
    }
    report();
  }
  return { ok: true, steps: views.map((view) => ({ ...view })), uploaded: ctx.uploaded, hello: ctx.hello, runtime: ctx.runtime, node: ssh.node, pi: ssh.pi };
}

module.exports = { runSetup, STEPS, STEP_IDS };
