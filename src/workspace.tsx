import { ArrowDown, ArrowDownRight, ArrowRight, ArrowUp, ChevronDown, ChevronRight, CircleCheck, Clock3, Folder, Laptop, LockKeyhole, MessageSquare, Pencil, Plus, Radio, Server, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { Dispatch, FormEvent } from 'react';
import { activeTurn, efforts, folderLabel, groupSessions, initialWorkspace, models, primary, reducer, runners } from './state';
import type { Action, RunnerId, Session, Workspace } from './state';
import { LocalApp } from './local';
import { PRODUCT_NAME } from './product';

const MIN_SIDEBAR = 188;
// Leave time to try the queue controls before the simulated turn completes.
const MOCK_REPLY_MS = 8000;
const sidebarLimit = () => Math.max(MIN_SIDEBAR, Math.min(360, window.innerWidth - 520));
const clampSidebar = (value: number) => Math.max(MIN_SIDEBAR, Math.min(sidebarLimit(), value));

function RailyardMark() {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M4 8h10m-4 8h10M11 5l3 3-3 3m2 2-3 3 3 3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="4" cy="8" r="1.8" fill="currentColor" /><circle cx="20" cy="16" r="1.8" fill="currentColor" />
  </svg>;
}

export function App() {
  return window.railyard ? <LocalApp /> : <PreviewApp />;
}

function PreviewApp() {
  const [workspace, dispatch] = useReducer(reducer, undefined, initialWorkspace);
  const session = workspace.sessions.find(({ id }) => id === workspace.selectedId)!;
  const [sidebar, setSidebar] = useState(() => clampSidebar(240));
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const focusMessage = useRef(false);
  const caret = useRef<number | null>(null);
  const busy = Boolean(activeTurn(session));
  const sequence = useRef(0);
  const newSession = useCallback(() => {
    focusMessage.current = true;
    dispatch({ type: 'new', id: `session-${++sequence.current}` });
  }, []);

  useLayoutEffect(() => {
    if (!focusMessage.current) return;
    focusMessage.current = false;
    message.current?.focus();
  }, [session.id]);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    message.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [session.draft]);
  useEffect(() => {
    const resize = () => setSidebar((width) => clampSidebar(width));
    const shortcut = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && !event.isComposing && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        newSession();
      }
    };
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', shortcut);
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', shortcut);
    };
  }, [newSession]);

  function send(type: 'send' | 'queue' = 'send') {
    if (!session.draft.trim()) return;
    dispatch({ type, id: session.id, turnId: `turn-${++sequence.current}` });
    message.current?.focus();
  }

  function moveQueued(turnId: string, offset: -1 | 1, button: HTMLButtonElement) {
    dispatch({ type: 'moveQueued', id: session.id, turnId, offset });
    if (document.activeElement === button) requestAnimationFrame(() => {
      if (button.isConnected && document.activeElement === document.body) button.focus();
    });
  }

  return <div className={`workspace${dragging ? ' is-dragging' : ''}`} style={{ gridTemplateColumns: `${sidebar}px minmax(0, 1fr)` }}>
    <Sidebar workspace={workspace} session={session} onNew={newSession} onSelect={(id) => dispatch({ type: 'select', id })} />
    <div className="resizer" role="separator" aria-label="Sidebar width" aria-orientation="vertical" aria-controls="sidebar"
      aria-valuemin={MIN_SIDEBAR} aria-valuemax={sidebarLimit()} aria-valuenow={sidebar} tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: sidebar };
        setDragging(true);
      }} onPointerMove={(event) => {
        if (drag.current) setSidebar(clampSidebar(drag.current.width + event.clientX - drag.current.x));
      }} onLostPointerCapture={() => { drag.current = null; setDragging(false); }}
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        setSidebar((width) => clampSidebar(event.key === 'Home' ? MIN_SIDEBAR : event.key === 'End' ? sidebarLimit() : width + (event.key === 'ArrowLeft' ? -16 : 16)));
      }} />
    {workspace.sessions.map((entry) => {
      const turn = activeTurn(entry);
      return turn && <MockReply key={turn.id} id={entry.id} turnId={turn.id} dispatch={dispatch} />;
    })}
    <main className="chat">
      <SessionHeader key={`header-${session.id}`} session={session} dispatch={dispatch} />
      <Transcript key={`transcript-${session.id}`} session={session} />
      <form className="composer" aria-label="Compose message" onSubmit={(event) => { event.preventDefault(); send(); }}>
        {session.queue.length > 0 && <div className="queued-messages">
          <div className="queue-heading" role="status"><Clock3 /> {session.queue.length === 1 ? '1 message queued' : `${session.queue.length} messages queued`}</div>
          <ol aria-label="Queued messages">{session.queue.map((turn, index) => <li key={turn.id}>
            <span className="queued-prompt" title={turn.prompt}>{turn.prompt}</span>
            <div className="queue-actions" role="group" aria-label={`Actions for queued message ${index + 1}`}>
              <button type="button" aria-label="Steer now" title="Steer now without interrupting" onClick={() => {
                dispatch({ type: 'steerQueued', id: session.id, turnId: turn.id });
                message.current?.focus();
              }}><ArrowRight /></button>
              <button type="button" aria-label="Edit in composer" aria-disabled={Boolean(session.draft.trim())}
                title={session.draft.trim() ? 'Send, queue, or clear the current draft before editing' : 'Edit in composer'} onClick={() => {
                  if (session.draft.trim()) return;
                  caret.current = turn.prompt.length;
                  dispatch({ type: 'editQueued', id: session.id, turnId: turn.id });
                  message.current?.focus();
                }}><Pencil /></button>
              <button type="button" aria-label="Move up" title="Move up" aria-disabled={index === 0} onClick={(event) => {
                if (index > 0) moveQueued(turn.id, -1, event.currentTarget);
              }}><ArrowUp /></button>
              <button type="button" aria-label="Move down" title="Move down" aria-disabled={index === session.queue.length - 1} onClick={(event) => {
                if (index < session.queue.length - 1) moveQueued(turn.id, 1, event.currentTarget);
              }}><ArrowDown /></button>
            </div>
          </li>)}</ol>
        </div>}
        <textarea ref={message} aria-label="Message" placeholder={`Message ${PRODUCT_NAME}…`} value={session.draft} rows={2}
          onChange={(event) => dispatch({ type: 'draft', id: session.id, value: event.target.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.altKey) return;
            if (event.key === 'Tab' && busy && session.draft.trim() && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              if (!event.repeat) send('queue');
              return;
            }
            if (event.key !== 'Enter') return;
            if (event.metaKey || event.ctrlKey) {
              event.preventDefault();
              const { selectionStart, selectionEnd } = event.currentTarget;
              const value = `${session.draft.slice(0, selectionStart)}\n${session.draft.slice(selectionEnd)}`;
              if (value === session.draft) event.currentTarget.setSelectionRange(selectionStart + 1, selectionStart + 1);
              else {
                caret.current = selectionStart + 1;
                dispatch({ type: 'draft', id: session.id, value });
              }
            } else if (!event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) send();
            }
          }} />
        <div className="composer-footer">
          {busy && <button type="button" className="queue-button" disabled={!session.draft.trim()}
            title="Queue until the current turn finishes (Tab)" onClick={() => send('queue')}><Clock3 /> Queue</button>}
          <label className="option"><span>Model</span><select value={session.model}
            onChange={(event) => dispatch({ type: 'model', id: session.id, value: event.target.value as Session['model'] })}>
            {models.map((model) => <option key={model}>{model}</option>)}
          </select><ChevronDown /></label>
          <label className="option"><span>Effort</span><select value={session.effort}
            onChange={(event) => dispatch({ type: 'effort', id: session.id, value: event.target.value as Session['effort'] })}>
            {efforts.map((effort) => <option key={effort}>{effort}</option>)}
          </select><ChevronDown /></label>
          <button type="button" className="permission" disabled title="Permissions are unavailable in this prototype"><LockKeyhole /> Permission</button>
          <button type="submit" className="send" disabled={!session.draft.trim()} title={busy ? 'Steer without interrupting (Enter)' : 'Send (Enter)'}><span>{busy ? 'Steer' : 'Send'}</span><ArrowUp /></button>
        </div>
      </form>
      <div className="composer-note"><span><kbd>↵</kbd> {busy ? 'steer' : 'send'}</span><span aria-hidden="true">·</span>
        {busy && <><span><kbd>Tab</kbd> queue</span><span aria-hidden="true">·</span></>}
        <span><kbd>⌘↵</kbd> new line</span></div>
    </main>
  </div>;
}

function MockReply({ id, turnId, dispatch }: { id: string; turnId: string; dispatch: Dispatch<Action> }) {
  useEffect(() => {
    const timer = window.setTimeout(() => dispatch({ type: 'finish', id, turnId }), MOCK_REPLY_MS);
    return () => window.clearTimeout(timer);
  }, [id, turnId, dispatch]);
  return null;
}

function Sidebar({ workspace, session, onNew, onSelect }: { workspace: Workspace; session: Session; onNew: () => void; onSelect: (id: string) => void }) {
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const activeRow = useRef<HTMLButtonElement>(null);
  const path = primary(session);
  const activeGroup = `${session.runnerId}:${path}`;
  useLayoutEffect(() => { activeRow.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [session.id, activeGroup]);
  const grouped = groupSessions(workspace.sessions);
  function toggle(key: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  return <aside id="sidebar" className="sidebar">
    <div className="brand"><span className="brand-mark"><RailyardMark /></span><span>{PRODUCT_NAME}</span></div>
    <button className="new-session" onClick={onNew}><Plus /><span>New Session</span><kbd title="Command or Control + N">⌘ N</kbd></button>
    <div className="nav-label">Runners</div>
    <nav className="session-nav" aria-label="Sessions">
      {runners.map((runner) => {
        const open = runner.id === session.runnerId || !collapsed.has(runner.id);
        const Icon = runner.id === 'local' ? Laptop : Server;
        const folders = grouped.get(runner.id)!;
        return <section className="runner" key={runner.id}>
          <button className="runner-row tree-row" onClick={() => { if (runner.id !== session.runnerId) toggle(runner.id); }} aria-expanded={open} aria-disabled={runner.id === session.runnerId}>
            {open ? <ChevronDown /> : <ChevronRight />}<Icon /><span>{runner.name}</span><small>{runner.detail}</small>
          </button>
          {open && <div className="runner-children">
            {!folders.size && <div className="no-sessions">No sessions</div>}
            {[...folders].map(([folder, sessions]) => {
              const key = `${runner.id}:${folder}`;
              const expanded = key === activeGroup || !collapsed.has(key);
              const label = folderLabel(folder);
              const duplicates = [...folders.keys()].filter((candidate) => folderLabel(candidate) === label).length > 1;
              return <div key={folder}>
                <button className="folder-row tree-row" title={folder} onClick={() => { if (key !== activeGroup) toggle(key); }} aria-expanded={expanded} aria-disabled={key === activeGroup}>
                  {expanded ? <ChevronDown /> : <ChevronRight />}<Folder />
                  <span className="path-short">{duplicates ? folder : label}</span><span className="path-full">{folder}</span>
                </button>
                {expanded && <ul className="session-list">{sessions.map((entry) => <li key={entry.id}>
                  <button ref={entry.id === session.id ? activeRow : undefined} className="session-row tree-row" aria-current={entry.id === session.id ? 'page' : undefined}
                    title={entry.title} onClick={() => onSelect(entry.id)}><MessageSquare /><span>{entry.title}</span></button>
                </li>)}</ul>}
              </div>;
            })}
          </div>}
        </section>;
      })}
    </nav>
    <div className="sidebar-status"><Radio /> <span>Preview workspace</span><span className="status-dot" /></div>
  </aside>;
}

function SessionHeader({ session, dispatch }: { session: Session; dispatch: Dispatch<Action> }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const { id } = session;
  const runner = runners.find(({ id }) => id === session.runnerId)!;
  const locked = session.turns.length > 0;
  const path = primary(session);
  const shouldFocusPath = useRef(false);
  function close() { setOpen(false); trigger.current?.focus(); }

  useLayoutEffect(() => {
    if (open) pathInput.current?.focus();
  }, [open]);
  useLayoutEffect(() => {
    if (shouldFocusPath.current) { pathInput.current?.focus(); shouldFocusPath.current = false; }
  }, [session.folders]);
  useEffect(() => {
    if (!open) return;
    const leave = (event: PointerEvent) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', leave);
    return () => document.removeEventListener('pointerdown', leave);
  }, [open]);

  function addFolder(event: FormEvent) {
    event.preventDefault();
    dispatch({ type: 'addFolder', id });
    pathInput.current?.focus();
  }

  return <header className="session-header">
    <div className="session-heading"><MessageSquare /><h1>{session.title}</h1></div>
    <div className="context">
      <div className="machine" title={locked ? 'Machine is bound after the first message' : 'Changing machine clears folders and path entry, but keeps your message draft.'}>
        {runner.id === 'local' ? <Laptop /> : <Server />}
        {locked ? <span>{runner.name}</span> : <><select aria-label="Machine" aria-describedby="target-hint" value={runner.id}
          onChange={(event) => dispatch({ type: 'target', id, runnerId: event.target.value as RunnerId })}>
          {runners.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select><ChevronDown className="select-arrow" /></>}
      </div>
      <span className="context-divider" />
      <div className="folder-anchor" ref={anchor} onKeyDown={(event) => {
        if (open && event.key === 'Escape') { event.preventDefault(); close(); }
      }}>
        <button className="folder-trigger" ref={trigger} title={path} aria-label={`Allowed folders, primary ${path}`}
          aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? 'allowed-folders' : undefined} onClick={() => open ? close() : setOpen(true)}>
          <Folder /><span>{path}</span><ChevronDown />
        </button>
        {!open && <span className="full-path-tip" aria-hidden="true">{path}</span>}
        {open && <section className="folder-popover" role="dialog" aria-labelledby="folder-heading" id="allowed-folders">
          <div className="popover-heading"><h2 id="folder-heading">Allowed folders</h2><button type="button" aria-label="Close allowed folders" onClick={close}><X /></button></div>
          <p>The first path groups this session in the sidebar.</p>
          {session.folders.length ? <ul className="folder-paths">{session.folders.map((folder, index) => <li key={folder}>
            <Folder /><span>{folder}{index === 0 && <small>Primary</small>}</span>
            <button type="button" aria-label={`Remove ${folder}`} onClick={() => {
              shouldFocusPath.current = true;
              dispatch({ type: 'removeFolder', id, path: folder });
            }}><X /></button>
          </li>)}</ul> : <p className="home-fallback"><Folder /> Using <code>~/</code> on {runner.name}</p>}
          <form className="add-path" onSubmit={addFolder}><input ref={pathInput} aria-label="Folder path" placeholder="Type a folder path…" value={session.pathInput}
            onChange={(event) => dispatch({ type: 'pathInput', id, value: event.target.value })} /><button disabled={!session.pathInput.trim() || session.folders.includes(session.pathInput.trim())}>Add</button></form>
          {!locked && <p className="target-note">Changing machines clears these paths and any unfinished path entry. Your message draft stays.</p>}
        </section>}
      </div>
    </div>
  </header>;
}

function Transcript({ session }: { session: Session }) {
  const scroll = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const previousLength = useRef(0);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (element && (session.turns.length > previousLength.current || atEnd.current)) element.scrollTop = element.scrollHeight;
    previousLength.current = session.turns.length;
  }, [session.turns]);

  const runner = runners.find(({ id }) => id === session.runnerId)!;
  const active = activeTurn(session);
  return <div className={`transcript${session.turns.length === 0 ? ' is-empty' : ''}`} ref={scroll} role="region" aria-label="Conversation" tabIndex={session.turns.length ? 0 : undefined}
    onScroll={(event) => { const el = event.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; }}>
    {!session.turns.length ? <div className="empty-state">
      <div className="empty-mark"><RailyardMark /></div>
      <h2>Start a conversation</h2>
      <p>You’re starting a session on <strong>{runner.name}</strong>.<br />Describe a task or ask a question below.</p>
      <span className="empty-meta"><ArrowDownRight /> The first message binds this session to {runner.name}.</span>
      <span className="sr-only" id="target-hint">Changing machines clears folders and unfinished path entry but keeps your message draft.</span>
    </div> : <div className="conversation" role="log" aria-label="Conversation messages">
      {session.turns.map((turn) => <article className="turn" key={turn.id}>
        <div className="user-message">
          <div className="message-meta"><span>You</span>{turn.delivery && <small className="simulated-tag">{turn.delivery === 'steer' ? 'Steered' : 'From queue'}</small>}<small>{turn.model} · {turn.effort}</small></div>
          <div className="prompt">{turn.prompt}</div>
        </div>
        <div className="assistant-message">
          <div className="assistant-avatar"><RailyardMark /></div>
          <div className="response">
            <div className="message-meta"><span>{PRODUCT_NAME}</span><small className="simulated-tag">Simulated</small></div>
            <div className="activity" role="status">{turn.reply ? <CircleCheck /> : <span className="pending-dot" />}{turn.reply ? turn.activity : turn.id === active?.id ? 'Preparing a mock response…' : 'Received · waiting for the current work to finish'}</div>
            {turn.reply?.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
          </div>
        </div>
      </article>)}
    </div>}
  </div>;
}
