// A terminal tab: xterm.js connected to a local shell that main runs in the session's folder.
// Each tab's terminal lives in a registry outside React, so switching sessions or hiding the
// panel keeps it (and its shell) running; only closing the tab ends it.
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Server, SquareTerminal } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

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
};

const entries = new Map<string, Entry>();
const byTerminal = new Map<string, Entry>();
// Output for a terminal whose open() reply has not arrived yet.
const early = new Map<string, string[]>();
const listeners = new Set<() => void>();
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
        const queued = early.get(event.terminalId) ?? [];
        if (queued.length < 64) early.set(event.terminalId, [...queued, event.data]);
        terminals.ack(event.terminalId, event.data.length).catch(() => {});
      }
      return;
    }
    if (event.type === 'data') receive(entry, event.data);
    else {
      entry.state = 'exited';
      byTerminal.delete(event.terminalId);
      entry.term.write(`\r\n\x1b[2m[Process exited${event.exitCode ? ` with code ${event.exitCode}` : ''}]\x1b[0m\r\n`);
      notify();
    }
  });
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
const appShortcut = (event: KeyboardEvent) => (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
  && (['j', 'n', '\\'].includes(event.key.toLowerCase()) || event.code === 'Backslash');

function entryFor(tabId: string): Entry {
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
  entry = { tabId, terminalId: null, term, fit, element, state: 'idle', message: '', unseen: false, visible: false, opened: false, closed: false };
  const current = entry;
  term.onData((data) => { if (current.terminalId && current.state === 'open') api()?.input(current.terminalId, data).catch(() => {}); });
  term.onResize(({ cols, rows }) => { if (current.terminalId && current.state === 'open') api()?.resize(current.terminalId, cols, rows).catch(() => {}); });
  entries.set(tabId, entry);
  return entry;
}

async function start(entry: Entry, sessionId: string) {
  const terminals = api();
  if (!terminals || entry.state !== 'idle') return;
  subscribe();
  entry.state = 'opening';
  notify();
  try {
    const { terminalId } = await terminals.open(sessionId, Math.max(2, entry.term.cols), Math.max(1, entry.term.rows));
    if (entry.closed) { terminals.close(terminalId).catch(() => {}); return; }
    entry.terminalId = terminalId;
    entry.state = 'open';
    byTerminal.set(terminalId, entry);
    for (const data of early.get(terminalId) ?? []) entry.term.write(data);
    early.delete(terminalId);
  } catch (error) {
    entry.state = 'failed';
    entry.message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '') : 'The terminal could not start.';
  }
  notify();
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
  if (entry.terminalId) {
    byTerminal.delete(entry.terminalId);
    api()?.close(entry.terminalId).catch(() => {});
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

type TerminalViewProps = {
  tabId: string;
  sessionId: string;
  title: string;
  /** The tab is the one shown, and the panel is open. */
  visible: boolean;
  remote: boolean;
  /** The session has a folder main knows about (it has started). */
  ready: boolean;
};

export function TerminalView({ tabId, sessionId, title, visible, remote, ready }: TerminalViewProps) {
  useRegistry();
  const host = useRef<HTMLDivElement>(null);
  const available = Boolean(api()) && !remote;
  const existing = entries.get(tabId);
  const show = available && (ready || existing !== undefined && existing.state !== 'idle');

  useLayoutEffect(() => {
    if (!show || !host.current) return;
    const entry = entryFor(tabId);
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
      entry.term.focus();
    }
    if (entry.state === 'idle') void start(entry, sessionId);
  }, [show, visible, tabId, sessionId]);

  if (remote) {
    return <div className="side-panel-placeholder"><Server /><p>Terminals for sessions on a remote host are coming in a later update. {title} will open a shell on that host.</p></div>;
  }
  if (!available) {
    return <div className="side-panel-placeholder"><SquareTerminal /><p>Terminals need the Railyard desktop app.</p></div>;
  }
  if (!show) {
    return <div className="side-panel-placeholder"><SquareTerminal /><p>Send a first message in this session, then {title} opens a shell in its folder.</p></div>;
  }
  const state = existing?.state;
  return <div className="terminal-view">
    <div ref={host} className="terminal-host" aria-label={`${title} terminal`} />
    {state === 'failed' && <p className="terminal-message" role="alert">{existing?.message}</p>}
    {state === 'opening' && <p className="terminal-message" role="status">Starting the shell…</p>}
  </div>;
}
