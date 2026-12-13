import { ArrowDown, ArrowDownRight, ArrowRight, ArrowUp, Check, ChevronDown, CircleCheck, Clock3, Folder, FolderUp, Laptop, MessageSquare, Pencil, Play, Plus, Radio, RotateCw, Server, Square, X } from 'lucide-react';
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
  /** null for this computer, otherwise a saved SSH host's ID. */
  hostId: string | null;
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

const LOCAL = 'local';
const busyPhases = new Set<LocalSession['phase']>(['starting', 'running', 'stopping']);
const newId = () => crypto.randomUUID();
const newSession = (modelId = '', hostId: string | null = null): LocalSession => ({
  id: newId(), title: 'New session', hostId, projectId: null, cwd: null, runnerStarted: false, draft: '', modelId, effort: 'medium', levels: [],
  turns: [], queue: [], queuePaused: false, activeTurnId: null, phase: 'idle', notice: '',
  saved: false, transcript: 'loaded', lastState: null, updatedAt: '',
});
const interruptedNotice = 'Pi was working on this when Railyard closed. That work was stopped.';
const remoteInterruptedNotice = 'The relay on this host stopped while Pi was working. That work was stopped.';
const stoppedSession = 'This Pi session has stopped. Send your message again to restart it.';
const unreadableNotice = 'This session’s saved transcript could not be read.';
const restoredSession = (entry: SavedSession): LocalSession => ({
  ...newSession(entry.modelId ?? '', entry.hostId ?? null), id: entry.id, title: entry.title, cwd: entry.cwd, effort: entry.effort ?? 'medium',
  saved: true, transcript: 'unloaded', lastState: entry.state, updatedAt: entry.updatedAt,
  notice: entry.state === 'interrupted' ? entry.hostId ? remoteInterruptedNotice : interruptedNotice : '',
});
// A local turn left active was stopped when Railyard quit. A remote one may still be running.
const restoredTurn = (turn: SavedTurn, remote = false): LocalTurn => ({
  id: turn.id, prompt: turn.prompt, modelId: turn.modelId, modelName: turn.modelName, effort: turn.effort,
  text: turn.text, activity: turn.activity, status: turn.status === 'active' && !remote ? 'stopped' : turn.status,
  ...(turn.delivery ? { delivery: turn.delivery } : {}),
});
const stateMarks: Partial<Record<SavedSessionState, string>> = { interrupted: 'Interrupted', failed: 'Failed', working: 'Last seen working' };
const displayPath = (path: string) => path.replace(/\/$/u, '').split('/').at(-1) || path;
const hostMarks: Record<HostStatus, string> = { connected: 'Connected', connecting: 'Connecting', disconnected: 'Disconnected', attention: 'Needs attention' };
const runtimeKey = (session: LocalSession | undefined) => session?.hostId ?? LOCAL;

export function LocalApp() {
  const sessionsRef = useRef<LocalSession[]>([]);
  const [sessions, setSessions] = useState<LocalSession[]>(() => {
    const initial = [newSession()];
    sessionsRef.current = initial;
    return initial;
  });
  const [selectedId, setSelectedId] = useState(() => sessionsRef.current[0]?.id ?? '');
  const [runtimes, setRuntimes] = useState<Record<string, PiRuntimeInfo>>({ [LOCAL]: { status: 'checking', message: 'Looking for Pi…' } });
  const runtimesRef = useRef(runtimes);
  const runtimeNotices = useRef(new Map<string, string>()); // session ID → the not-ready notice it shows
  const [hosts, setHosts] = useState<RailyardHost[]>([]);
  const hostsRef = useRef(hosts);
  const [hostPanel, setHostPanel] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ alias: string; label: string; busy: boolean; error: string } | null>(null);
  const [folderChooser, setFolderChooser] = useState<{ sessionId: string; hostId: string; path: string; listing: RemoteFolderListing | null; error: string; loading: boolean } | null>(null);
  const [auth, setAuth] = useState<{ key: string; status: 'checking' | PiAuthInfo['status']; provider?: string; source?: PiAuthInfo['source'] }>({ key: '', status: 'checking' });
  const sending = useRef(new Set<string>());
  const selected = sessions.find(({ id }) => id === selectedId) ?? sessions[0];
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const runtime = runtimes[runtimeKey(selected)] ?? { status: 'checking', message: 'Connecting…' };
  const localRuntime = runtimes[LOCAL];
  const hostOf = (session: LocalSession | undefined) => session?.hostId ? hosts.find(({ id }) => id === session.hostId) : undefined;
  const hostLabel = (hostId: string | null) => hostId ? hostsRef.current.find(({ id }) => id === hostId)?.label ?? 'a remote host' : 'This computer';

  function updateSession(id: string, update: (session: LocalSession) => LocalSession) {
    const next = sessionsRef.current.map((session) => session.id === id ? update(session) : session);
    sessionsRef.current = next;
    setSessions(next);
  }

  function setRuntime(key: string, value: PiRuntimeInfo) {
    runtimesRef.current = { ...runtimesRef.current, [key]: value };
    setRuntimes(runtimesRef.current);
    if (value.status === 'ready' && value.models?.length) {
      // A "not ready" notice shown when a message could not be sent ("Connecting…") is cleared
      // once Pi is ready; the message is still in the composer.
      const clearNotice = (session: LocalSession) => {
        const shown = runtimeNotices.current.get(session.id);
        if (shown === undefined) return session;
        runtimeNotices.current.delete(session.id);
        return session.notice === shown ? { ...session, notice: '' } : session;
      };
      const next = sessionsRef.current.map((session) => runtimeKey(session) === key ? clearNotice(withKnownModel(session, value.models)) : session);
      sessionsRef.current = next;
      setSessions(next);
    }
  }

  function updateHost(host: RailyardHost) {
    const known = hostsRef.current.some(({ id }) => id === host.id);
    hostsRef.current = known ? hostsRef.current.map((entry) => entry.id === host.id ? host : entry) : [...hostsRef.current, host];
    setHosts(hostsRef.current);
    if (host.status === 'connected') {
      window.railyard?.inspect(host.id).then((result) => setRuntime(host.id, result)).catch(() => {});
    } else if (host.status !== 'connecting') {
      setRuntime(host.id, { status: 'checking', message: host.message ?? `Not connected to ${host.label}.` });
    }
  }

  // Show the new setting at once; put the old one back if saving it fails.
  function setAutoReconnect(host: RailyardHost, enabled: boolean) {
    const show = (autoReconnect: boolean) => {
      hostsRef.current = hostsRef.current.map((entry) => entry.id === host.id ? { ...entry, autoReconnect } : entry);
      setHosts(hostsRef.current);
    };
    show(enabled);
    return window.railyard?.hosts.setAutoReconnect(host.id, enabled).catch(() => show(!enabled));
  }

  // Catch-up finished for a remote session: reload its transcript from the cache if events
  // were replayed, and adopt the relay's view of whether Pi is still working.
  function onSynced(event: Extract<PiEvent, { type: 'synced' }>) {
    const api = window.railyard;
    const session = sessionsRef.current.find(({ id }) => id === event.sessionId);
    if (!api || !session) return;
    const finish = (turns?: LocalTurn[]) => {
      let nextTurn: LocalTurn | undefined;
      updateSession(event.sessionId, (current) => {
        const working = event.state === 'working';
        const wasRunning = Boolean(current.activeTurnId) && !working;
        const queue = [...current.queue];
        const phase: LocalSession['phase'] = working ? 'running' : event.state === 'failed' ? 'failed' : event.state === 'stopped' || event.state === 'interrupted' ? 'paused' : 'idle';
        const queuePaused = current.queuePaused || (wasRunning && phase !== 'idle');
        if (wasRunning && phase === 'idle' && !queuePaused && queue.length) nextTurn = queue.shift();
        const shownTurns = turns ?? current.turns;
        return {
          ...current,
          turns: working ? shownTurns : shownTurns.map((turn) => turn.status === 'active' ? { ...turn, status: 'stopped' } : turn),
          transcript: turns ? 'loaded' : current.transcript,
          queue, queuePaused,
          activeTurnId: working ? event.activeTurnId : null,
          phase: busyPhases.has(current.phase) && current.phase !== 'running' && !wasRunning ? current.phase : nextTurn ? 'starting' : phase,
          lastState: event.state,
          notice: current.notice.startsWith('Pi was working on this when you left') || (current.notice === remoteInterruptedNotice && event.state !== 'interrupted') ? '' : current.notice,
        };
      });
      if (nextTurn) void runTurn(event.sessionId, nextTurn, true);
    };
    // Replayed events went only to the cache, so reload from it, including for sessions started this run.
    if (event.replayed > 0) {
      api.loadSession(event.sessionId).then(({ turns }) => finish(turns.map((turn) => restoredTurn(turn, true)))).catch(() => finish());
    } else finish();
  }

  const eventHandler = useRef<(event: PiEvent) => void>(() => {});
  eventHandler.current = (event) => {
    if (event.type === 'host') { updateHost(event.host); return; }
    if (event.type === 'synced') { onSynced(event); return; }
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
    const loadHosts = api.hosts ? api.hosts.list().then((list) => { hostsRef.current = list; setHosts(list); }).catch(() => {}) : Promise.resolve();
    loadHosts.then(() => api.listSessions()).then((saved) => {
      const known = new Set(sessionsRef.current.map(({ id }) => id));
      const restored = saved.filter(({ id }) => !known.has(id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(restoredSession);
      if (!restored.length) return;
      const next = [...sessionsRef.current, ...restored.map((session) => withKnownModel(session, runtimesRef.current[runtimeKey(session)]?.models))];
      sessionsRef.current = next;
      setSessions(next);
    }).catch(() => {});
    api.inspect().then((result) => setRuntime(LOCAL, result)).catch((error: unknown) => {
      setRuntime(LOCAL, { status: 'unsupported', message: errorMessage(error) });
    });
    return unsubscribe;
  }, []);

  // Tells main which session is shown. Opening a remote session connects only its host.
  useEffect(() => {
    const api = window.railyard;
    if (!api?.openSession || !selected) return;
    api.openSession(selected.id, selected.hostId ?? undefined).catch(() => {});
  }, [selected?.id, selected?.hostId]);

  // A restored remote session that was working when Railyard last saw it.
  useEffect(() => {
    if (!selected?.hostId || !selected.saved || selected.lastState !== 'working' || busyPhases.has(selected.phase)) return;
    const host = hostOf(selected);
    if (host?.status === 'connected') return;
    const label = host?.label ?? 'the host';
    updateSession(selected.id, (current) => ({ ...current, notice: `Pi was working on this when you left. Connecting to ${label}…` }));
  }, [selected?.id]);

  const selectedRuntimeStatus = runtime.status;
  useEffect(() => {
    const api = window.railyard;
    const modelId = selected?.modelId;
    const key = runtimeKey(selected);
    const authKey = `${key}:${modelId}`;
    if (!api || selectedRuntimeStatus !== 'ready' || !modelId) return;
    let current = true;
    setAuth({ key: authKey, status: 'checking' });
    api.checkAuth(modelId, selected?.hostId ?? undefined).then((result) => {
      if (current) setAuth({ key: authKey, status: result.status, provider: result.provider, source: result.source });
    }).catch(() => {
      if (current) setAuth({ key: authKey, status: 'invalid' });
    });
    return () => { current = false; };
  }, [selected?.modelId, selected?.hostId, selectedRuntimeStatus]);

  // Levels are per session, so a restored or new session with the same model still needs them.
  useEffect(() => {
    const api = window.railyard;
    const modelId = selected?.modelId;
    if (!api || selectedRuntimeStatus !== 'ready' || !modelId) return;
    let current = true;
    api.thinkingLevels(modelId, selected?.hostId ?? undefined).then((levels) => {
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
  }, [selected?.id, selected?.modelId, selected?.hostId, selectedRuntimeStatus]);

  useEffect(() => {
    const api = window.railyard;
    if (!api || !selected || selected.transcript !== 'unloaded') return;
    const sessionId = selected.id;
    const remote = Boolean(selected.hostId);
    updateSession(sessionId, (session) => ({ ...session, transcript: 'loading' }));
    api.loadSession(sessionId).then(({ turns }) => {
      updateSession(sessionId, (session) => {
        // A message sent while the transcript was loading is already in both lists.
        const shown = new Set(session.turns.map(({ id }) => id));
        return { ...session, transcript: 'loaded', turns: [...turns.filter(({ id }) => !shown.has(id)).map((turn) => restoredTurn(turn, remote)), ...session.turns] };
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
    const session = newSession(selectedRef.current?.hostId ? runtimesRef.current[LOCAL]?.models?.[0]?.id ?? '' : selectedRef.current?.modelId || runtimesRef.current[LOCAL]?.models?.[0]?.id || '');
    sessionsRef.current = [session, ...sessionsRef.current];
    setSessions(sessionsRef.current);
    setSelectedId(session.id);
  }

  function chooseHost(sessionId: string, hostId: string | null) {
    const models = runtimesRef.current[hostId ?? LOCAL]?.models;
    updateSession(sessionId, (session) => session.turns.length || session.saved ? session : {
      ...session, hostId, projectId: null, cwd: null, levels: [], notice: '',
      modelId: models?.length ? (models.some(({ id }) => id === session.modelId) ? session.modelId : models[0].id) : '',
    });
  }

  async function chooseProject(sessionId: string) {
    if (!window.railyard) return;
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (session?.hostId) {
      openFolderChooser(sessionId, session.hostId, '');
      return;
    }
    try {
      const project = await window.railyard.chooseProject();
      if (!project) return;
      updateSession(sessionId, (current) => current.turns.length || current.saved ? current : { ...current, projectId: project.id, cwd: project.path, notice: '' });
    } catch (error) {
      updateSession(sessionId, (current) => ({ ...current, notice: errorMessage(error) }));
    }
  }

  function openFolderChooser(sessionId: string, hostId: string, path: string) {
    setFolderChooser({ sessionId, hostId, path, listing: null, error: '', loading: true });
    window.railyard?.hosts.listDirectories(hostId, path || undefined).then((listing) => {
      setFolderChooser((current) => current && current.sessionId === sessionId ? { ...current, listing, path: listing.path, loading: false, error: '' } : current);
    }).catch((error: unknown) => {
      setFolderChooser((current) => current && current.sessionId === sessionId ? { ...current, loading: false, error: errorMessage(error) } : current);
    });
  }

  function useRemoteFolder(path: string) {
    if (!folderChooser) return;
    const { sessionId } = folderChooser;
    updateSession(sessionId, (current) => current.turns.length || current.saved ? current : { ...current, cwd: path, notice: '' });
    setFolderChooser(null);
  }

  async function runTurn(sessionId: string, turn: LocalTurn, fromQueue = false, submittedDraft?: string) {
    const api = window.railyard;
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    const hasFolder = Boolean(session?.cwd && (session.projectId || session.saved || session.hostId));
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
        // A saved session has no projectId: main reads its folder (and host) from the session cache.
        const target = session.hostId && !session.saved ? { hostId: session.hostId, cwd: session.cwd ?? '' } : session.projectId ? { projectId: session.projectId } : {};
        const started = await api.startSession({ sessionId, ...target, modelId: turn.modelId, thinkingLevel: turn.effort });
        if (started.cwd) updateSession(sessionId, (current) => ({ ...current, cwd: started.cwd ?? current.cwd }));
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
          // A remote start that failed can be retried: the relay keeps the session.
          // A local Pi that exited is started again by the next message.
          runnerStarted: current.hostId || errorMessage(error) === stoppedSession ? false : current.runnerStarted,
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
      updateSession(session.id, (current) => ({ ...current, notice: session.hostId ? `Choose a folder on ${hostLabel(session.hostId)} before sending a message.` : 'Choose a project folder before sending a message.' }));
      return;
    }
    if (runtime.status !== 'ready') {
      const notice = runtime.message ?? 'Pi is not ready.';
      runtimeNotices.current.set(session.id, notice);
      updateSession(session.id, (current) => ({ ...current, notice }));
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
    if (!api || !selected) return;
    const key = `${runtimeKey(selected)}:${modelId}`;
    setAuth({ key, status: 'checking' });
    api.checkAuth(modelId, selected.hostId ?? undefined).then((result) => setAuth({ key, status: result.status, provider: result.provider, source: result.source }))
      .catch(() => setAuth({ key, status: 'invalid' }));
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
    const previous = selected.phase;
    updateSession(sessionId, (current) => ({ ...current, phase: 'stopping', notice: 'Stopping Pi…' }));
    try {
      const result = await window.railyard?.stopSession(sessionId);
      if (!result?.stopped) updateSession(sessionId, (current) => ({ ...current, phase: current.activeTurnId ? 'running' : 'idle', notice: '' }));
      else if (starting) updateSession(sessionId, (current) => ({ ...current, phase: 'paused', queuePaused: true, notice: 'Pi startup stopped.' }));
    } catch (error) {
      // A remote stop that could not reach the host leaves the turn running there.
      updateSession(sessionId, (current) => ({ ...current, phase: current.hostId ? previous : 'failed', notice: errorMessage(error) }));
    }
  }

  function resumeQueue() {
    if (!selected || busyPhases.has(selected.phase) || !selected.queue.length) return;
    const [turn, ...queue] = selected.queue;
    updateSession(selected.id, (current) => ({ ...current, queue, queuePaused: false, phase: 'starting', notice: '' }));
    void runTurn(selected.id, turn, true);
  }

  // Retry goes through openSession, which connects the host without holding it open.
  function retryHost(hostId: string) {
    const api = window.railyard;
    const host = hostsRef.current.find(({ id }) => id === hostId);
    if (!api || !selected || !host) return;
    updateHost({ ...host, status: 'connecting', message: undefined });
    api.openSession(selected.id, hostId).catch(() => {});
  }

  async function addHost() {
    const api = window.railyard;
    if (!api || !adding || adding.busy) return;
    const alias = adding.alias.trim();
    if (!alias) { setAdding({ ...adding, error: 'Enter an SSH host alias or user@host.' }); return; }
    setAdding({ ...adding, busy: true, error: '' });
    try {
      const host = await api.hosts.add(alias, adding.label.trim() || undefined);
      updateHost(host);
      setAdding(null);
      setHostPanel(host.status === 'connected' ? null : host.id);
    } catch (error) {
      setAdding((current) => current && { ...current, busy: false, error: errorMessage(error) });
    }
  }

  async function removeHost(host: RailyardHost) {
    const api = window.railyard;
    if (!api) return;
    try {
      await api.hosts.remove(host.id);
    } catch (error) {
      if (!window.confirm(errorMessage(error))) return;
      try { await api.hosts.remove(host.id, true); } catch (second) { window.alert(errorMessage(second)); return; }
    }
    hostsRef.current = hostsRef.current.filter(({ id }) => id !== host.id);
    setHosts(hostsRef.current);
    setHostPanel(null);
  }

  if (!selected) return null;
  const isBusy = busyPhases.has(selected.phase);
  const currentAuth = auth.key === `${runtimeKey(selected)}:${selected.modelId}` ? auth : null;
  const selectedHost = hostOf(selected);
  const remote = Boolean(selected.hostId);
  const hostDown = remote && selectedHost?.status !== 'connected';
  const hostNotice = remote && selectedHost && (selectedHost.status === 'disconnected' || selectedHost.status === 'attention') && selectedHost.message
    ? `${selected.lastState === 'working' ? 'Pi was working on this when you left. ' : ''}${selectedHost.message}` : '';
  const hostConnecting = remote && selectedHost?.status === 'connecting';
  const editable = !selected.turns.length && !selected.saved;
  const machineName = selectedHost?.label ?? 'This computer';

  return <div className="workspace local-workspace" style={{ gridTemplateColumns: '240px minmax(0, 1fr)' }}>
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><Laptop /></span><span>Railyard</span></div>
      <button className="new-session" onClick={createSession}><Plus /><span>New Session</span><kbd title="Command or Control + N">⌘ N</kbd></button>
      {window.railyard?.hosts && <section className="hosts-section" aria-label="Hosts">
        <div className="nav-label hosts-label"><span>Hosts</span>
          <button type="button" className="add-host" onClick={() => setAdding(adding ? null : { alias: '', label: '', busy: false, error: '' })} aria-expanded={Boolean(adding)}><Plus /> Add host</button>
        </div>
        {adding && <form className="host-form" aria-label="Add host" onSubmit={(event) => { event.preventDefault(); void addHost(); }}>
          <input aria-label="SSH host" placeholder="SSH alias or user@host" value={adding.alias} disabled={adding.busy} autoFocus
            onChange={(event) => setAdding({ ...adding, alias: event.target.value })} />
          <input aria-label="Host label" placeholder="Label (optional)" value={adding.label} disabled={adding.busy}
            onChange={(event) => setAdding({ ...adding, label: event.target.value })} />
          {adding.error && <p className="host-error" role="alert">{adding.error}</p>}
          <div className="host-actions">
            <button type="submit" disabled={adding.busy}>{adding.busy ? 'Checking host…' : 'Add'}</button>
            <button type="button" onClick={() => setAdding(null)} disabled={adding.busy}>Cancel</button>
          </div>
        </form>}
        <ul className="host-list">
          {hosts.map((host) => <li key={host.id}>
            <button className="tree-row host-row" aria-expanded={hostPanel === host.id} onClick={() => setHostPanel(hostPanel === host.id ? null : host.id)} title={host.alias}>
              <Server /><span>{host.label}</span>
              <span className={`host-status is-${host.status}`} role="img" aria-label={hostMarks[host.status]} title={hostMarks[host.status]} />
            </button>
            {hostPanel === host.id && <div className="host-panel">
              <p className="host-alias">{host.alias}</p>
              {host.message && <p className={host.status === 'attention' ? 'host-error' : 'host-message'}>{host.message}</p>}
              <label className="host-setting"><input type="checkbox" checked={host.autoReconnect}
                onChange={(event) => void setAutoReconnect(host, event.target.checked)} />
                <span>Reconnect automatically when sessions were working</span></label>
              <div className="host-actions">
                {host.status === 'connected' || host.status === 'connecting'
                  ? <button type="button" onClick={() => window.railyard?.hosts.disconnect(host.id).then(updateHost).catch(() => {})}>Disconnect</button>
                  : <button type="button" onClick={() => window.railyard?.hosts.connect(host.id).then(updateHost).catch(() => {})}>Connect</button>}
                <button type="button" onClick={() => void removeHost(host)}>Remove</button>
              </div>
            </div>}
          </li>)}
        </ul>
      </section>}
      <div className="nav-label">Sessions</div>
      <nav className="session-nav" aria-label="Local sessions"><ul className="session-list local-session-list">
        {sessions.map((entry) => {
          const mark = entry.lastState && (entry.lastState !== 'working' || (entry.hostId && !busyPhases.has(entry.phase))) ? stateMarks[entry.lastState] : undefined;
          const label = entry.hostId ? hosts.find(({ id }) => id === entry.hostId)?.label ?? 'Remote host' : null;
          return <li key={entry.id}><button className="session-row tree-row" aria-current={entry.id === selected.id ? 'page' : undefined}
            onClick={() => setSelectedId(entry.id)} title={label ? `${entry.title} · ${label}` : entry.title}><MessageSquare /><span>{entry.title}</span>
            {label && <small className="session-host">{label}</small>}
            {mark && <span className={`session-state-mark is-${entry.lastState}`} role="img" aria-label={mark} title={mark} />}
          </button></li>;
        })}
      </ul></nav>
      <div className="sidebar-status"><Radio /><span>{localRuntime?.status === 'ready' ? `Pi ${localRuntime.version}` : 'Pi not ready'}</span><span className={`status-dot${localRuntime?.status === 'ready' ? '' : ' is-offline'}`} /></div>
    </aside>
    <main className="chat local-chat">
      <header className="session-header">
        <div className="session-heading"><MessageSquare /><h1>{selected.title}</h1></div>
        <div className="context">
          {hosts.length > 0 && editable ? <label className="machine" title="Where Pi runs">{remote ? <Server /> : <Laptop />}
            <select aria-label="Host" value={selected.hostId ?? LOCAL} onChange={(event) => chooseHost(selected.id, event.target.value === LOCAL ? null : event.target.value)}>
              <option value={LOCAL}>This computer</option>
              {hosts.map((host) => <option key={host.id} value={host.id}>{host.label}</option>)}
            </select><ChevronDown className="select-arrow" /></label>
            : <div className="machine" title={remote ? `Runs on ${machineName}` : 'Runs on this computer'}>{remote ? <Server /> : <Laptop />}<span>{machineName}</span></div>}
          <span className="context-divider" />
          <button className="folder-trigger local-folder" title={selected.cwd ?? 'Choose a project folder'} disabled={!editable || hostDown}
            onClick={() => void chooseProject(selected.id)}><Folder /><span>{selected.cwd ? displayPath(selected.cwd) : 'Choose project'}</span><ChevronDown /></button>
        </div>
      </header>
      {(hostNotice || hostConnecting && selected.notice) ? <div className={`local-banner${hostNotice && selectedHost?.status === 'attention' ? ' is-error' : ''}`} role="status">
        <span>{hostNotice || selected.notice}</span>
        {hostNotice && <button type="button" className="banner-action" onClick={() => retryHost(selected.hostId as string)}><RotateCw /> Retry</button>}
      </div> : selected.notice && <div className={`local-banner${selected.phase === 'failed' ? ' is-error' : ''}`} role="status">{selected.notice}</div>}
      {runtime.status !== 'ready' && !remote && <div className="runtime-banner" role="status"><strong>{runtime.status === 'missing' ? 'Install Pi to start a local session.' : runtime.status === 'no-models' ? 'No Pi models are scoped.' : runtime.status === 'unsupported' ? 'Pi needs attention.' : 'Looking for Pi…'}</strong><span>{runtime.message}</span></div>}
      <div className={`transcript${selected.turns.length === 0 ? ' is-empty' : ''}`} role="region" aria-label="Conversation" tabIndex={selected.turns.length ? 0 : undefined}>
        {!selected.turns.length && selected.saved ? <div className="empty-state">
          {selected.transcript === 'loading' || selected.transcript === 'unloaded' ? <p>Loading the saved conversation…</p> : <p>No saved messages to show.</p>}
        </div> : !selected.turns.length ? <div className="empty-state">
          <div className="empty-mark">{remote ? <Server /> : <Laptop />}</div><h2>{selected.cwd ? 'Start a conversation' : remote ? `Choose a folder on ${machineName}` : 'Choose a project'}</h2>
          <p>{selected.cwd ? <>Pi is ready to work in <strong title={selected.cwd}>{displayPath(selected.cwd)}</strong>{remote ? <> on {machineName}</> : null}.</> : remote ? `Pi will run on ${machineName} and keep working if Railyard disconnects.` : 'Choose a local project folder to give Pi a working directory.'}</p>
          {selected.cwd ? <span className="empty-meta"><ArrowDownRight /> Your first message starts a Pi session.</span>
            : <button className="inline-action" disabled={hostDown} onClick={() => void chooseProject(selected.id)}><Folder /> {remote ? 'Choose remote folder' : 'Choose project folder'}</button>}
        </div> : <div className="conversation" role="log" aria-label="Conversation messages">
          {selected.turns.map((turn) => <article className="turn" key={turn.id}>
            <div className="user-message"><div className="message-meta"><span>You</span>{turn.delivery && <small className="simulated-tag">{turn.delivery === 'next' ? 'Next' : 'Queued'}</small>}<small>{turn.modelName} · {turn.effort}</small></div>
              <div className="prompt">{turn.prompt}</div></div>
            <div className="assistant-message"><div className="assistant-avatar">{remote ? <Server /> : <Laptop />}</div><div className="response">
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
        <textarea aria-label="Message" placeholder={remote ? `Message Pi on ${machineName}…` : 'Message Pi…'} value={selected.draft} rows={2}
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
            {runtime.status !== 'ready' && selected.modelId && <option value={selected.modelId}>{selected.modelId}</option>}
          </select><ChevronDown /></label>
          <label className="option"><span>Effort</span><select aria-label="Effort" value={selected.effort} disabled={!selected.levels.length}
            onChange={(event) => updateSession(selected.id, (current) => ({ ...current, effort: event.target.value }))}>
            {selected.levels.map((level) => <option key={level}>{level}</option>)}
            {!selected.levels.length && <option>{selected.effort}</option>}
          </select><ChevronDown /></label>
          <button type="button" className="credential-status" title="Refresh Pi credential status" aria-label="Refresh Pi credential status" disabled={!selected.modelId || currentAuth?.status === 'checking' || runtime.status !== 'ready'} onClick={() => refreshAuth(selected.modelId)}>
            {runtime.status !== 'ready' && remote ? <span>{hostConnecting ? 'Connecting…' : 'Not connected'}</span>
              : currentAuth?.status === 'ready' ? <><Check /> <span>{currentAuth.provider} · {currentAuth.source === 'api-key' ? 'API key' : 'Account sign-in'}</span></>
                : currentAuth?.status === 'checking' || !currentAuth ? <span>Checking sign-in…</span>
                  : <span>{currentAuth.status === 'not_ready' ? 'Sign in to Pi' : 'Check Pi sign-in'}</span>}
          </button>
          {isBusy ? <button type="button" className="send stop" onClick={() => void stop()} disabled={hostDown}
            title={hostDown ? `Stop is unavailable while Railyard is disconnected from ${machineName}. Pi keeps working there.` : 'Stop Pi'}><Square /><span>{selected.phase === 'stopping' ? 'Stopping' : 'Stop'}</span></button>
            : <button type="submit" className="send" disabled={!selected.draft.trim()} title="Send to Pi (Enter)"><span>Send</span><ArrowDown /></button>}
        </div>
      </form>
      <div className="composer-note"><span><kbd>↵</kbd> {isBusy ? 'send next' : 'send'}</span><span aria-hidden="true">·</span>
        {isBusy && <><span><kbd>Tab</kbd> queue</span><span aria-hidden="true">·</span></>}
        <span><kbd>⌘↵</kbd> new line</span></div>
      {folderChooser && <div className="folder-chooser-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setFolderChooser(null); }}>
        <div className="folder-chooser" role="dialog" aria-modal="true" aria-label={`Choose a folder on ${hostLabel(folderChooser.hostId)}`}>
          <div className="folder-chooser-header"><Server /><h2>Choose a folder on {hostLabel(folderChooser.hostId)}</h2>
            <button type="button" className="icon-button" aria-label="Close" onClick={() => setFolderChooser(null)}><X /></button></div>
          <form className="folder-path" onSubmit={(event) => { event.preventDefault(); openFolderChooser(folderChooser.sessionId, folderChooser.hostId, folderChooser.path); }}>
            <input aria-label="Remote folder path" value={folderChooser.path} placeholder="~/projects"
              onChange={(event) => setFolderChooser({ ...folderChooser, path: event.target.value })} />
            <button type="submit">Go</button>
          </form>
          {folderChooser.error && <p className="host-error" role="alert">{folderChooser.error}</p>}
          <ul className="folder-list" aria-label="Folders" aria-busy={folderChooser.loading}>
            {folderChooser.listing?.parent && <li><button type="button" onClick={() => openFolderChooser(folderChooser.sessionId, folderChooser.hostId, folderChooser.listing?.parent ?? '')}><FolderUp /> <span>..</span></button></li>}
            {folderChooser.listing?.entries.filter((name) => !name.startsWith('.')).map((name) => <li key={name}>
              <button type="button" onClick={() => openFolderChooser(folderChooser.sessionId, folderChooser.hostId, `${folderChooser.listing?.path.replace(/\/$/u, '')}/${name}`)}><Folder /> <span>{name}</span></button>
            </li>)}
            {folderChooser.loading && <li className="folder-empty">Loading…</li>}
            {!folderChooser.loading && folderChooser.listing && !folderChooser.listing.entries.some((name) => !name.startsWith('.')) && <li className="folder-empty">No folders here.</li>}
          </ul>
          <div className="host-actions folder-chooser-actions">
            <button type="button" className="primary" disabled={!folderChooser.listing || folderChooser.loading} onClick={() => useRemoteFolder(folderChooser.listing?.path ?? '')}>Use this folder</button>
            <button type="button" onClick={() => setFolderChooser(null)}>Cancel</button>
          </div>
        </div>
      </div>}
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
