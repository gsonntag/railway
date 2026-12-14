// A terminal tab: xterm.js connected to a shell in the session's folder, run by main for a local
// session and by the relay on the host for a remote one. Each tab's terminal lives in a registry
// outside React, so switching sessions or hiding the panel keeps it (and its shell) running; only
// closing the tab ends it. A remote shell also outlives Railyard: its tab comes back with the
// shell's recent output when the session is opened again (attach).
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Check, SquareTerminal } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { EarlyOutput } from './terminal-early';
import { exitOutcome } from './terminal-exit';
import { PRODUCT_NAME } from './product';

type Entry = {
  tabId: string;
  terminalId: string | null;
  term: Terminal;
  fit: FitAddon;
  element: HTMLDivElement;
  state: 'idle' | 'opening' | 'open' | 'exited' | 'failed';
  message: string;
  /** New output arrived while the tab was not visible. */
  unseen: boolean;
  visible: boolean;
  opened: boolean;
  closed: boolean;
  /** A remote terminal still running on the host, to attach to instead of opening a new one. */
  attachTo?: string;
  /** H5: runs an assisted host fix's command instead of a shell. */
  fix?: FixTarget;
  /** E2: a host terminal, by host ID ('local' for this computer), in the host's home folder. */
  home?: string;
  /** The fix's command exactly as main runs it, once it has started. */
  command: string;
  exitCode: number | null;
};
type FixTarget = { hostId: string; hostLabel: string; fix: AssistFix; command?: string };

const entries = new Map<string, Entry>();
const byTerminal = new Map<string, Entry>();
// Output for a terminal whose open() reply has not arrived yet (bounded; dropped once its tab closes).
type ExitEvent = Extract<TerminalEvent, { type: 'exit' }>;
const early = new EarlyOutput<ExitEvent>();
// C2: a tab whose terminal exited or that was closed is final. Its tab ID and its terminal ID
// are remembered (bounded), so nothing (a re-render, a session switch, a reconnect, a list of
// the host's terminals that raced the exit) ever opens or attaches a terminal for it again.
const MAX_FINISHED = 1024;
const finishedTabs = new Set<string>();
const endedTerminals = new Set<string>();
function remember(set: Set<string>, id: string) {
  set.delete(id);
  set.add(id);
  while (set.size > MAX_FINISHED) set.delete(set.values().next().value as string);
}
const listeners = new Set<() => void>();
// C1: told when a tab's shell ended and the tab should close (local.tsx closes it in its panel).
const endListeners = new Set<(tabId: string) => void>();
let version = 0;
let unsubscribe: (() => void) | null = null;

const api = () => window.railyard?.terminals;
function notify() {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe() {
  const terminals = api();
  if (unsubscribe || !terminals) return;
  unsubscribe = terminals.onEvent((event) => {
    const entry = byTerminal.get(event.terminalId);
    if (!entry) {
      if (event.type === 'data') {
        early.add(event.terminalId, event.data);
        terminals.ack(event.terminalId, event.data.length).catch(() => {});
      } else if (event.type === 'exit') early.exit(event.terminalId, event);
      return;
    }
    if (event.type === 'data') receive(entry, event.data);
    else if (event.type === 'replay') {
      // The host connection came back: show the shell's recent output from scratch.
      entry.term.reset();
      entry.term.write(event.data);
      if (entry.state !== 'open') { entry.state = 'open'; entry.message = ''; notify(); }
    } else if (event.type === 'disconnected') {
      entry.term.write(`\r\n\x1b[2m[Connection to the host lost. The shell keeps running there; its output comes back when ${PRODUCT_NAME} reconnects.]\x1b[0m\r\n`);
    } else exited(entry, event);
  });
}

function exited(entry: Entry, event: ExitEvent) {
  entry.state = 'exited';
  entry.exitCode = event.exitCode;
  remember(endedTerminals, event.terminalId);
  remember(finishedTabs, entry.tabId);
  byTerminal.delete(event.terminalId);
  early.closed(event.terminalId);
  if (exitOutcome(event, Boolean(entry.fix)) === 'close') {
    notify();
    ended(entry.tabId);
    return;
  }
  entry.term.write(`\r\n\x1b[2m[Process exited${event.exitCode ? ` with code ${event.exitCode}` : ''}]\x1b[0m\r\n`);
  notify();
}

/** The tab's shell ended: its tab closes, or with nobody to close it, its terminal does. */
function ended(tabId: string) {
  if (endListeners.size) for (const listener of endListeners) listener(tabId);
  else closeTerminal(tabId);
}

/** C1: calls back with the tab ID of each terminal tab whose shell ended and that should close. */
export function onTerminalEnded(listener: (tabId: string) => void) {
  endListeners.add(listener);
  return () => { endListeners.delete(listener); };
}

function receive(entry: Entry, data: string) {
  const id = entry.terminalId;
  // Acknowledged once xterm has parsed it, so main sends more only as fast as it is drawn.
  entry.term.write(data, () => { if (id) api()?.ack(id, data.length).catch(() => {}); });
  if (!entry.visible && !entry.unseen) {
    entry.unseen = true;
    notify();
  }
}

/** The app's own shortcuts still work while a terminal has focus. */
const appShortcut = (event: KeyboardEvent) => (event.metaKey || event.ctrlKey) && !event.altKey && (!event.shiftKey
  ? ['j', 'n', '\\'].includes(event.key.toLowerCase()) || event.code === 'Backslash'
  // A1: ⌘/Ctrl+Shift+A archives the session.
  : event.key.toLowerCase() === 'a' || event.code === 'KeyA');

function entryFor(tabId: string, attachTo?: string, fix?: FixTarget, home?: string): Entry {
  let entry = entries.get(tabId);
  if (entry) return entry;
  const term = new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    fontSize: 12,
    scrollback: 5000,
    allowProposedApi: false,
    theme: { background: '#17181b', foreground: '#d5d7dc', cursor: '#d2d2d2', selectionBackground: '#3a3d44' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.attachCustomKeyEventHandler((event) => !appShortcut(event));
  const element = document.createElement('div');
  element.className = 'terminal-surface';
  entry = { tabId, terminalId: null, term, fit, element, state: 'idle', message: '', unseen: false, visible: false, opened: false, closed: false, attachTo, fix, home, command: fix?.command ?? '', exitCode: null };
  const current = entry;
  term.onData((data) => { if (current.terminalId && current.state === 'open') api()?.input(current.terminalId, data).catch(() => {}); });
  term.onResize(({ cols, rows }) => { if (current.terminalId && current.state === 'open') api()?.resize(current.terminalId, cols, rows).catch(() => {}); });
  entries.set(tabId, entry);
  return entry;
}

/**
 * Moves focus into a shown tab's terminal. The side panel calls it when the tab is activated
 * (a click, Enter or Space on it) or newly opened, never when arrow keys, Home or End only
 * select it, so those keys stay with the tab list. False when there is no terminal to focus.
 */
export function focusTerminal(tabId: string) {
  const entry = entries.get(tabId);
  if (!entry || !entry.opened || entry.closed || !entry.visible || !entry.element.isConnected) return false;
  entry.term.focus();
  return true;
}

/** True when a tab in this window already shows the terminal, or showed it until it ended. */
export function terminalShown(terminalId: string) {
  return endedTerminals.has(terminalId) || byTerminal.has(terminalId) || [...entries.values()].some((entry) => entry.attachTo === terminalId);
}

async function start(entry: Entry, sessionId: string) {
  const terminals = api();
  if (!terminals || entry.state !== 'idle' || entry.closed || finishedTabs.has(entry.tabId)) return;
  subscribe();
  if (entry.attachTo && endedTerminals.has(entry.attachTo)) {
    // The terminal ended before this tab got to it: nothing to attach to, and the tab closes.
    entry.state = 'exited';
    remember(finishedTabs, entry.tabId);
    notify();
    ended(entry.tabId);
    return;
  }
  entry.state = 'opening';
  notify();
  try {
    let terminalId: string;
    const hosts = window.railyard?.hosts;
    if (entry.fix) {
      // H5: main builds the command from the host and fix IDs, and says exactly what it runs.
      if (!hosts?.openFixTerminal) throw new Error(`Terminals need the ${PRODUCT_NAME} desktop app. Copy the command and run it in a terminal.`);
      const opened = await hosts.openFixTerminal(entry.fix.hostId, entry.fix.fix, Math.max(2, entry.term.cols), Math.max(1, entry.term.rows));
      terminalId = opened.terminalId;
      entry.command = opened.command;
      if (entry.closed) { early.closed(terminalId); remember(endedTerminals, terminalId); terminals.close(terminalId).catch(() => {}); return; }
    } else if (entry.attachTo) {
      // A remote shell that kept running: its recent output first, then live output.
      const attached = entry.home ? await homeTerminals(terminals).attachHome(entry.home, entry.attachTo) : await terminals.attach(sessionId, entry.attachTo);
      terminalId = attached.terminalId;
      if (entry.closed) { early.closed(terminalId); remember(endedTerminals, terminalId); terminals.close(terminalId).catch(() => {}); return; }
      entry.term.write(attached.data);
      const cols = Math.max(2, entry.term.cols);
      const rows = Math.max(1, entry.term.rows);
      terminals.resize(terminalId, cols, rows).catch(() => {});
    } else {
      const cols = Math.max(2, entry.term.cols);
      const rows = Math.max(1, entry.term.rows);
      // E2: a host terminal is opened by host ID; main or the host's relay picks the home folder.
      terminalId = (entry.home ? await homeTerminals(terminals).openHome(entry.home, cols, rows) : await terminals.open(sessionId, cols, rows)).terminalId;
      if (entry.closed) { early.closed(terminalId); remember(endedTerminals, terminalId); terminals.close(terminalId).catch(() => {}); return; }
    }
    entry.terminalId = terminalId;
    entry.state = 'open';
    byTerminal.set(terminalId, entry);
    const kept = early.claim(terminalId);
    for (const data of kept.chunks) entry.term.write(data);
    // The shell ended before the reply (it exited while starting): the tab ends now.
    if (kept.exit) { exited(entry, kept.exit); return; }
  } catch (error) {
    entry.state = 'failed';
    entry.message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '') : 'The terminal could not start.';
  }
  notify();
}

/** The bridge's host terminal methods (E2), or an error a tab can show. */
function homeTerminals(terminals: RailyardTerminals) {
  const { openHome, attachHome } = terminals;
  if (!openHome || !attachHome) throw new Error(`Host terminals need a newer ${PRODUCT_NAME}.`);
  return { openHome, attachHome };
}

/** True when closing the tab would stop a running program, so the user is asked first. */
export async function terminalBusy(tabId: string) {
  const entry = entries.get(tabId);
  if (!entry || entry.state !== 'open' || !entry.terminalId) return false;
  try { return await api()?.busy(entry.terminalId) ?? false; } catch { return false; }
}

/** Ends the tab's shell and everything started in it. */
export function closeTerminal(tabId: string) {
  const entry = entries.get(tabId);
  if (!entry) return;
  entry.closed = true;
  entries.delete(tabId);
  remember(finishedTabs, tabId);
  if (entry.attachTo) remember(endedTerminals, entry.attachTo);
  if (entry.terminalId) {
    remember(endedTerminals, entry.terminalId);
    byTerminal.delete(entry.terminalId);
    early.closed(entry.terminalId);
    // A shell that already ended has nothing left to close.
    if (entry.state !== 'exited') api()?.close(entry.terminalId).catch(() => {});
  }
  entry.term.dispose();
  entry.element.remove();
  notify();
}

function useRegistry() {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => version);
}

/** Whether a terminal tab has output the user has not seen. */
export function useUnseenOutput() {
  useRegistry();
  return (tabId: string) => entries.get(tabId)?.unseen ?? false;
}

/** An assisted fix's command line, with a copy button: it can always be run by hand instead. */
function FixCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try { await navigator.clipboard.writeText(command); setCopied(true); } catch { setCopied(false); }
  }
  return <div className="terminal-fix-command"><code>{command}</code>
    <button type="button" aria-label="Copy the command" onClick={() => void copy()}>{copied ? <><Check /> Copied</> : 'Copy'}</button></div>;
}

type TerminalViewProps = {
  tabId: string;
  sessionId: string;
  title: string;
  /** The tab is the one shown, and the panel is open. */
  visible: boolean;
  /** The session runs on a remote host: the shell runs there, in the relay. */
  remote: boolean;
  /** The session has a folder main knows about (it has started). */
  ready: boolean;
  /** A remote terminal that kept running, restored as this tab. */
  attachTo?: string;
  /** H5: an assisted host fix: runs its command on this computer, whatever the session. */
  fix?: FixTarget;
  /** E2: a host terminal, by host ID ('local' for this computer), in the host's home folder. */
  home?: string;
  /** Closes the tab (the Close button of a shell that exited with an error code). */
  onClose?: () => void;
};

export function TerminalView({ tabId, sessionId, title, visible, remote, ready, attachTo, fix, home, onClose }: TerminalViewProps) {
  useRegistry();
  const host = useRef<HTMLDivElement>(null);
  const available = Boolean(api());
  const existing = entries.get(tabId);
  // A closed tab never gets a terminal again, even if it draws once more before it goes.
  const finished = finishedTabs.has(tabId) && !existing;
  const show = available && !finished && (ready || Boolean(fix) || Boolean(home) || existing !== undefined && existing.state !== 'idle');

  useLayoutEffect(() => {
    if (!show || !host.current) return;
    const entry = entryFor(tabId, attachTo, fix, home);
    host.current.appendChild(entry.element);
    if (!entry.opened) {
      entry.term.open(entry.element);
      entry.opened = true;
    }
    const container = host.current;
    const refit = () => {
      if (!entry.visible || entry.closed || container.clientWidth === 0 || container.clientHeight === 0) return;
      try { entry.fit.fit(); } catch {}
    };
    const observer = new ResizeObserver(() => requestAnimationFrame(refit));
    observer.observe(container);
    return () => {
      observer.disconnect();
      entry.visible = false;
      entry.element.remove();
    };
  }, [show, tabId]);

  useEffect(() => {
    const entry = entries.get(tabId);
    if (!show || !entry) return;
    entry.visible = visible;
    if (visible) {
      try { entry.fit.fit(); } catch {}
      if (entry.unseen) { entry.unseen = false; notify(); }
    }
    if (entry.state === 'idle') void start(entry, sessionId);
  }, [show, visible, tabId, sessionId]);

  if (!available) {
    // Without terminals, an assisted fix is still its command, to copy and run by hand.
    if (fix?.command) return <div className="side-panel-placeholder"><SquareTerminal /><p>Run this command in a terminal, then check {fix.hostLabel} again.</p><FixCommand command={fix.command} /></div>;
    return <div className="side-panel-placeholder"><SquareTerminal /><p>Terminals need the {PRODUCT_NAME} desktop app.</p></div>;
  }
  if (finished) return null;
  if (!show) {
    return <div className="side-panel-placeholder"><SquareTerminal /><p>Send a first message in this session, then {title} opens a shell in its folder.</p></div>;
  }
  const state = existing?.state;
  const command = existing?.command || fix?.command || '';
  const after = fix?.fix === 'install_git' ? `${PRODUCT_NAME} refreshes the Diff tab.` : `${PRODUCT_NAME} checks ${fix?.hostLabel} again.`;
  const exitCode = existing?.exitCode;
  return <div className="terminal-view">
    {fix && <div className="terminal-fix" role="group" aria-label="Command">
      <p>{state === 'exited' ? `The command finished${exitCode ? ` with code ${exitCode}` : ''}. ${after}`
        : `Runs on this computer. Type what it asks for here; ${PRODUCT_NAME} doesn’t see it. When it finishes, ${after}`}</p>
      {command && <FixCommand command={command} />}
    </div>}
    <div ref={host} className="terminal-host" aria-label={`${title} terminal`} />
    {state === 'exited' && !fix && <div className="terminal-message terminal-exited" role="status">
      <span>Exited{exitCode ? ` with code ${exitCode}` : ''}.</span>
      {onClose && <button type="button" onClick={onClose}>Close</button>}
    </div>}
    {state === 'failed' && <p className="terminal-message" role="alert">{existing?.message}</p>}
    {state === 'opening' && <p className="terminal-message" role="status">{fix ? 'Starting the command…' : attachTo ? 'Reattaching to the shell on the host…' : remote ? 'Starting the shell on the host…' : 'Starting the shell…'}</p>}
  </div>;
}
