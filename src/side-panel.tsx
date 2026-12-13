// The side panel on the right of the chat: a tab bar (Diff, then terminals) per session.
// Terminal tabs run a shell (terminal-view.tsx); the Diff tab shows git changes (diff-view.tsx).
import { FileDiff, PanelRightClose, Plus, SquareTerminal, X } from 'lucide-react';
import { Component, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react';
import { TerminalView, closeTerminal, focusTerminal, terminalBusy, useUnseenOutput } from './terminal-view';
import { DiffTab, bridgeMessageWriter } from './diff-view';

/** An assisted host fix (H5) run in a terminal tab: main builds the command from the host and fix IDs. */
export type FixTarget = { hostId: string; hostLabel: string; fix: AssistFix; command?: string };
/**
 * terminalId: a remote terminal that kept running on the host, which the tab attaches to.
 * fix: a local terminal running an assisted fix's command instead of a shell, in the home
 * folder and not tied to this session's folder.
 */
export type PanelTab = { id: string; kind: 'diff' | 'terminal'; title: string; terminalId?: string; fix?: FixTarget };
export type PanelState = { open: boolean; tabs: PanelTab[]; activeId: string | null; terminals: number };

export const emptyPanel: PanelState = { open: false, tabs: [], activeId: null, terminals: 0 };
export const MIN_CHAT = 420;
export const MIN_PANEL = 360;
const DEFAULT_SHARE = 0.45;
const WIDTH_KEY = 'railyard.sidePanel.width';
const STEP = 16;

const show = (state: PanelState, activeId: string): PanelState => ({ ...state, open: true, activeId });

/** Pure updates of one session's panel. */
export const panel = {
  /** Ctrl/Cmd+J and the + button: always a new terminal tab. */
  addTerminal(state: PanelState): PanelState {
    const number = state.terminals + 1;
    const tab: PanelTab = { id: crypto.randomUUID(), kind: 'terminal', title: `Terminal ${number}` };
    return { ...show(state, tab.id), tabs: [...state.tabs, tab], terminals: number };
  },
  /** An assisted fix's terminal tab (H5), shown at once. */
  addFixTerminal(state: PanelState, fix: FixTarget, title: string): PanelState {
    const tab: PanelTab = { id: crypto.randomUUID(), kind: 'terminal', title: title.slice(0, 40), fix };
    return { ...show(state, tab.id), tabs: [...state.tabs, tab] };
  },
  /** The Terminal toolbar button: the open terminal tab, or a new one when there is none. */
  showTerminal(state: PanelState): PanelState {
    const active = state.tabs.find(({ id }) => id === state.activeId);
    if (active?.kind === 'terminal' && !active.fix) return show(state, active.id);
    const last = [...state.tabs].reverse().find(({ kind, fix }) => kind === 'terminal' && !fix);
    return last ? show(state, last.id) : panel.addTerminal(state);
  },
  /** The Diff toolbar button: the Diff tab, always first. */
  showDiff(state: PanelState): PanelState {
    const diff = state.tabs.find(({ kind }) => kind === 'diff');
    if (diff) return show(state, diff.id);
    const tab: PanelTab = { id: crypto.randomUUID(), kind: 'diff', title: 'Diff' };
    return { ...show(state, tab.id), tabs: [tab, ...state.tabs] };
  },
  /** Ctrl/Cmd+\: shows or hides the panel. With no tabs it shows the Diff tab. */
  toggle(state: PanelState): PanelState {
    if (state.open) return { ...state, open: false };
    return state.tabs.length ? { ...state, open: true } : panel.showDiff(state);
  },
  hide: (state: PanelState): PanelState => ({ ...state, open: false }),
  select: (state: PanelState, id: string): PanelState => state.tabs.some((tab) => tab.id === id) ? show(state, id) : state,
  close(state: PanelState, id: string): PanelState {
    const index = state.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return state;
    const tabs = state.tabs.filter((tab) => tab.id !== id);
    const activeId = state.activeId !== id ? state.activeId : (tabs[index] ?? tabs[index - 1])?.id ?? null;
    return { ...state, tabs, activeId, open: state.open && tabs.length > 0 };
  },
  /**
   * A remote session's terminals still running on its host get their tabs back (after a
   * relaunch, say), and the panel shows the first of them. Terminals already in a tab are skipped.
   */
  restoreTerminals(state: PanelState, terminals: { terminalId: string }[]): PanelState {
    const known = new Set(state.tabs.map((tab) => tab.terminalId).filter(Boolean));
    const missing = terminals.filter(({ terminalId }) => !known.has(terminalId));
    if (!missing.length) return state;
    let number = state.terminals;
    const tabs: PanelTab[] = missing.map(({ terminalId }) => ({ id: crypto.randomUUID(), kind: 'terminal', title: `Terminal ${++number}`, terminalId }));
    const next = { ...state, tabs: [...state.tabs, ...tabs], terminals: number };
    return state.open ? next : show(next, tabs[0].id);
  },
  rename(state: PanelState, id: string, title: string): PanelState {
    const name = title.trim().slice(0, 40);
    if (!name) return state;
    return { ...state, tabs: state.tabs.map((tab) => tab.id === id && tab.kind === 'terminal' ? { ...tab, title: name } : tab) };
  },
};

function storedWidth() {
  try {
    const value = Number(window.localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

/**
 * Measures the area the chat and panel share. The panel sits next to the chat when both fit
 * their minimums, and is a sheet over the chat otherwise. The width chosen is remembered.
 */
export function usePanelLayout(area: RefObject<HTMLElement | null>) {
  const [areaWidth, setAreaWidth] = useState(0);
  const [preferred, setPreferred] = useState<number | null>(storedWidth);
  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    setAreaWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => setAreaWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const sheet = areaWidth < MIN_CHAT + MIN_PANEL;
  const max = Math.max(MIN_PANEL, Math.floor(areaWidth - MIN_CHAT));
  const clamp = (value: number) => Math.round(Math.min(max, Math.max(MIN_PANEL, value)));
  const width = clamp(preferred ?? areaWidth * DEFAULT_SHARE);
  function setWidth(value: number) {
    const next = clamp(value);
    setPreferred(next);
    try { window.localStorage.setItem(WIDTH_KEY, String(next)); } catch {}
  }
  return { sheet, width, min: MIN_PANEL, max, setWidth };
}

type SidePanelProps = {
  state: PanelState;
  sessionId: string;
  sessionTitle: string;
  /** The session runs on a remote host. */
  remote: boolean;
  /** The session has started, so main knows its folder. */
  ready: boolean;
  layout: ReturnType<typeof usePanelLayout>;
  /** Counts the session's settled Pi turns, so the Diff tab can refresh. */
  settled: number;
  /** Bumped to move focus to the active tab, for example after a shortcut opened the panel. */
  focusRequest: number;
  onChange: (update: (state: PanelState) => PanelState) => void;
  onHide: () => void;
  /** H5: opens a terminal tab installing git on the session's host, when git is missing there. */
  onInstallGit?: () => void;
};

export function SidePanel({ state, sessionId, sessionTitle, remote, ready, settled, layout, focusRequest, onChange, onHide, onInstallGit }: SidePanelProps) {
  const root = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  // A terminal tab whose close waits for the user to confirm stopping its running program.
  const [confirming, setConfirming] = useState<PanelTab | null>(null);
  const unseen = useUnseenOutput();
  const active = state.tabs.find(({ id }) => id === state.activeId) ?? state.tabs[0];

  // Focus goes to the tab, or with `terminal` into the tab's terminal when it shows one: only for
  // a tab activated (click, Enter, Space) or newly opened. Arrow keys, Home and End only select.
  const focusTab = (id: string | undefined, terminal = false) => requestAnimationFrame(() => {
    if (!id || terminal && focusTerminal(id)) return;
    root.current?.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)?.focus();
  });
  // Only a new request moves focus: remounting for another session does not. A terminal tab
  // the request opened gets focus in its terminal.
  const seenFocusRequest = useRef(focusRequest);
  const seenTabs = useRef(new Set(state.tabs.map(({ id }) => id)));
  useEffect(() => {
    if (focusRequest === seenFocusRequest.current) return;
    seenFocusRequest.current = focusRequest;
    const opened = state.tabs.find(({ id }) => id === state.activeId);
    focusTab(state.activeId ?? undefined, opened?.kind === 'terminal' && !seenTabs.current.has(opened.id));
  }, [focusRequest]);
  useEffect(() => { seenTabs.current = new Set(state.tabs.map(({ id }) => id)); });

  if (!state.open || !active) return null;

  function select(id: string, focus = true) {
    onChange((current) => panel.select(current, id));
    if (focus) focusTab(id);
  }

  async function requestClose(tab: PanelTab) {
    if (tab.kind === 'terminal' && await terminalBusy(tab.id)) {
      setConfirming(tab);
      return;
    }
    close(tab.id);
  }

  function close(id: string) {
    setConfirming(null);
    closeTerminal(id);
    const next = panel.close(state, id);
    onChange((current) => panel.close(current, id));
    if (!next.open) { onHide(); return; }
    focusTab(next.activeId ?? undefined);
  }

  function finishRename(save: boolean) {
    if (!renaming) return;
    if (save) onChange((current) => panel.rename(current, renaming.id, renaming.value));
    focusTab(renaming.id);
    setRenaming(null);
  }

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, tab: PanelTab, index: number) {
    const last = state.tabs.length - 1;
    const target = event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
      : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1;
    if (target >= 0) {
      event.preventDefault();
      select(state.tabs[target].id);
    } else if (event.key === 'Delete') {
      event.preventDefault();
      void requestClose(tab);
    } else if (event.key === 'F2' && tab.kind === 'terminal') {
      event.preventDefault();
      setRenaming({ id: tab.id, value: tab.title });
    }
  }

  function onPanelKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && layout.sheet && !event.defaultPrevented) {
      event.preventDefault();
      onHide();
    }
  }

  return <section ref={root} id="side-panel" className={`side-panel${layout.sheet ? ' is-sheet' : ''}${dragging ? ' is-dragging' : ''}`}
    aria-label={`Side panel for ${sessionTitle}`} style={layout.sheet ? undefined : { width: layout.width }} onKeyDown={onPanelKeyDown}>
    {!layout.sheet && <div className="side-panel-resizer" role="separator" aria-label="Side panel width" aria-orientation="vertical" aria-controls="side-panel"
      aria-valuemin={layout.min} aria-valuemax={layout.max} aria-valuenow={layout.width} tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: layout.width };
        setDragging(true);
      }}
      onPointerMove={(event) => { if (drag.current) layout.setWidth(drag.current.width + drag.current.x - event.clientX); }}
      onLostPointerCapture={() => { drag.current = null; setDragging(false); }}
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        // The handle is on the panel's left edge: moving it left widens the panel.
        layout.setWidth(event.key === 'Home' ? layout.min : event.key === 'End' ? layout.max : layout.width + (event.key === 'ArrowLeft' ? STEP : -STEP));
      }} />}
    <div className="side-panel-bar">
      <div className="side-panel-tabs" role="tablist" aria-label="Panel tabs">
        {state.tabs.map((tab, index) => {
          const selected = tab.id === active.id;
          const Icon = tab.kind === 'diff' ? FileDiff : SquareTerminal;
          return <div key={tab.id} role="none" className={`side-panel-tab${selected ? ' is-selected' : ''}`}>
            {renaming?.id === tab.id ? <input className="side-panel-rename" aria-label={`Rename ${tab.title}`} value={renaming.value} maxLength={40} autoFocus
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setRenaming({ id: tab.id, value: event.target.value })}
              onBlur={() => finishRename(true)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') { event.preventDefault(); finishRename(true); }
                else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finishRename(false); }
              }} />
              : <button type="button" role="tab" id={`panel-tab-${tab.id}`} data-tab-id={tab.id} aria-selected={selected} aria-controls={`panel-tabpanel-${tab.id}`}
                tabIndex={selected ? 0 : -1} title={tab.kind === 'terminal' ? `${tab.title} (double-click or F2 to rename)` : tab.title}
                aria-keyshortcuts={tab.kind === 'terminal' ? 'Delete F2' : 'Delete'}
                onClick={() => { select(tab.id, false); if (tab.kind === 'terminal') focusTab(tab.id, true); }} onKeyDown={(event) => onTabKeyDown(event, tab, index)}
                onDoubleClick={() => { if (tab.kind === 'terminal') setRenaming({ id: tab.id, value: tab.title }); }}>
                <Icon /><span>{tab.title}</span>
                {!selected && unseen(tab.id) && <span className="side-panel-tab-dot" role="img" aria-label="New output" />}</button>}
            <button type="button" className="side-panel-tab-close" aria-label={`Close ${tab.title}`} title={`Close ${tab.title}`}
              tabIndex={selected ? 0 : -1} onClick={() => void requestClose(tab)}><X /></button>
          </div>;
        })}
      </div>
      <button type="button" className="side-panel-icon" aria-label="New terminal" title="New terminal (⌘/Ctrl+J)" aria-keyshortcuts="Control+J Meta+J"
        onClick={() => { const next = panel.addTerminal(state); onChange(() => next); focusTab(next.activeId ?? undefined, true); }}><Plus /></button>
      <button type="button" className="side-panel-icon side-panel-hide" aria-label="Close panel" title={layout.sheet ? 'Close panel (Esc)' : 'Hide panel (⌘/Ctrl+\\)'}
        onClick={onHide}>{layout.sheet ? <X /> : <PanelRightClose />}</button>
    </div>
    {state.tabs.map((tab) => <div key={tab.id} role="tabpanel" id={`panel-tabpanel-${tab.id}`} aria-labelledby={`panel-tab-${tab.id}`}
      className="side-panel-content" hidden={tab.id !== active.id} tabIndex={0}>
      <TabErrorBoundary title={tab.kind === 'diff' ? 'The Diff tab' : 'This terminal tab'}>
        {tab.kind === 'diff'
          ? <DiffTab sessionId={sessionId} visible={tab.id === active.id} ready={ready} remote={remote} settled={settled} writeMessage={bridgeMessageWriter()} onInstallGit={onInstallGit} />
          : <TerminalView tabId={tab.id} sessionId={sessionId} title={tab.title} visible={tab.id === active.id} remote={remote && !tab.fix} ready={ready} attachTo={tab.terminalId} fix={tab.fix} onClose={() => void requestClose(tab)} />}
      </TabErrorBoundary>
    </div>)}
    {confirming && <div className="side-panel-confirm" role="alertdialog" aria-modal="true" aria-labelledby="side-panel-confirm-title" aria-describedby="side-panel-confirm-text"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        setConfirming(null);
        focusTab(confirming.id);
      }}>
      <div className="side-panel-confirm-box">
        <h2 id="side-panel-confirm-title">Close {confirming.title}?</h2>
        <p id="side-panel-confirm-text">A program is still running in this terminal. Closing the tab stops it.</p>
        <div className="side-panel-confirm-actions">
          <button type="button" autoFocus onClick={() => { const id = confirming.id; setConfirming(null); focusTab(id); }}>Cancel</button>
          <button type="button" className="is-danger" onClick={() => close(confirming.id)}>Close terminal</button>
        </div>
      </div>
    </div>}
  </section>;
}

/** Keeps a tab that fails to draw from taking the whole window down: it shows a short error
 *  and a button that draws the tab again. The error itself is not shown or logged. */
class TabErrorBoundary extends Component<{ title: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="side-panel-placeholder" role="alert">
      <p>{this.props.title} hit an error.</p>
      <button type="button" onClick={() => this.setState({ failed: false })}>Reload tab</button>
    </div>;
  }
}
