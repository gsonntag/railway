// E: the terminal tabs on a host's page. A tab is an assisted fix's command (H5), run on this
// computer in the home folder.
import { SquareTerminal, X } from 'lucide-react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { panel } from './side-panel';
import type { PanelState, PanelTab } from './side-panel';
import { TerminalView, closeTerminal, focusTerminal, terminalBusy, useUnseenOutput } from './terminal-view';

type Props = {
  hostId: string;
  /** The host's name, "This computer" for this computer. */
  label: string;
  state: PanelState;
  onChange: (update: (state: PanelState) => PanelState) => void;
};

export function HostTerminalTabs({ hostId, label, state, onChange }: Props) {
  const unseen = useUnseenOutput();
  const active = state.tabs.find(({ id }) => id === state.activeId) ?? state.tabs[0];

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
    focusTab(next.activeId ?? undefined);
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

  if (!active) return null;
  return <div className="host-terminal-area" role="group" aria-label={`Terminals on ${label}`} data-host-id={hostId}>
    <div className="side-panel-bar host-terminal-bar">
      <div className="side-panel-tabs" role="tablist" aria-label={`Terminal tabs on ${label}`}>
        {state.tabs.map((tab, index) => {
          const selected = tab.id === active.id;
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
    </div>
    {state.tabs.map((tab) => <div key={tab.id} role="tabpanel" id={`host-tabpanel-${tab.id}`} aria-labelledby={`host-tab-${tab.id}`}
      className="side-panel-content host-terminal-content" hidden={tab.id !== active.id}>
      <TerminalView tabId={tab.id} sessionId="" title={tab.title} visible={tab.id === active.id} remote={false} ready={false} fix={tab.fix} onClose={() => void requestClose(tab)} />
    </div>)}
  </div>;
}
