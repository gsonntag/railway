import { ArrowDown, ArrowDownRight, ArrowRight, ArrowUp, Check, ChevronDown, CircleCheck, Clock3, Folder, Laptop, MessageSquare, Pencil, Play, Plus, Radio, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

type TurnStatus = 'active' | 'done' | 'error' | 'stopped';
type LocalTurn = {
  id: string;
  prompt: string;
  modelId: string;
  modelName: string;
  effort: string;
  text: string;
  activity: string;
  status: TurnStatus;
  delivery?: 'next' | 'queued';
};
type LocalSession = {
  id: string;
  title: string;
  projectId: string | null;
  cwd: string | null;
  runnerStarted: boolean;
  draft: string;
  modelId: string;
  effort: string;
  levels: string[];
  turns: LocalTurn[];
  queue: LocalTurn[];
  queuePaused: boolean;
  activeTurnId: string | null;
  phase: 'idle' | 'starting' | 'running' | 'stopping' | 'paused' | 'failed';
  notice: string;
  /** Restored from Railyard's session cache; Pi resumes it by ID in its saved folder. */
  saved: boolean;
  transcript: 'loaded' | 'unloaded' | 'loading' | 'unreadable';
  lastState: SavedSessionState | null;
  updatedAt: string;
};

const busyPhases = new Set<LocalSession['phase']>(['starting', 'running', 'stopping']);
const newId = () => crypto.randomUUID();
const newSession = (modelId = ''): LocalSession => ({
  id: newId(), title: 'New session', projectId: null, cwd: null, runnerStarted: false, draft: '', modelId, effort: 'medium', levels: [],
  turns: [], queue: [], queuePaused: false, activeTurnId: null, phase: 'idle', notice: '',
  saved: false, transcript: 'loaded', lastState: null, updatedAt: '',
});
const interruptedNotice = 'Pi was working on this when Railyard closed. That work was stopped.';
const stoppedSession = 'This Pi session has stopped. Send your message again to restart it.';
const unreadableNotice = 'This session’s saved transcript could not be read.';
const restoredSession = (entry: SavedSession): LocalSession => ({
  ...newSession(entry.modelId ?? ''), id: entry.id, title: entry.title, cwd: entry.cwd, effort: entry.effort ?? 'medium',
  saved: true, transcript: 'unloaded', lastState: entry.state, updatedAt: entry.updatedAt,
  notice: entry.state === 'interrupted' ? interruptedNotice : '',
});
const restoredTurn = (turn: SavedTurn): LocalTurn => ({
  id: turn.id, prompt: turn.prompt, modelId: turn.modelId, modelName: turn.modelName, effort: turn.effort,
  text: turn.text, activity: turn.activity, status: turn.status === 'active' ? 'stopped' : turn.status,
  ...(turn.delivery ? { delivery: turn.delivery } : {}),
});
const stateMarks: Partial<Record<SavedSessionState, string>> = { interrupted: 'Interrupted', failed: 'Failed' };
const displayPath = (path: string) => path.replace(/\/$/u, '').split('/').at(-1) || path;

export function LocalApp() {
  const sessionsRef = useRef<LocalSession[]>([]);
  const [sessions, setSessions] = useState<LocalSession[]>(() => {
    const initial = [newSession()];
    sessionsRef.current = initial;
    return initial;
  });
  const [selectedId, setSelectedId] = useState(() => sessionsRef.current[0]?.id ?? '');
  const [runtime, setRuntime] = useState<PiRuntimeInfo>({ status: 'checking', message: 'Looking for Pi…' });
  const runtimeRef = useRef(runtime);
  const [auth, setAuth] = useState<{ modelId: string; status: 'checking' | PiAuthInfo['status']; provider?: string; source?: PiAuthInfo['source'] }>({ modelId: '', status: 'checking' });
  const sending = useRef(new Set<string>());
  const selected = sessions.find(({ id }) => id === selectedId) ?? sessions[0];
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  function updateSession(id: string, update: (session: LocalSession) => LocalSession) {
    const next = sessionsRef.current.map((session) => session.id === id ? update(session) : session);
    sessionsRef.current = next;
    setSessions(next);
  }

  const eventHandler = useRef<(event: PiEvent) => void>(() => {});
  eventHandler.current = (event) => {
    if (event.type === 'text' || event.type === 'activity') {
      updateSession(event.sessionId, (session) => ({
        ...session,
        turns: session.turns.map((turn) => turn.id !== event.turnId ? turn : event.type === 'text'
          ? { ...turn, text: turn.text + event.text }
          : { ...turn, activity: event.label }),
      }));
      return;
    }
    if (event.type === 'exit') {
      updateSession(event.sessionId, (session) => ({ ...session, runnerStarted: false, phase: 'failed', queuePaused: true, notice: 'Pi stopped unexpectedly. Send a message to start it again; the conversation continues.' }));
      return;
    }
    if (event.type !== 'settled') return;

    let nextTurn: LocalTurn | undefined;
    updateSession(event.sessionId, (session) => {
      const status: TurnStatus = event.aborted ? 'stopped' : event.failed ? 'error' : 'done';
      const queue = [...session.queue];
      const phase = event.aborted ? 'paused' : event.failed ? 'failed' : 'idle';
      const queuePaused = session.queuePaused || event.aborted || event.failed;
      if (phase === 'idle' && !queuePaused && queue.length) nextTurn = queue.shift();
      return {
        ...session,
        turns: session.turns.map((turn) => turn.id === event.turnId ? { ...turn, status } : turn),
        queue,
        queuePaused,
        activeTurnId: null,
        lastState: event.aborted ? 'stopped' : event.failed ? 'failed' : 'idle',
        phase: nextTurn ? 'starting' : phase,
        notice: event.aborted ? 'Pi stopped. Queued messages are paused.' : event.failed ? 'Pi could not finish this response. Queued messages are paused.' : '',
      };
    });
    if (nextTurn) void runTurn(event.sessionId, nextTurn, true);
  };

  useEffect(() => {
    const api = window.railyard;
    if (!api) return;
    const unsubscribe = api.onEvent((event) => eventHandler.current(event));
    api.listSessions().then((saved) => {
      const known = new Set(sessionsRef.current.map(({ id }) => id));
      const restored = saved.filter(({ id }) => !known.has(id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(restoredSession);
      if (!restored.length) return;
      const models = runtimeRef.current.models;
      const next = [...sessionsRef.current, ...restored.map((session) => withKnownModel(session, models))];
      sessionsRef.current = next;
      setSessions(next);
    }).catch(() => {});
    api.inspect().then((result) => {
      setRuntime(result);
      runtimeRef.current = result;
      if (result.status === 'ready' && result.models?.length) {
        const next = sessionsRef.current.map((session) => withKnownModel(session, result.models));
        sessionsRef.current = next;
        setSessions(next);
      }
    }).catch((error: unknown) => {
      setRuntime({ status: 'unsupported', message: errorMessage(error) });
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const api = window.railyard;
    const modelId = selected?.modelId;
    if (!api || runtime.status !== 'ready' || !modelId) return;
    let current = true;
    setAuth({ modelId, status: 'checking' });
    api.checkAuth(modelId).then((result) => {
      if (current) setAuth({ modelId, status: result.status, provider: result.provider, source: result.source });
    }).catch(() => {
      if (current) setAuth({ modelId, status: 'invalid' });
    });
    return () => { current = false; };
  }, [selected?.modelId, runtime.status]);

  // Levels are per session, so a restored or new session with the same model still needs them.
  useEffect(() => {
    const api = window.railyard;
    const modelId = selected?.modelId;
    if (!api || runtime.status !== 'ready' || !modelId) return;
    let current = true;
    api.thinkingLevels(modelId).then((levels) => {
      if (!current) return;
      const activeId = selectedRef.current?.id;
      updateSession(activeId ?? '', (session) => ({
        ...session,
        levels,
        effort: levels.includes(session.effort) ? session.effort : levels.includes('medium') ? 'medium' : levels[0],
      }));
    }).catch(() => {
      if (current) updateSession(selectedRef.current?.id ?? '', (session) => ({ ...session, levels: [] }));
    });
    return () => { current = false; };
  }, [selected?.id, selected?.modelId, runtime.status]);

  useEffect(() => {
    const api = window.railyard;
    if (!api || !selected || selected.transcript !== 'unloaded') return;
    const sessionId = selected.id;
    updateSession(sessionId, (session) => ({ ...session, transcript: 'loading' }));
    api.loadSession(sessionId).then(({ turns }) => {
      updateSession(sessionId, (session) => {
        // A message sent while the transcript was loading is already in both lists.
        const shown = new Set(session.turns.map(({ id }) => id));
        return { ...session, transcript: 'loaded', turns: [...turns.filter(({ id }) => !shown.has(id)).map(restoredTurn), ...session.turns] };
      });
    }).catch(() => {
      updateSession(sessionId, (session) => ({ ...session, transcript: 'unreadable', notice: session.notice || unreadableNotice }));
    });
  }, [selected?.id, selected?.transcript]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && !event.isComposing && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        createSession();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  function createSession() {
    const session = newSession(selectedRef.current?.modelId || runtime.models?.[0]?.id || '');
    sessionsRef.current = [session, ...sessionsRef.current];
    setSessions(sessionsRef.current);
    setSelectedId(session.id);
  }

  async function chooseProject(sessionId: string) {
    if (!window.railyard) return;
    try {
      const project = await window.railyard.chooseProject();
      if (!project) return;
      updateSession(sessionId, (session) => session.turns.length || session.saved ? session : { ...session, projectId: project.id, cwd: project.path, notice: '' });
    } catch (error) {
      updateSession(sessionId, (session) => ({ ...session, notice: errorMessage(error) }));
    }
  }

  async function runTurn(sessionId: string, turn: LocalTurn, fromQueue = false, submittedDraft?: string) {
    const api = window.railyard;
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    const hasFolder = Boolean(session?.cwd && (session.projectId || session.saved));
    if (!api || !session || !hasFolder || !turn.modelId) {
      updateSession(sessionId, (current) => ({
        ...current,
        phase: fromQueue ? 'paused' : 'idle',
        queue: fromQueue ? [turn, ...current.queue] : current.queue,
        notice: !hasFolder ? 'Choose a project folder before starting a session.' : 'Select a Pi model first.',
      }));
      return;
    }
    if (sending.current.has(sessionId)) return;
    sending.current.add(sessionId);
    updateSession(sessionId, (current) => ({ ...current, phase: 'starting', notice: '' }));
    try {
      if (!session.runnerStarted) {
        // A saved session has no projectId: main reads its folder from the session cache.
        await api.startSession({ sessionId, ...(session.projectId ? { projectId: session.projectId } : {}), modelId: turn.modelId, thinkingLevel: turn.effort });
      }
      updateSession(sessionId, (current) => ({
        ...current,
        runnerStarted: true,
        title: current.turns.length || current.saved ? current.title : turn.prompt.split('\n')[0].slice(0, 44) || 'New session',
        turns: [...current.turns, { ...turn, status: 'active' }],
        activeTurnId: turn.id,
        lastState: 'working',
        phase: 'running',
        notice: '',
      }));
      const result = await api.prompt({ sessionId, turnId: turn.id, message: turn.prompt, modelId: turn.modelId, thinkingLevel: turn.effort, ...(turn.delivery ? { delivery: turn.delivery } : {}) });
      if (!result.accepted) {
        updateSession(sessionId, (current) => ({
          ...current,
          turns: current.turns.filter(({ id }) => id !== turn.id),
          queue: fromQueue ? [turn, ...current.queue] : current.queue,
          runnerStarted: false,
          activeTurnId: null,
          phase: 'paused',
          queuePaused: true,
          notice: 'Pi stopped before starting this message.',
        }));
        return;
      }
      updateSession(sessionId, (current) => ({
        ...current,
        draft: submittedDraft !== undefined && current.draft === submittedDraft ? '' : current.draft,
      }));
    } catch (error) {
      updateSession(sessionId, (current) => {
        const alreadyDisplayed = current.turns.some(({ id }) => id === turn.id);
        return {
          ...current,
          turns: alreadyDisplayed ? current.turns.map((entry) => entry.id === turn.id ? { ...entry, status: 'error' } : entry) : current.turns,
          queue: fromQueue && !alreadyDisplayed ? [turn, ...current.queue] : current.queue,
          activeTurnId: alreadyDisplayed ? null : current.activeTurnId,
          runnerStarted: errorMessage(error) === stoppedSession ? false : current.runnerStarted,
          phase: errorMessage(error) === 'Pi session startup was stopped.' ? 'paused' : 'failed',
          queuePaused: true,
          notice: errorMessage(error) === 'Pi session startup was stopped.' ? 'Pi stopped. Your message remains in the composer.' : errorMessage(error),
        };
      });
    } finally {
      sending.current.delete(sessionId);
    }
  }

  function submit(mode: 'send' | 'queue' = 'send') {
    if (!selected || !selected.draft.trim()) return;
    const session = selected;
    const prompt = session.draft.trim();
    const turn: LocalTurn = {
      id: newId(), prompt, modelId: session.modelId,
      modelName: runtime.models?.find(({ id }) => id === session.modelId)?.name ?? session.modelId,
      effort: session.effort || 'medium', text: '', activity: 'Working…', status: 'active',
    };
    if (!session.cwd) {
      updateSession(session.id, (current) => ({ ...current, notice: 'Choose a project folder before sending a message.' }));
      return;
    }
    if (runtime.status !== 'ready') {
      updateSession(session.id, (current) => ({ ...current, notice: runtime.message ?? 'Pi is not ready.' }));
      return;
    }
    if (busyPhases.has(session.phase) || mode === 'queue') {
      updateSession(session.id, (current) => {
        const queue = [...current.queue];
        if (mode === 'send') {
          const nextIndex = queue.findIndex((entry) => entry.delivery !== 'next');
          queue.splice(nextIndex < 0 ? queue.length : nextIndex, 0, { ...turn, delivery: 'next' });
        } else queue.push({ ...turn, delivery: 'queued' });
        return { ...current, draft: '', queue, notice: '' };
      });
      return;
    }
    void runTurn(session.id, turn, false, session.draft);
  }

  function refreshAuth(modelId: string) {
    const api = window.railyard;
    if (!api) return;
    setAuth({ modelId, status: 'checking' });
    api.checkAuth(modelId).then((result) => setAuth({ modelId, status: result.status, provider: result.provider, source: result.source }))
      .catch(() => setAuth({ modelId, status: 'invalid' }));
  }

  function moveQueued(turnId: string, offset: -1 | 1) {
    if (!selected) return;
    updateSession(selected.id, (current) => {
      const index = current.queue.findIndex((turn) => turn.id === turnId);
      const target = index + offset;
      if (index < 0 || target < 0 || target >= current.queue.length) return current;
      const queue = [...current.queue];
      [queue[index], queue[target]] = [queue[target], queue[index]];
      return { ...current, queue };
    });
  }

  function promoteQueued(turnId: string) {
    if (!selected) return;
    updateSession(selected.id, (current) => {
      const index = current.queue.findIndex((turn) => turn.id === turnId);
      if (index < 0) return current;
      const queue = [...current.queue];
      const [turn] = queue.splice(index, 1);
      const nextIndex = queue.findIndex((entry) => entry.delivery !== 'next');
      queue.splice(nextIndex < 0 ? queue.length : nextIndex, 0, { ...turn, delivery: 'next' });
      return { ...current, queue };
    });
  }

  function editQueued(turnId: string) {
    if (!selected || selected.draft.trim()) return;
    updateSession(selected.id, (current) => {
      const queue = [...current.queue];
      const index = queue.findIndex((turn) => turn.id === turnId);
      if (index < 0) return current;
      const [turn] = queue.splice(index, 1);
      return { ...current, queue, draft: turn.prompt };
    });
  }

  async function stop() {
    if (!selected) return;
    const sessionId = selected.id;
    const starting = selected.phase === 'starting' && !selected.activeTurnId;
    updateSession(sessionId, (current) => ({ ...current, phase: 'stopping', notice: 'Stopping Pi…' }));
    try {
      const result = await window.railyard?.stopSession(sessionId);
      if (!result?.stopped) updateSession(sessionId, (current) => ({ ...current, phase: current.activeTurnId ? 'running' : 'idle', notice: '' }));
      else if (starting) updateSession(sessionId, (current) => ({ ...current, phase: 'paused', queuePaused: true, notice: 'Pi startup stopped.' }));
    } catch (error) { updateSession(sessionId, (current) => ({ ...current, phase: 'failed', notice: errorMessage(error) })); }
  }

  function resumeQueue() {
    if (!selected || busyPhases.has(selected.phase) || !selected.queue.length) return;
    const [turn, ...queue] = selected.queue;
    updateSession(selected.id, (current) => ({ ...current, queue, queuePaused: false, phase: 'starting', notice: '' }));
    void runTurn(selected.id, turn, true);
  }

  if (!selected) return null;
  const activeTurn = selected.turns.find(({ id }) => id === selected.activeTurnId);
  const isBusy = busyPhases.has(selected.phase);
  const currentAuth = auth.modelId === selected.modelId ? auth : null;

  return <div className="workspace local-workspace" style={{ gridTemplateColumns: '240px minmax(0, 1fr)' }}>
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><Laptop /></span><span>Railyard</span></div>
      <button className="new-session" onClick={createSession}><Plus /><span>New Session</span><kbd title="Command or Control + N">⌘ N</kbd></button>
      <div className="nav-label">Local sessions</div>
      <nav className="session-nav" aria-label="Local sessions"><ul className="session-list local-session-list">
        {sessions.map((entry) => <li key={entry.id}><button className="session-row tree-row" aria-current={entry.id === selected.id ? 'page' : undefined}
          onClick={() => setSelectedId(entry.id)} title={entry.title}><MessageSquare /><span>{entry.title}</span>
          {entry.lastState && stateMarks[entry.lastState] && <span className={`session-state-mark is-${entry.lastState}`} role="img" aria-label={stateMarks[entry.lastState]} title={stateMarks[entry.lastState]} />}
        </button></li>)}
      </ul></nav>
      <div className="sidebar-status"><Radio /><span>{runtime.status === 'ready' ? `Pi ${runtime.version}` : 'Pi not ready'}</span><span className={`status-dot${runtime.status === 'ready' ? '' : ' is-offline'}`} /></div>
    </aside>
    <main className="chat local-chat">
      <header className="session-header">
        <div className="session-heading"><MessageSquare /><h1>{selected.title}</h1></div>
        <div className="context">
          <div className="machine" title="Runs on this computer"><Laptop /><span>This computer</span></div>
          <span className="context-divider" />
          <button className="folder-trigger local-folder" title={selected.cwd ?? 'Choose a project folder'} disabled={Boolean(selected.turns.length) || selected.saved}
            onClick={() => void chooseProject(selected.id)}><Folder /><span>{selected.cwd ? displayPath(selected.cwd) : 'Choose project'}</span><ChevronDown /></button>
        </div>
      </header>
      {selected.notice && <div className={`local-banner${selected.phase === 'failed' ? ' is-error' : ''}`} role="status">{selected.notice}</div>}
      {runtime.status !== 'ready' && <div className="runtime-banner" role="status"><strong>{runtime.status === 'missing' ? 'Install Pi to start a local session.' : runtime.status === 'no-models' ? 'No Pi models are scoped.' : runtime.status === 'unsupported' ? 'Pi needs attention.' : 'Looking for Pi…'}</strong><span>{runtime.message}</span></div>}
      <div className={`transcript${selected.turns.length === 0 ? ' is-empty' : ''}`} role="region" aria-label="Conversation" tabIndex={selected.turns.length ? 0 : undefined}>
        {!selected.turns.length && selected.saved ? <div className="empty-state">
          {selected.transcript === 'loading' || selected.transcript === 'unloaded' ? <p>Loading the saved conversation…</p> : <p>No saved messages to show.</p>}
        </div> : !selected.turns.length ? <div className="empty-state">
          <div className="empty-mark"><Laptop /></div><h2>{selected.cwd ? 'Start a conversation' : 'Choose a project'}</h2>
          <p>{selected.cwd ? <>Pi is ready to work in <strong title={selected.cwd}>{displayPath(selected.cwd)}</strong>.</> : 'Choose a local project folder to give Pi a working directory.'}</p>
          {selected.cwd ? <span className="empty-meta"><ArrowDownRight /> Your first message starts a Pi session.</span>
            : <button className="inline-action" onClick={() => void chooseProject(selected.id)}><Folder /> Choose project folder</button>}
        </div> : <div className="conversation" role="log" aria-label="Conversation messages">
          {selected.turns.map((turn) => <article className="turn" key={turn.id}>
            <div className="user-message"><div className="message-meta"><span>You</span>{turn.delivery && <small className="simulated-tag">{turn.delivery === 'next' ? 'Next' : 'Queued'}</small>}<small>{turn.modelName} · {turn.effort}</small></div>
              <div className="prompt">{turn.prompt}</div></div>
            <div className="assistant-message"><div className="assistant-avatar"><Laptop /></div><div className="response">
              <div className="message-meta"><span>Pi</span></div>
              <div className="activity" role={turn.status === 'active' ? 'status' : undefined}>
                {turn.status === 'done' ? <CircleCheck /> : turn.status === 'active' ? <span className="pending-dot" /> : <span className="status-mark">{turn.status === 'error' ? '!' : 'Ⅱ'}</span>}
                {turn.status === 'active' ? turn.activity : turn.status === 'error' ? 'This response did not finish.' : turn.status === 'stopped' ? 'Stopped' : 'Completed'}
              </div>
              {turn.text && <p>{turn.text}</p>}
            </div></div>
          </article>)}
        </div>}
      </div>
      <form className="composer" aria-label="Compose message" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        {selected.queue.length > 0 && <div className="queued-messages">
          <div className="queue-heading" role="status"><Clock3 /> {selected.queue.length === 1 ? '1 message waiting' : `${selected.queue.length} messages waiting`}
            {selected.queuePaused && <button type="button" className="resume-queue" onClick={resumeQueue}><Play /> Resume queue</button>}
          </div>
          <ol aria-label="Queued messages">{selected.queue.map((turn, index) => <li key={turn.id}>
            <span className="queued-prompt" title={turn.prompt}>{turn.prompt}</span>
            <div className="queue-actions" role="group" aria-label={`Actions for queued message ${index + 1}`}>
              <button type="button" aria-label="Send next" title="Move to the front of the queue" onClick={() => promoteQueued(turn.id)}><ArrowRight /></button>
              <button type="button" aria-label="Edit in composer" aria-disabled={Boolean(selected.draft.trim())} title={selected.draft.trim() ? 'Clear the current draft before editing' : 'Edit in composer'} onClick={() => editQueued(turn.id)}><Pencil /></button>
              <button type="button" aria-label="Move up" aria-disabled={index === 0} title="Move up" onClick={() => moveQueued(turn.id, -1)}><ArrowUp /></button>
              <button type="button" aria-label="Move down" aria-disabled={index === selected.queue.length - 1} title="Move down" onClick={() => moveQueued(turn.id, 1)}><ArrowDown /></button>
            </div>
          </li>)}</ol>
        </div>}
        <textarea aria-label="Message" placeholder="Message Pi…" value={selected.draft} rows={2}
          onChange={(event) => updateSession(selected.id, (current) => ({ ...current, draft: event.target.value }))}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.altKey) return;
            if (event.key === 'Tab' && isBusy && selected.draft.trim() && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              if (!event.repeat) submit('queue');
              return;
            }
            if (event.key !== 'Enter') return;
            if (event.metaKey || event.ctrlKey) {
              event.preventDefault();
              const { selectionStart, selectionEnd } = event.currentTarget;
              const value = `${selected.draft.slice(0, selectionStart)}\n${selected.draft.slice(selectionEnd)}`;
              if (value === selected.draft) event.currentTarget.setSelectionRange(selectionStart + 1, selectionStart + 1);
              else updateSession(selected.id, (current) => ({ ...current, draft: value }));
            } else if (!event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) submit();
            }
          }} />
        <div className="composer-footer">
          {isBusy && <button type="button" className="queue-button" disabled={!selected.draft.trim()} title="Queue until the current turn finishes (Tab)" onClick={() => submit('queue')}><Clock3 /> Queue</button>}
          <label className="option"><span>Model</span><select aria-label="Model" value={selected.modelId} disabled={runtime.status !== 'ready'}
            onChange={(event) => updateSession(selected.id, (current) => ({ ...current, modelId: event.target.value }))}>
            {(runtime.models ?? []).map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {entry.provider}</option>)}
          </select><ChevronDown /></label>
          <label className="option"><span>Effort</span><select aria-label="Effort" value={selected.effort} disabled={!selected.levels.length}
            onChange={(event) => updateSession(selected.id, (current) => ({ ...current, effort: event.target.value }))}>
            {selected.levels.map((level) => <option key={level}>{level}</option>)}
          </select><ChevronDown /></label>
          <button type="button" className="credential-status" title="Refresh Pi credential status" aria-label="Refresh Pi credential status" disabled={!selected.modelId || currentAuth?.status === 'checking'} onClick={() => refreshAuth(selected.modelId)}>
            {currentAuth?.status === 'ready' ? <><Check /> <span>{currentAuth.provider} · {currentAuth.source === 'api-key' ? 'API key' : 'Account sign-in'}</span></>
              : currentAuth?.status === 'checking' || !currentAuth ? <span>Checking sign-in…</span>
                : <span>{currentAuth.status === 'not_ready' ? 'Sign in to Pi' : 'Check Pi sign-in'}</span>}
          </button>
          {isBusy ? <button type="button" className="send stop" onClick={() => void stop()} title="Stop Pi"><Square /><span>{selected.phase === 'stopping' ? 'Stopping' : 'Stop'}</span></button>
            : <button type="submit" className="send" disabled={!selected.draft.trim()} title="Send to Pi (Enter)"><span>Send</span><ArrowDown /></button>}
        </div>
      </form>
      <div className="composer-note"><span><kbd>↵</kbd> {isBusy ? 'send next' : 'send'}</span><span aria-hidden="true">·</span>
        {isBusy && <><span><kbd>Tab</kbd> queue</span><span aria-hidden="true">·</span></>}
        <span><kbd>⌘↵</kbd> new line</span></div>
    </main>
  </div>;
}

function errorMessage(error: unknown) {
  // Electron prefixes errors from the main process with the IPC channel name.
  const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '') : '';
  return message || 'Railyard could not complete that request. Please retry.';
}

function withKnownModel(session: LocalSession, models: PiModel[] | undefined) {
  if (!models?.length || models.some(({ id }) => id === session.modelId)) return session;
  return { ...session, modelId: models[0].id };
}
