// E: the terminal tabs on a host's page. A tab is a host terminal (E2): a login shell in the
// host's home folder, opened by host ID (main or the relay on the host picks the folder), or an
// assisted fix's command (H5), run on this computer. A remote host's terminals keep running on
// the host when Railyard quits and come back as tabs on its page; this computer's end with
// their tab or with Railyard. Closing a tab ends its shell.
import { Plus, SquareTerminal, X } from 'lucide-react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { panel } from './side-panel';
import type { PanelState, PanelTab } from './side-panel';
import { TerminalView, closeTerminal, focusTerminal, terminalBusy, useUnseenOutput } from './terminal-view';

type Props = {
  /** The host's ID, 'local' for this computer. */
  hostId: string;
  /** The host's name, "This computer" for this computer. */
  label: string;
  /** The shells run on a remote host. */
  remote: boolean;
  /** A new terminal can open now (a remote host must be connected); otherwise why not. */
  unavailable: string;
  state: PanelState;
  onChange: (update: (state: PanelState) => PanelState) => void;
  /** Opens a new terminal tab and moves focus into it. */
  onNew: () => void;
};

export function HostTerminalTabs({ hostId, label, remote, unavailable, state, onChange, onNew }: Props) {
  const unseen = useUnseenOutput();
  const active = state.tabs.find(({ id }) => id === state.activeId) ?? state.tabs[0];
  const terminals = Boolean(window.railyard?.terminals?.openHome);

  const focusTab = (id: string | undefined, terminal = false) => requestAnimationFrame(() => {
    if (!id || terminal && focusTerminal(id)) return;
    document.querySelector<HTMLElement>(`.host-terminal-area [data-tab-id="${id}"]`)?.focus();
  });

  function select(id: string, focus = true) {
    onChange((current) => panel.select(current, id));
    if (focus) focusTab(id);
  }

  async function requestClose(tab: PanelTab) {
    if (await terminalBusy(tab.id) && !window.confirm(`Close ${tab.title}?\n\nA program is still running in this terminal. Closing the tab stops it.`)) return;
    closeTerminal(tab.id);
    const next = panel.close(state, tab.id);
    onChange((current) => panel.close(current, tab.id));
    if (next.activeId) focusTab(next.activeId);
    else requestAnimationFrame(() => document.querySelector<HTMLElement>('.host-terminal-area .host-terminal-new')?.focus());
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
    }
  }

  // Without the desktop app's host terminals, only assisted fixes' tabs are shown.
  if (!terminals && !active) return null;
  const newButton = terminals && <button type="button" className="side-panel-icon host-terminal-new" aria-label={`New terminal on ${label}`}
    title={unavailable || `New terminal in the home folder on ${label} (⌘/Ctrl+J)`} aria-keyshortcuts="Control+J Meta+J" disabled={Boolean(unavailable)} onClick={onNew}><Plus /></button>;
  return <div className="host-terminal-area" role="group" aria-label={`Terminals on ${label}`} data-host-id={hostId}>
    <div className="side-panel-bar host-terminal-bar">
      <div className="side-panel-tabs" role="tablist" aria-label={`Terminal tabs on ${label}`}>
        {state.tabs.map((tab, index) => {
          const selected = tab.id === active?.id;
          return <div key={tab.id} role="none" className={`side-panel-tab${selected ? ' is-selected' : ''}`}>
            <button type="button" role="tab" id={`host-tab-${tab.id}`} data-tab-id={tab.id} aria-selected={selected} aria-controls={`host-tabpanel-${tab.id}`}
              tabIndex={selected ? 0 : -1} title={tab.title} aria-keyshortcuts="Delete"
              onClick={() => { select(tab.id, false); focusTab(tab.id, true); }} onKeyDown={(event) => onTabKeyDown(event, tab, index)}>
              <SquareTerminal /><span>{tab.title}</span>
              {!selected && unseen(tab.id) && <span className="side-panel-tab-dot" role="img" aria-label="New output" />}</button>
            <button type="button" className="side-panel-tab-close" aria-label={`Close ${tab.title}`} title={`Close ${tab.title}`}
              tabIndex={selected ? 0 : -1} onClick={() => void requestClose(tab)}><X /></button>
          </div>;
        })}
      </div>
      {newButton}
    </div>
    {!active && <div className="side-panel-placeholder host-terminal-empty"><SquareTerminal />
      <p>{unavailable || `No terminals open on ${label}. A new one starts in the home folder${remote ? ` there, and keeps running on ${label} when you quit` : ''}.`}</p></div>}
    {state.tabs.map((tab) => <div key={tab.id} role="tabpanel" id={`host-tabpanel-${tab.id}`} aria-labelledby={`host-tab-${tab.id}`}
      className="side-panel-content host-terminal-content" hidden={tab.id !== active?.id}>
      <TerminalView tabId={tab.id} sessionId="" title={tab.title} visible={tab.id === active?.id} remote={remote && !tab.fix} ready={false}
        attachTo={tab.terminalId} fix={tab.fix} home={tab.fix ? undefined : hostId} onClose={() => void requestClose(tab)} />
    </div>)}
  </div>;
}
