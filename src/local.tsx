import { Archive, ArchiveRestore, ArrowDown, ArrowDownRight, ArrowRight, ArrowUp, Check, ChevronDown, ChevronRight, CircleCheck, Clock3, FileDiff, Folder, FolderUp, Laptop, LoaderCircle, MessageSquare, Pencil, Play, Plus, RotateCw, Server, Square, SquareTerminal, TriangleAlert, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { SidePanel, emptyPanel, panel, usePanelLayout } from './side-panel';
import type { PanelState } from './side-panel';
import { closeTerminal, focusTerminal, onTerminalEnded, terminalBusy, terminalShown } from './terminal-view';
import { HostTerminalTabs } from './host-terminals';
import { MAX_SESSION_NAME, cleanSessionName } from './session-name';
import { PRODUCT_NAME } from './product';
import { BUILTIN_COMMANDS, BUILTIN_NAMES, argumentEntries, argumentQuery, commandQuery, completeCommand, matchCommands, mergeCommands, nextEnabled, parseCommand, sourceLabel } from './slash-commands';
import type { SlashEntry } from './slash-commands';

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
  /** Pi's own error for a failed turn. */
  errorMessage?: string;
};
type LocalSession = {
  id: string;
  title: string;
  /** J: named by hand. The automatic title from the first message never replaces it. */
  titleManual: boolean;
  /** J: a name given before main knew the session (a draft): sent once its Pi starts. */
  titleUnsent: boolean;
  /** J: why a remote session's name is kept on this computer only for now, or ''. */
  titleNote: string;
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
  /** A1: when the session was archived (from Railyard's session cache), or null. */
  archivedAt: string | null;
};

const LOCAL = 'local';
const busyPhases = new Set<LocalSession['phase']>(['starting', 'running', 'stopping']);
const newId = () => crypto.randomUUID();
const newSession = (modelId = '', hostId: string | null = null): LocalSession => ({
  id: newId(), title: 'New session', titleManual: false, titleUnsent: false, titleNote: '', hostId, projectId: null, cwd: null, runnerStarted: false, draft: '', modelId, effort: 'medium', levels: [],
  turns: [], queue: [], queuePaused: false, activeTurnId: null, phase: 'idle', notice: '',
  saved: false, transcript: 'loaded', lastState: null, updatedAt: '', archivedAt: null,
});
const interruptedNotice = `Pi was working on this when ${PRODUCT_NAME} closed. That work was stopped.`;
const remoteInterruptedNotice = 'The relay on this host stopped while Pi was working. That work was stopped.';
const stoppedSession = 'This Pi session has stopped. Send your message again to restart it.';
const unreadableNotice = 'This session’s saved transcript could not be read.';
const restoredSession = (entry: SavedSession): LocalSession => ({
  ...newSession(entry.modelId ?? '', entry.hostId ?? null), id: entry.id, title: entry.title, cwd: entry.cwd, effort: entry.effort ?? 'medium',
  titleManual: entry.titleSource === 'manual', titleNote: entry.titlePending ? renameNote() : '',
  saved: true, transcript: 'unloaded', lastState: entry.state, updatedAt: entry.updatedAt, archivedAt: entry.archivedAt ?? null,
  notice: entry.state === 'interrupted' ? entry.hostId ? remoteInterruptedNotice : interruptedNotice : '',
});
// A local turn left active was stopped when Railyard quit. A remote one may still be running.
const restoredTurn = (turn: SavedTurn, remote = false): LocalTurn => ({
  id: turn.id, prompt: turn.prompt, modelId: turn.modelId, modelName: turn.modelName, effort: turn.effort,
  text: turn.text, activity: turn.activity, status: turn.status === 'active' && !remote ? 'stopped' : turn.status,
  ...(turn.delivery ? { delivery: turn.delivery } : {}),
  ...(turn.status === 'error' && turn.errorMessage ? { errorMessage: turn.errorMessage } : {}),
});
const failedNotice = (errorMessage?: string) => errorMessage
  ? `Pi could not finish this response: ${errorMessage}`
  : 'Pi could not finish this response. Queued messages are paused.';
// A session restored or caught up in the failed state shows its last turn's error from Pi.
const restoredNotice = (notice: string, state: SavedSessionState | null, turns: LocalTurn[]) => {
  const last = turns.at(-1);
  return !notice && state === 'failed' && last?.status === 'error' && last.errorMessage ? failedNotice(last.errorMessage) : notice;
};
const stateMarks: Partial<Record<SavedSessionState, string>> = { interrupted: 'Interrupted', failed: 'Failed', working: 'Last seen working' };
const displayPath = (path: string) => path.replace(/\/$/u, '').split('/').at(-1) || path;
const hostMarks: Record<HostStatus, string> = { connected: 'Connected', connecting: 'Connecting', disconnected: 'Disconnected', attention: 'Needs attention' };
// A host row's Pi: its version when ready, "Pi not ready" once checked, nothing while checking.
const piLabel = (info: PiRuntimeInfo | undefined) => !info || info.status === 'checking' ? null : info.status === 'ready' ? `Pi ${info.version}` : 'Pi not ready';
const runtimeKey = (session: LocalSession | undefined) => session?.hostId ?? LOCAL;
// A1: how long the Undo toast stays after archiving.
const UNDO_MS = 8_000;
// Only a session in Railyard's session cache can be archived: one that has had a message.
const archivable = (session: LocalSession) => Boolean(window.railyard?.archiveSession) && (session.saved || session.turns.length > 0);
// D: a draft is a session with nothing sent yet (its host, folder, model, title and composer
// text). A window has at most one, and it is never saved: Railyard's session cache gets a
// session only when Pi accepts its first message.
const isDraft = (session: LocalSession) => !session.saved && !session.turns.length && !session.queue.length
  && !session.runnerStarted && !busyPhases.has(session.phase);
// A draft with text, a chosen folder, a name given by hand or a side panel tab is kept when it is left; an empty one is discarded.
const draftKept = (session: LocalSession, panelState?: PanelState) => Boolean(session.draft.trim() || session.cwd || session.titleManual || panelState?.tabs.length);
// J: a remote session's name kept on this computer only, and why.
const renameNote = (reason?: RenameResult['reason']) => reason === 'disconnected' ? `Name saved here; the host gets it when ${PRODUCT_NAME} reconnects.`
  : reason === 'relay_outdated' ? 'Name saved on this computer only: the host’s relay is an older version.'
  : 'Name saved on this computer only for now.';
type ArchiveConfirm = { sessionId: string; title: string; working: boolean; terminals: boolean; returnFocus: HTMLElement | null };
type ArchiveToast = { sessionId: string; title: string; wasSelected: boolean };

export function LocalApp() {
  const sessionsRef = useRef<LocalSession[]>([]);
  const [sessions, setSessions] = useState<LocalSession[]>(() => {
    const initial = [newSession()];
    sessionsRef.current = initial;
    return initial;
  });
  const [selectedId, setSelectedId] = useState(() => sessionsRef.current[0]?.id ?? '');
  // D: the session a launch opened in place of a draft. Until the user chooses it (or sends,
  // or opens its panel), a remote one connects nothing: main is told no session is open.
  const [passiveId, setPassiveId] = useState<string | null>(null);
  const chosen = useRef(false); // the user chose a session (or the draft) before the list loaded
  const [runtimes, setRuntimes] = useState<Record<string, PiRuntimeInfo>>({ [LOCAL]: { status: 'checking', message: 'Looking for Pi…' } });
  const runtimesRef = useRef(runtimes);
  const runtimeNotices = useRef(new Map<string, string>()); // session ID → the not-ready notice it shows
  const [hosts, setHosts] = useState<RailyardHost[]>([]);
  const hostsRef = useRef(hosts);
  const addingAlias = useRef(''); // the alias being added, so its row opens to show its checklist
  // E: the host whose page is shown in place of the chat (LOCAL for This computer), or null.
  const [hostView, setHostView] = useState<string | null>(null);
  const hostViewRef = useRef(hostView);
  hostViewRef.current = hostView;
  // E: each host page's terminal tabs, per host ID (LOCAL for This computer).
  const [hostTabs, setHostTabs] = useState<Record<string, PanelState>>({});
  const hostTabsRef = useRef(hostTabs);
  const [adding, setAdding] = useState<{ alias: string; label: string; busy: boolean; error: string } | null>(null);
  const [copySetup, setCopySetup] = useState<{ hostId: string; direction: PiSetupDirection } | null>(null);
  const [folderChooser, setFolderChooser] = useState<{ sessionId: string; hostId: string; path: string; listing: RemoteFolderListing | null; error: string; loading: boolean } | null>(null);
  const [auth, setAuth] = useState<{ key: string; status: 'checking' | PiAuthInfo['status']; provider?: string; source?: PiAuthInfo['source']; recheck?: boolean }>({ key: '', status: 'checking' });
  const sending = useRef(new Set<string>());
  // The side panel's tabs, per session ID. A session without an entry has no tabs.
  const [panels, setPanels] = useState<Record<string, PanelState>>({});
  const panelsRef = useRef(panels);
  const [panelFocus, setPanelFocus] = useState(0);
  // Settled Pi turns per session ID: a change refreshes that session's Diff tab.
  const [settledTurns, setSettledTurns] = useState<Record<string, number>>({});
  // A1: the Archived section (collapsed by default), the confirmation before archiving a working
  // session or one with a running terminal, and the Undo toast.
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archiveConfirm, setArchiveConfirm] = useState<ArchiveConfirm | null>(null);
  const [toast, setToast] = useState<ArchiveToast | null>(null);
  // J: the name being edited in place, in the chat header or in the session's row.
  const [renaming, setRenaming] = useState<{ sessionId: string; where: 'header' | 'row'; value: string } | null>(null);
  const renamingRef = useRef(renaming);
  renamingRef.current = renaming;
  // K1: Pi's own commands per session ID, read once its Pi has started; the composer's slash
  // list (the entry chosen for a query, and the text Esc closed it at) and whether it has focus.
  const [piCommands, setPiCommands] = useState<Record<string, SlashEntry[]>>({});
  const [slashPick, setSlashPick] = useState<{ sessionId: string; query: string; index: number } | null>(null);
  const [slashClosedAt, setSlashClosedAt] = useState<string | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  // K2: sessions whose conversation Pi is compacting: messages sent meanwhile are queued.
  const compacting = useRef(new Set<string>());
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const undoButton = useRef<HTMLButtonElement>(null);
  const chatArea = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const panelLayout = usePanelLayout(chatArea);
  const panelSheet = useRef(panelLayout.sheet);
  panelSheet.current = panelLayout.sheet;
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

  // E: shows a host's page in place of the chat until a session is chosen. LOCAL is This
  // computer. Focus goes to the page's heading.
  function openHostView(hostId: string) {
    setHostView(hostId);
    requestAnimationFrame(() => document.getElementById('host-page-title')?.focus());
  }

  function recheckLocalPi() {
    const api = window.railyard;
    if (!api) return;
    setRuntime(LOCAL, { status: 'checking', message: 'Looking for Pi…' });
    api.inspect().then((result) => setRuntime(LOCAL, result)).catch((error: unknown) => setRuntime(LOCAL, { status: 'unsupported', message: errorMessage(error) }));
  }

  function updateHost(host: RailyardHost) {
    const known = hostsRef.current.some(({ id }) => id === host.id);
    // A host being added shows its checklist while Railyard checks and sets it up.
    if (!known && host.alias === addingAlias.current) setHostView(host.id);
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

  // K3: "Load Pi extensions on <host>". Shown at once, put back if saving fails. Pi's model list
  // is read again, since an extension can add models.
  function setExtensions(hostId: string, enabled: boolean) {
    const api = window.railyard;
    if (!api?.hosts.setExtensions) return;
    const show = (extensions: boolean) => {
      if (hostId === LOCAL) setRuntimes((known) => ({ ...known, [LOCAL]: { ...known[LOCAL], extensions } }));
      else {
        hostsRef.current = hostsRef.current.map((entry) => entry.id === hostId ? { ...entry, extensions } : entry);
        setHosts(hostsRef.current);
      }
    };
    show(enabled);
    api.hosts.setExtensions(hostId, enabled).then(() => {
      const host = hostsRef.current.find(({ id }) => id === hostId);
      if (hostId === LOCAL) api.inspect().then((result) => setRuntime(LOCAL, result)).catch(() => {});
      else if (host?.status === 'connected') api.inspect(hostId).then((result) => setRuntime(hostId, result)).catch(() => {});
    }).catch(() => show(!enabled));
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
          notice: restoredNotice(current.notice.startsWith('Pi was working on this when you left') || (current.notice === remoteInterruptedNotice && event.state !== 'interrupted') ? '' : current.notice, event.state, shownTurns),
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
    // H5: git was installed on a host (or its command ended): its sessions' Diff tabs refresh.
    if (event.type === 'host-fix') {
      if (event.fix === 'install_git') {
        const ids = sessionsRef.current.filter((session) => session.hostId === event.hostId).map(({ id }) => id);
        setSettledTurns((current) => ({ ...current, ...Object.fromEntries(ids.map((id) => [id, (current[id] ?? 0) + 1])) }));
      }
      return;
    }
    if (event.type === 'synced') { onSynced(event); return; }
    // J: a remote session was renamed, here or by another client of its host.
    if (event.type === 'renamed') {
      updateSession(event.sessionId, (session) => ({ ...session, title: event.title, titleManual: true, titleNote: '' }));
      return;
    }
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
    setSettledTurns((current) => ({ ...current, [event.sessionId]: (current[event.sessionId] ?? 0) + 1 }));

    let nextTurn: LocalTurn | undefined;
    updateSession(event.sessionId, (session) => {
      const status: TurnStatus = event.aborted ? 'stopped' : event.failed ? 'error' : 'done';
      const queue = [...session.queue];
      const phase = event.aborted ? 'paused' : event.failed ? 'failed' : 'idle';
      const queuePaused = session.queuePaused || event.aborted || event.failed;
      if (phase === 'idle' && !queuePaused && queue.length) nextTurn = queue.shift();
      return {
        ...session,
        turns: session.turns.map((turn) => turn.id !== event.turnId ? turn
          : { ...turn, status, ...(status === 'error' && event.errorMessage ? { errorMessage: event.errorMessage } : {}) }),
        queue,
        queuePaused,
        activeTurnId: null,
        lastState: event.aborted ? 'stopped' : event.failed ? 'failed' : 'idle',
        phase: nextTurn ? 'starting' : phase,
        notice: event.aborted ? 'Pi stopped. Queued messages are paused.' : event.failed ? failedNotice(event.errorMessage) : '',
      };
    });
    if (nextTurn) void runTurn(event.sessionId, nextTurn, true);
  };

  useEffect(() => {
    const api = window.railyard;
    if (!api) return;
    const unsubscribe = api.onEvent((event) => eventHandler.current(event));
    const loadHosts = api.hosts ? api.hosts.list().then((list) => {
      hostsRef.current = list;
      setHosts(list);
      // A host already connected (the page reloaded) shows its Pi in its row too.
      for (const host of list) if (host.status === 'connected') api.inspect(host.id).then((result) => setRuntime(host.id, result)).catch(() => {});
    }).catch(() => {}) : Promise.resolve();
    loadHosts.then(() => api.listSessions()).then((saved) => {
      const known = new Set(sessionsRef.current.map(({ id }) => id));
      const restored = saved.filter(({ id }) => !known.has(id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(restoredSession);
      if (!restored.length) return;
      const next = [...sessionsRef.current, ...restored.map((session) => withKnownModel(session, runtimesRef.current[runtimeKey(session)]?.models))];
      sessionsRef.current = next;
      setSessions(next);
      // D: a launch opens the most recent session rather than an empty draft, which then goes.
      const shown = selectedRef.current;
      const latest = restored.find((session) => !session.archivedAt);
      if (latest && shown && !chosen.current && isDraft(shown) && !draftKept(shown, panelsRef.current[shown.id])) {
        setPassiveId(latest.id);
        setSelectedId(latest.id);
      }
    }).catch(() => {});
    api.inspect().then((result) => setRuntime(LOCAL, result)).catch((error: unknown) => {
      setRuntime(LOCAL, { status: 'unsupported', message: errorMessage(error) });
    });
    return unsubscribe;
  }, []);

  // Tells main which session is shown. Opening a remote session connects only its host. An
  // archived session shows its cached transcript and connects nothing: main is told no session is open.
  const selectedArchived = Boolean(selected?.archivedAt);
  const selectedPassive = Boolean(selected?.hostId && selected.id === passiveId);
  useEffect(() => {
    const api = window.railyard;
    if (!api?.openSession || !selected) return;
    (selectedArchived || selectedPassive ? api.openSession(null) : api.openSession(selected.id, selected.hostId ?? undefined)).catch(() => {});
  }, [selected?.id, selected?.hostId, selectedArchived, selectedPassive]);

  // D: an empty draft is discarded when another session is shown.
  const shownId = useRef<string | undefined>(undefined);
  useEffect(() => {
    const left = shownId.current;
    shownId.current = selected?.id;
    if (!left || left === selected?.id) return;
    const session = sessionsRef.current.find(({ id }) => id === left);
    if (session && isDraft(session) && !draftKept(session, panelsRef.current[left])) removeSession(left);
  }, [selected?.id]);

  // A remote session's terminals keep running on its host while Railyard is closed. Once its
  // host is connected, the ones no tab shows yet get their tabs back.
  const selectedHostStatus = hostOf(selected)?.status;
  const selectedStarted = Boolean(selected?.saved || selected?.runnerStarted);
  useEffect(() => {
    const terminals = window.railyard?.terminals;
    if (!terminals?.list || !selected?.hostId || !selectedStarted || selectedArchived || selectedPassive || selectedHostStatus !== 'connected') return;
    const sessionId = selected.id;
    terminals.list(sessionId).then(({ terminals: running }) => {
      const fresh = running.filter(({ terminalId }) => !terminalShown(terminalId));
      if (fresh.length) updatePanel(sessionId, (state) => panel.restoreTerminals(state, fresh));
    }).catch(() => {});
  }, [selected?.id, selectedHostStatus, selectedStarted, selectedArchived, selectedPassive]);

  // E2: a remote host's terminals keep running there while Railyard is closed. Once its page is
  // shown and the host is connected, the ones no tab shows yet get their tabs back.
  const viewHostStatus = hostView && hostView !== LOCAL ? hosts.find(({ id }) => id === hostView)?.status : undefined;
  useEffect(() => {
    const terminals = window.railyard?.terminals;
    if (!terminals?.listHome || !hostView || viewHostStatus !== 'connected') return;
    const hostId = hostView;
    terminals.listHome(hostId).then(({ terminals: running }) => {
      const fresh = running.filter(({ terminalId }) => !terminalShown(terminalId));
      if (fresh.length) updateHostTabs(hostId, (state) => panel.restoreTerminals(state, fresh));
    }).catch(() => {});
  }, [hostView, viewHostStatus]);

  // A restored remote session that was working when Railyard last saw it.
  useEffect(() => {
    if (!selected?.hostId || !selected.saved || selected.archivedAt || selectedPassive || selected.lastState !== 'working' || busyPhases.has(selected.phase)) return;
    const host = hostOf(selected);
    if (host?.status === 'connected') return;
    const label = host?.label ?? 'the host';
    updateSession(selected.id, (current) => ({ ...current, notice: `Pi was working on this when you left. Connecting to ${label}…` }));
  }, [selected?.id, selectedArchived, selectedPassive]);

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

  // K1: once a session's Pi has started, its own commands join the slash list. Read again each
  // time its Pi starts (after an exit, or a relaunch).
  const selectedRunning = Boolean(selected?.runnerStarted);
  useEffect(() => {
    const api = window.railyard;
    if (!api?.listCommands || !selected || !selectedRunning) return;
    const sessionId = selected.id;
    let current = true;
    api.listCommands(sessionId).then(({ commands }) => {
      if (current) setPiCommands((known) => ({ ...known, [sessionId]: commands.map((command) => ({ ...command, description: command.description ?? '' })) }));
    }).catch(() => {});
    return () => { current = false; };
  }, [selected?.id, selectedRunning]);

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
        const loaded = [...turns.filter(({ id }) => !shown.has(id)).map((turn) => restoredTurn(turn, remote)), ...session.turns];
        return { ...session, transcript: 'loaded', turns: loaded, notice: restoredNotice(session.notice, session.lastState, loaded) };
      });
    }).catch(() => {
      updateSession(sessionId, (session) => ({ ...session, transcript: 'unreadable', notice: session.notice || unreadableNotice }));
    });
  }, [selected?.id, selected?.transcript]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape' && panelSheet.current && !hostViewRef.current && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        // Esc closes the panel's sheet, unless a dialog is open over it.
        const sessionId = selectedRef.current?.id;
        if (sessionId && panelsRef.current[sessionId]?.open && !document.querySelector('[role="dialog"]')) {
          event.preventDefault();
          hidePanel();
        }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && (event.key.toLowerCase() === 'a' || event.code === 'KeyA')) {
        // A1: archive the selected session, or unarchive it when it is archived.
        event.preventDefault();
        if (!event.repeat && !hostViewRef.current) archiveShortcut.current();
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key === 'n') {
        event.preventDefault();
        createSession();
      } else if (hostViewRef.current) {
        // E: on a host's page ⌘/Ctrl+J opens a terminal there; ⌘/Ctrl+\ does nothing (no session is shown).
        if (key === 'j' || key === '\\' || event.code === 'Backslash') event.preventDefault();
        if (key === 'j' && !event.repeat) addHostTerminal(hostViewRef.current);
      } else if (key === 'j') {
        event.preventDefault();
        changePanel(panel.addTerminal);
      } else if (key === '\\' || event.code === 'Backslash') {
        event.preventDefault();
        const sessionId = selectedRef.current?.id;
        if (sessionId && panelsRef.current[sessionId]?.open) hidePanel();
        else changePanel(panel.toggle);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  const archiveShortcut = useRef<() => void>(() => {});
  archiveShortcut.current = () => {
    const session = selectedRef.current;
    if (!session || archiveConfirm || document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
    if (session.archivedAt) void unarchive(session.id);
    else if (archivable(session)) void requestArchive(session.id);
  };

  // ---- A1: archive and unarchive -------------------------------------------------

  /** Archive, asking first when Pi is working on the session or one of its terminals runs a program. */
  async function requestArchive(sessionId: string) {
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (!session || session.archivedAt || !archivable(session)) return;
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const working = busyPhases.has(session.phase);
    const tabs = (panelsRef.current[sessionId]?.tabs ?? []).filter((tab) => tab.kind === 'terminal');
    const terminals = (await Promise.all(tabs.map((tab) => terminalBusy(tab.id)))).some(Boolean);
    if (working || terminals) {
      setArchiveConfirm({ sessionId, title: session.title, working, terminals, returnFocus });
      return;
    }
    await archive(sessionId);
  }

  function cancelArchive() {
    const focus = archiveConfirm?.returnFocus;
    setArchiveConfirm(null);
    if (focus?.isConnected) requestAnimationFrame(() => focus.focus());
  }

  /** Stops Pi with the existing stop when it is working; false if it could not be stopped. */
  async function stopForArchive(sessionId: string) {
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (!session || !busyPhases.has(session.phase)) return true;
    return stopSession(sessionId);
  }

  async function archive(sessionId: string) {
    const api = window.railyard;
    if (!api?.archiveSession) return;
    if (!await stopForArchive(sessionId)) return;
    let archivedAt: string;
    try {
      ({ archivedAt } = await api.archiveSession(sessionId));
    } catch (error) {
      updateSession(sessionId, (current) => ({ ...current, notice: errorMessage(error) }));
      return;
    }
    // Its terminal tabs close, ending their shells (a remote session's: main closed them on the host).
    for (const tab of panelsRef.current[sessionId]?.tabs ?? []) if (tab.kind === 'terminal') closeTerminal(tab.id);
    if (panelsRef.current[sessionId]) {
      const { [sessionId]: _closed, ...rest } = panelsRef.current;
      panelsRef.current = rest;
      setPanels(rest);
    }
    const active = sessionsRef.current.filter((session) => !session.archivedAt);
    const index = active.findIndex(({ id }) => id === sessionId);
    const wasSelected = selectedRef.current?.id === sessionId;
    const title = active[index]?.title ?? 'Session';
    updateSession(sessionId, (current) => ({ ...current, archivedAt }));
    if (wasSelected) {
      // Selection moves to the next session in the list, or the one before it at the end.
      const next = active[index + 1] ?? active[index - 1];
      if (next) setSelectedId(next.id);
      else createSession(false);
    }
    showToast({ sessionId, title, wasSelected });
  }

  function showToast(next: ArchiveToast) {
    clearTimeout(toastTimer.current);
    setToast(next);
    // Focus goes to Undo, unless the shortcut was pressed while typing.
    const typing = document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLInputElement;
    if (!typing) requestAnimationFrame(() => undoButton.current?.focus());
    toastTimer.current = setTimeout(() => dismissToast(), UNDO_MS);
  }

  function dismissToast() {
    clearTimeout(toastTimer.current);
    const hadFocus = Boolean(document.activeElement?.closest('.archive-toast'));
    setToast(null);
    if (hadFocus) requestAnimationFrame(() => document.querySelector<HTMLElement>('.local-session-list .session-row[aria-current="page"]')?.focus());
  }

  async function undoArchive() {
    if (!toast) return;
    const { sessionId, wasSelected } = toast;
    clearTimeout(toastTimer.current);
    setToast(null);
    if (await unarchive(sessionId, wasSelected) && wasSelected) {
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.local-session-list .session-row[aria-current="page"]')?.focus());
    }
  }

  /** Puts an archived session back in the list (at its place by last activity). */
  async function unarchive(sessionId: string, select = false) {
    const api = window.railyard;
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (!api?.unarchiveSession || !session?.archivedAt) return Boolean(session);
    const { archivedAt } = session;
    updateSession(sessionId, (current) => ({ ...current, archivedAt: null }));
    if (select) setSelectedId(sessionId);
    if (toast?.sessionId === sessionId) { clearTimeout(toastTimer.current); setToast(null); }
    try {
      await api.unarchiveSession(sessionId);
      return true;
    } catch (error) {
      updateSession(sessionId, (current) => ({ ...current, archivedAt, notice: errorMessage(error) }));
      return false;
    }
  }

  async function unarchiveAll() {
    const ids = sessionsRef.current.filter((session) => session.archivedAt).map(({ id }) => id);
    for (const id of ids) await unarchive(id);
    setArchivedOpen(false);
  }

  useEffect(() => () => clearTimeout(toastTimer.current), []);

  function updatePanel(sessionId: string, update: (state: PanelState) => PanelState) {
    panelsRef.current = { ...panelsRef.current, [sessionId]: update(panelsRef.current[sessionId] ?? emptyPanel) };
    setPanels(panelsRef.current);
  }

  /** Changes the shown session's panel from a button or shortcut, and moves focus to its active tab. */
  function changePanel(update: (state: PanelState) => PanelState) {
    const sessionId = selectedRef.current?.id;
    if (!sessionId || selectedRef.current?.archivedAt) return;
    setPassiveId(null);
    updatePanel(sessionId, update);
    setPanelFocus((count) => count + 1);
  }

  /**
   * H5: opens a terminal tab running an assisted fix's command for a host, in the shown
   * session's panel. The tab is not tied to that session's folder: main runs the command in the
   * home folder. Main builds the command from the host and fix IDs; `command` is only shown
   * until main says what it runs.
   */
  function openFix(hostId: string, fix: AssistFix, command?: string) {
    const host = hostsRef.current.find(({ id }) => id === hostId);
    if (!host) return;
    const add = (state: PanelState) => panel.addFixTerminal(state, { hostId, hostLabel: host.label, fix, ...(command ? { command } : {}) }, `${fixTitles[fix]} · ${host.label}`);
    // E: from a host's page, the tab opens among that page's terminals.
    if (hostViewRef.current === hostId) {
      const next = add(hostTabsRef.current[hostId] ?? emptyPanel);
      updateHostTabs(hostId, () => next);
      focusHostTab(next.activeId, true);
      return;
    }
    changePanel(add);
  }

  /** E: changes a host page's terminal tabs. */
  function updateHostTabs(hostId: string, update: (state: PanelState) => PanelState) {
    hostTabsRef.current = { ...hostTabsRef.current, [hostId]: update(hostTabsRef.current[hostId] ?? emptyPanel) };
    setHostTabs(hostTabsRef.current);
  }

  /** E2: why a new terminal can't open on a host's page now, or '' when it can. */
  function hostTerminalUnavailable(hostId: string) {
    if (hostId === LOCAL) return '';
    const host = hostsRef.current.find(({ id }) => id === hostId);
    return host?.status === 'connected' ? '' : `Connect to ${host?.label ?? 'the host'} to open a terminal there.`;
  }

  /** E2: a new terminal on a host's page, in the host's home folder. Focus goes into it. */
  function addHostTerminal(hostId: string) {
    if (!window.railyard?.terminals?.openHome || hostTerminalUnavailable(hostId)) return;
    const next = panel.addTerminal(hostTabsRef.current[hostId] ?? emptyPanel);
    updateHostTabs(hostId, () => next);
    focusHostTab(next.activeId, true);
  }

  /** E: moves focus to a host page's tab, or into its terminal once it shows one. */
  function focusHostTab(tabId: string | null, terminal = false) {
    if (!tabId) return;
    let tries = 0;
    const attempt = () => {
      const tab = document.querySelector<HTMLElement>(`.host-page [data-tab-id="${tabId}"]`);
      // The page scrolls to its terminals, so the new tab is on screen.
      tab?.closest('.host-terminal-area')?.scrollIntoView({ block: 'nearest' });
      if (terminal && focusTerminal(tabId)) return;
      if (terminal && tries++ < 10) { requestAnimationFrame(attempt); return; }
      tab?.focus();
    };
    requestAnimationFrame(attempt);
  }

  // C1: a terminal tab whose shell ended (exit, Ctrl-D, the shell died) closes, in whichever
  // session's panel it is. The last tab closing hides the panel; focus that was in the panel
  // goes to the next tab, or back to the composer.
  useEffect(() => onTerminalEnded((tabId) => {
    const sessionId = Object.keys(panelsRef.current).find((id) => panelsRef.current[id].tabs.some((tab) => tab.id === tabId));
    const hadFocus = Boolean(document.activeElement?.closest('.side-panel'));
    closeTerminal(tabId);
    // E: a host page's terminal tab closes the same way; focus goes to the next tab.
    const pageHost = Object.keys(hostTabsRef.current).find((id) => hostTabsRef.current[id].tabs.some((tab) => tab.id === tabId));
    if (pageHost) {
      const hadPageFocus = Boolean(document.activeElement?.closest('.host-terminal-area'));
      updateHostTabs(pageHost, (state) => panel.close(state, tabId));
      if (hadPageFocus) focusHostTab(hostTabsRef.current[pageHost].activeId);
      return;
    }
    if (!sessionId) return;
    updatePanel(sessionId, (state) => panel.close(state, tabId));
    if (!hadFocus || sessionId !== selectedRef.current?.id) return;
    const next = panelsRef.current[sessionId];
    requestAnimationFrame(() => {
      const tab = next.open && next.activeId ? document.querySelector<HTMLElement>(`.side-panel [data-tab-id="${next.activeId}"]`) : null;
      (tab ?? composer.current)?.focus();
    });
  }), []);

  /** Hides the panel. Focus inside it goes back to the composer. */
  function hidePanel() {
    const sessionId = selectedRef.current?.id;
    if (!sessionId) return;
    const hadFocus = Boolean(document.activeElement?.closest('.side-panel'));
    updatePanel(sessionId, panel.hide);
    if (hadFocus) requestAnimationFrame(() => composer.current?.focus());
  }

  /** D: shows the window's draft, starting one if there is none. Focus goes to the composer. */
  function createSession(focus = true) {
    const existing = sessionsRef.current.find(isDraft);
    if (focus) {
      chosen.current = true;
      setHostView(null);
      requestAnimationFrame(() => composer.current?.focus());
    }
    // The draft is shown as it was left: its host, folder, model and text are kept.
    if (existing) { selectSession(existing.id); return existing.id; }
    const session = newSession(selectedRef.current?.hostId ? runtimesRef.current[LOCAL]?.models?.[0]?.id ?? '' : selectedRef.current?.modelId || runtimesRef.current[LOCAL]?.models?.[0]?.id || '');
    sessionsRef.current = [session, ...sessionsRef.current];
    setSessions(sessionsRef.current);
    setSelectedId(session.id);
    return session.id;
  }

  /** E: "New session on <host>": the window's draft, with that host chosen. */
  function createSessionOn(hostId: string) {
    const draftId = createSession();
    const target = hostId === LOCAL ? null : hostId;
    if (sessionsRef.current.find(({ id }) => id === draftId)?.hostId !== target) chooseHost(draftId, target);
    return draftId;
  }

  /** The user chose a session: a remote one opened by the launch now connects its host. */
  function selectSession(sessionId: string) {
    chosen.current = true;
    setHostView(null);
    setPassiveId(null);
    setSelectedId(sessionId);
  }

  /** Removes a draft from the window. It was never saved, so main has nothing to forget. */
  function removeSession(sessionId: string) {
    for (const tab of panelsRef.current[sessionId]?.tabs ?? []) if (tab.kind === 'terminal') closeTerminal(tab.id);
    if (panelsRef.current[sessionId]) {
      const { [sessionId]: _removed, ...rest } = panelsRef.current;
      panelsRef.current = rest;
      setPanels(rest);
    }
    runtimeNotices.current.delete(sessionId);
    sessionsRef.current = sessionsRef.current.filter(({ id }) => id !== sessionId);
    setSessions(sessionsRef.current);
  }

  /** D: the draft's × button. Its text goes too; selection moves to the most recent session. */
  async function discardDraft(sessionId: string) {
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (!session || !isDraft(session)) return;
    const tabs = (panelsRef.current[sessionId]?.tabs ?? []).filter((tab) => tab.kind === 'terminal');
    if ((await Promise.all(tabs.map((tab) => terminalBusy(tab.id)))).some(Boolean)
      && !window.confirm('Discard this draft?\n\nA program is still running in one of its terminals. Discarding closes its terminals and stops it.')) return;
    const wasSelected = selectedRef.current?.id === sessionId;
    removeSession(sessionId);
    if (wasSelected) {
      const next = sessionsRef.current.find((entry) => !entry.archivedAt);
      if (next) setSelectedId(next.id);
      else createSession(false);
    }
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.local-session-list .session-row[aria-current="page"]')?.focus());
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

  // ---- J: renaming by hand ----------------------------------------------------------

  /** Shows the name editor for a session, in the chat header or in its row. */
  function startRename(sessionId: string, where: 'header' | 'row') {
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (!session || session.archivedAt) return;
    renameEnded.current = false;
    setRenaming({ sessionId, where, value: session.title });
  }

  const renameEnded = useRef(false);
  /** Enter or leaving the field saves; Esc cancels. Focus goes back to where editing started
   *  when it ended from the keyboard. */
  function endRename(save: boolean, refocus: boolean) {
    const editing = renamingRef.current;
    if (!editing || renameEnded.current) return;
    renameEnded.current = true;
    // Committed at once, so focus is back on the title or row before the next key arrives.
    flushSync(() => setRenaming(null));
    if (save) void renameSession(editing.sessionId, editing.value);
    if (refocus) {
      const target = editing.where === 'header' ? document.querySelector<HTMLElement>('.session-header .session-title')
        : document.querySelector<HTMLElement>(`.session-row[data-session-id="${CSS.escape(editing.sessionId)}"]`);
      target?.focus();
    }
  }

  /** Saves a name given by hand. An empty one keeps the old name. A draft's stays in the window
   *  until its Pi starts; any other goes to main, which saves it and tells Pi or the host. */
  async function renameSession(sessionId: string, value: string) {
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    const title = cleanSessionName(value);
    if (!session || !title || title === session.title) return;
    const previous = { title: session.title, titleManual: session.titleManual, titleUnsent: session.titleUnsent, titleNote: session.titleNote };
    const unsent = !session.saved && !session.runnerStarted && !session.turns.length;
    updateSession(sessionId, (current) => ({ ...current, title, titleManual: true, titleUnsent: unsent, titleNote: '' }));
    const api = window.railyard;
    if (unsent || !api?.renameSession) return;
    try {
      const result = await api.renameSession(sessionId, title);
      updateSession(sessionId, (current) => current.title !== title ? current : { ...current, title: result.title, titleNote: result.synced === false ? renameNote(result.reason) : '' });
    } catch (error) {
      // Main does not know the session yet (its Pi stopped before a message was saved): the
      // name stays here and goes with the next message.
      if (errorMessage(error) === 'This session is not saved.') {
        updateSession(sessionId, (current) => current.title !== title ? current : { ...current, titleUnsent: true });
        return;
      }
      updateSession(sessionId, (current) => current.title !== title ? current : { ...current, ...previous, notice: errorMessage(error) });
    }
  }

  /** A name given before the session's Pi started goes to main once it has. */
  async function sendUnsentName(sessionId: string) {
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    const api = window.railyard;
    if (!session?.titleUnsent || !api?.renameSession) return;
    try {
      const result = await api.renameSession(sessionId, session.title);
      updateSession(sessionId, (current) => ({ ...current, titleUnsent: false, titleNote: result.synced === false ? renameNote(result.reason) : '' }));
    } catch {} // The name stays in the window; the next send tries again.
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
        await sendUnsentName(sessionId);
      }
      updateSession(sessionId, (current) => ({
        ...current,
        runnerStarted: true,
        title: current.turns.length || current.saved || current.titleManual ? current.title : turn.prompt.split('\n')[0].slice(0, 44) || 'New session',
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
    setPassiveId(null);
    // K2: the app's own slash commands run now, through Pi's RPC; they are never a message.
    // Anything else that looks like one goes to Pi as text only if Pi listed it, or the user says so.
    const command = parseCommand(session.draft);
    if (command && BUILTIN_NAMES.has(command.name)) { void runBuiltin(session, command.name, command.args); return; }
    if (command && !(session.runnerStarted && piCommands[session.id]?.some(({ name, needsApproval }) => name === command.name && !needsApproval))
      && !window.confirm(`Send '/${command.name}' to Pi as text?`)) return;
    // A1: sending a message to an archived session unarchives it first. The unarchive request
    // reaches main before the message does.
    if (session.archivedAt) void unarchive(session.id);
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
    if (busyPhases.has(session.phase) || compacting.current.has(session.id) || mode === 'queue') {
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

  // ---- K2: the app's slash commands -----------------------------------------------------

  /** Starts Pi for a session that has a conversation but no running Pi in this window, as the
   *  next message would. False (with a notice) when it cannot. */
  async function ensureStarted(sessionId: string) {
    const api = window.railyard;
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (!api || !session) return false;
    if (session.runnerStarted) return true;
    if (!session.modelId || runtimesRef.current[runtimeKey(session)]?.status !== 'ready') {
      updateSession(sessionId, (current) => ({ ...current, notice: runtimesRef.current[runtimeKey(session)]?.message ?? 'Pi is not ready.' }));
      return false;
    }
    const target = session.hostId && !session.saved ? { hostId: session.hostId, cwd: session.cwd ?? '' } : session.projectId ? { projectId: session.projectId } : {};
    const started = await api.startSession({ sessionId, ...target, modelId: session.modelId, thinkingLevel: session.effort || 'medium' });
    updateSession(sessionId, (current) => ({ ...current, runnerStarted: true, cwd: started.cwd ?? current.cwd }));
    await sendUnsentName(sessionId);
    return true;
  }

  /** Runs one of the app's commands (BUILTIN_COMMANDS) typed in a session's composer. */
  async function runBuiltin(session: LocalSession, name: string, args: string) {
    const api = window.railyard;
    const sessionId = session.id;
    const say = (notice: string) => updateSession(sessionId, (current) => ({ ...current, notice }));
    const clear = (notice = '') => updateSession(sessionId, (current) => ({ ...current, draft: '', notice }));
    const where = session.hostId ? hostLabel(session.hostId) : 'this computer';
    if (name === 'model') {
      const models = runtimesRef.current[runtimeKey(session)]?.models ?? [];
      const model = models.find(({ id }) => id === args);
      if (!model) { say(args ? `Pi has no model “${args}” on ${where}. Type /model and a space to see the models it offers.` : 'Type a model after /model, for example /model provider/id.'); return; }
      updateSession(sessionId, (current) => ({ ...current, modelId: model.id, draft: '', notice: '' }));
      if (session.runnerStarted && api?.runCommand) api.runCommand(sessionId, 'model', { modelId: model.id }).catch((error: unknown) => say(errorMessage(error)));
      return;
    }
    if (name === 'thinking') {
      const levels = session.levels;
      if (!levels.includes(args)) { say(args ? `“${args}” is not a thinking level for this model. Choose one of: ${levels.join(', ') || 'none yet'}.` : `Type a level after /thinking: ${levels.join(', ')}.`); return; }
      updateSession(sessionId, (current) => ({ ...current, effort: args, draft: '', notice: '' }));
      if (session.runnerStarted && api?.runCommand) api.runCommand(sessionId, 'thinking', { level: args }).catch((error: unknown) => say(errorMessage(error)));
      return;
    }
    if (name === 'name') {
      if (!args) { say('Type a name after /name.'); return; }
      clear();
      void renameSession(sessionId, args);
      return;
    }
    if (name === 'new') {
      clear();
      await newFromSession(session);
      return;
    }
    // compact, stats, export and copy need the session's Pi.
    if (!session.saved && !session.turns.length) { say(name === 'compact' ? 'Nothing to compact yet: send a message first.' : 'This session has no conversation yet: send a message first.'); return; }
    if (name === 'compact' && (busyPhases.has(session.phase) || compacting.current.has(sessionId))) { say('Pi is working on this session. Try /compact when it finishes.'); return; }
    if (!api?.runCommand) { say(`/${name} needs the desktop app.`); return; }
    clear(name === 'compact' ? 'Compacting the conversation…' : '');
    if (name === 'compact') compacting.current.add(sessionId);
    try {
      if (!(await ensureStarted(sessionId))) return;
      if (name === 'compact') {
        const result = await api.runCommand(sessionId, 'compact', args ? { instructions: args } : {});
        say(`Pi compacted the conversation: about ${count(result.tokensBefore)} → ${count(result.estimatedTokensAfter)} tokens.`);
      } else if (name === 'stats') {
        say(statsNotice(await api.runCommand(sessionId, 'stats', {})));
      } else if (name === 'export') {
        const result = await api.runCommand(sessionId, 'export', {});
        say(result.cancelled ? '' : `Saved this session to ${result.path}${session.hostId ? ` on ${where}` : ''}.`);
      } else if (name === 'copy') {
        const { text } = await api.runCommand(sessionId, 'copy', {});
        say(text === null ? 'Pi has no reply to copy yet.' : await copyText(text) ? 'Copied Pi’s last reply.' : 'The reply could not be copied to the clipboard.');
      }
    } catch (error) {
      updateSession(sessionId, (current) => ({ ...current, notice: errorMessage(error), runnerStarted: errorMessage(error) === stoppedSession ? false : current.runnerStarted }));
    } finally {
      if (name === 'compact') {
        compacting.current.delete(sessionId);
        // Messages sent while Pi compacted were queued: the first one goes now.
        const current = sessionsRef.current.find(({ id }) => id === sessionId);
        if (current && !busyPhases.has(current.phase) && !current.queuePaused && current.queue.length) {
          const [turn, ...queue] = current.queue;
          updateSession(sessionId, (latest) => ({ ...latest, queue, phase: 'starting' }));
          void runTurn(sessionId, turn, true);
        }
      }
    }
  }

  /** /new: the window's draft, on the same host and in the same folder. A local folder is named
   *  to main by the session it came from; main gives the draft a project ID for it. */
  async function newFromSession(session: LocalSession) {
    const draftId = createSessionOn(session.hostId ?? LOCAL);
    if (!session.cwd || draftId === session.id) return;
    const folder = (projectId: string | null, cwd: string) => updateSession(draftId, (current) => current.turns.length || current.saved ? current : { ...current, projectId, cwd, notice: '' });
    if (session.hostId) { folder(null, session.cwd); return; }
    if (session.projectId) { folder(session.projectId, session.cwd); return; }
    try {
      const project = await window.railyard?.projectFromSession?.(session.id);
      if (project) folder(project.id, project.path);
    } catch (error) {
      updateSession(draftId, (current) => ({ ...current, notice: errorMessage(error) }));
    }
  }

  function refreshAuth(modelId: string) {
    const api = window.railyard;
    if (!api || !selected) return;
    const key = `${runtimeKey(selected)}:${modelId}`;
    setAuth({ key, status: 'checking', recheck: true });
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
    await stopSession(selected.id);
  }

  /** Stops Pi for a session. False when the stop failed (a remote host that can't be reached). */
  async function stopSession(sessionId: string) {
    const session = sessionsRef.current.find(({ id }) => id === sessionId);
    if (!session) return false;
    const starting = session.phase === 'starting' && !session.activeTurnId;
    const previous = session.phase;
    updateSession(sessionId, (current) => ({ ...current, phase: 'stopping', notice: 'Stopping Pi…' }));
    try {
      const result = await window.railyard?.stopSession(sessionId);
      if (!result?.stopped) updateSession(sessionId, (current) => ({ ...current, phase: current.activeTurnId ? 'running' : 'idle', notice: '' }));
      else if (starting) updateSession(sessionId, (current) => ({ ...current, phase: 'paused', queuePaused: true, notice: 'Pi startup stopped.' }));
      return true;
    } catch (error) {
      // A remote stop that could not reach the host leaves the turn running there.
      updateSession(sessionId, (current) => ({ ...current, phase: current.hostId ? previous : 'failed', notice: errorMessage(error) }));
      return false;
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
    addingAlias.current = alias;
    try {
      const host = await api.hosts.add(alias, adding.label.trim() || undefined);
      updateHost(host);
      setAdding(null);
      setHostView(host.status === 'connected' ? null : host.id);
    } catch (error) {
      setAdding((current) => current && { ...current, busy: false, error: errorMessage(error) });
    } finally {
      addingAlias.current = '';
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
    for (const tab of hostTabsRef.current[host.id]?.tabs ?? []) closeTerminal(tab.id);
    updateHostTabs(host.id, () => emptyPanel);
    if (hostViewRef.current === host.id) setHostView(null);
  }

  if (!selected) return null;
  // D: the draft is at the top of the list.
  const activeSessions = sessions.filter((session) => !session.archivedAt).sort((a, b) => Number(isDraft(b)) - Number(isDraft(a)));
  // Most recently archived first.
  const archivedSessions = sessions.filter((session) => session.archivedAt).sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''));
  // J: the name editor: Enter or leaving it saves, Esc cancels, an empty name keeps the old one.
  const nameField = (entry: LocalSession) => <input className="session-name-input" aria-label="Session name" value={renaming?.value ?? entry.title}
    maxLength={MAX_SESSION_NAME} autoFocus spellCheck={false} onFocus={(event) => event.currentTarget.select()}
    onChange={(event) => { const value = event.target.value; setRenaming((current) => current && { ...current, value }); }}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); endRename(true, true); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); endRename(false, true); }
    }}
    onBlur={() => endRename(true, false)} />;
  const sessionRow = (entry: LocalSession) => {
    const mark = entry.lastState && (entry.lastState !== 'working' || (entry.hostId && !busyPhases.has(entry.phase))) ? stateMarks[entry.lastState] : undefined;
    const label = entry.hostId ? hosts.find(({ id }) => id === entry.hostId)?.label ?? 'Remote host' : null;
    if (renaming?.sessionId === entry.id && renaming.where === 'row') return <div className="session-row tree-row is-renaming"><MessageSquare />{nameField(entry)}</div>;
    return <button className={`session-row tree-row${isDraft(entry) ? ' is-draft' : ''}`} aria-current={entry.id === selected.id && !hostView ? 'page' : undefined}
      data-session-id={entry.id} aria-keyshortcuts={entry.archivedAt ? undefined : 'F2'}
      onClick={() => selectSession(entry.id)} onDoubleClick={() => startRename(entry.id, 'row')}
      onKeyDown={(event) => { if (event.key === 'F2' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) { event.preventDefault(); startRename(entry.id, 'row'); } }}
      title={`${label ? `${entry.title} · ${label}` : entry.title}${entry.archivedAt ? '' : ' (double-click or F2 to rename)'}`}><MessageSquare /><span>{entry.title}</span>
      {label && <small className="session-host">{label}</small>}
      {mark && <span className={`session-state-mark is-${entry.lastState}`} role="img" aria-label={mark} title={mark} />}
    </button>;
  };
  const archived = Boolean(selected.archivedAt);
  const isBusy = busyPhases.has(selected.phase);
  const localPiMark = localRuntime?.status === 'ready' ? { status: 'connected', label: 'Pi ready' }
    : !localRuntime || localRuntime.status === 'checking' ? { status: 'connecting', label: 'Checking Pi' } : { status: 'attention', label: 'Pi not ready' };
  const currentAuth = auth.key === `${runtimeKey(selected)}:${selected.modelId}` ? auth : null;
  // F1: the credential chip shows only when something is wrong (not signed in, a missing or
  // rejected key, a failed check), and while a click on it checks again. Nothing when ready.
  const authProblem = runtime.status !== 'ready' || !selected.modelId || !currentAuth ? null
    : currentAuth.status === 'checking' ? (currentAuth.recheck ? 'checking' : null)
      : currentAuth.status === 'ready' ? null : currentAuth.status;
  const selectedHost = hostOf(selected);
  const remote = Boolean(selected.hostId);
  const hostDown = remote && selectedHost?.status !== 'connected';
  const hostNotice = remote && selectedHost && (selectedHost.status === 'disconnected' || selectedHost.status === 'attention') && selectedHost.message
    ? `${selected.lastState === 'working' ? 'Pi was working on this when you left. ' : ''}${selectedHost.message}` : '';
  const hostConnecting = remote && selectedHost?.status === 'connecting';
  const editable = !selected.turns.length && !selected.saved;
  const machineName = selectedHost?.label ?? 'This computer';
  const panelState = panels[selected.id] ?? emptyPanel;
  const panelOpen = !archived && panelState.open && panelState.tabs.length > 0;
  const activeTab = panelOpen ? panelState.tabs.find(({ id }) => id === panelState.activeId) : undefined;
  // E: the host whose page is shown: null for This computer, undefined for none (the chat).
  const pageHost = hostView === LOCAL ? null : hostView ? hosts.find(({ id }) => id === hostView) : undefined;
  // K1: the slash list while "/name" is typed at the start of the message: the app's commands,
  // and Pi's once its Pi has started for this session.
  // K2: after "/model " or "/thinking ", the models or levels.
  const argumentSlash = argumentQuery(selected.draft);
  const slashQuery = argumentSlash ? `${argumentSlash.command} ${argumentSlash.query}` : commandQuery(selected.draft);
  const slashEntries = argumentSlash ? matchCommands(argumentEntries(argumentSlash.command, runtime.models ?? [], selected.levels, argumentSlash.command === 'model' ? selected.modelId : selected.effort), argumentSlash.query)
    : slashQuery === null ? [] : matchCommands(mergeCommands(BUILTIN_COMMANDS, selected.runnerStarted ? piCommands[selected.id] ?? [] : []), slashQuery);
  // A command typed in full closes the list, so Enter runs it.
  const slashTyped = slashEntries.some((entry) => completeCommand(entry).trimEnd() === selected.draft.trimEnd());
  const slashOpen = composerFocused && slashEntries.length > 0 && !slashTyped && slashClosedAt !== selected.draft;
  const pickedIndex = slashPick && slashPick.sessionId === selected.id && slashPick.query === slashQuery ? slashPick.index : -1;
  const slashActive = slashOpen ? (slashEntries[pickedIndex] && !slashEntries[pickedIndex].needsApproval ? pickedIndex : nextEnabled(slashEntries, -1, 1)) : -1;
  const chooseSlash = (entry: SlashEntry) => {
    const draft = completeCommand(entry);
    updateSession(selected.id, (current) => ({ ...current, draft }));
  };

  return <div className="workspace local-workspace" style={{ gridTemplateColumns: '240px minmax(0, 1fr)' }}>
    <aside className="sidebar">
      <div className="brand"><span>{PRODUCT_NAME}</span></div>
      <button className="new-session" onClick={() => createSession()}><Plus /><span>New Session</span><kbd title="Command or Control + N">⌘ N</kbd></button>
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
          <li key={LOCAL}>
            <button className="tree-row host-row" data-host-row={LOCAL} aria-current={hostView === LOCAL ? 'page' : undefined} onClick={() => openHostView(LOCAL)} title="Pi on this computer">
              <Laptop /><span>This computer</span>
              {piLabel(localRuntime) && <small className="host-pi">{piLabel(localRuntime)}</small>}
              <span className={`host-status is-${localPiMark.status}`} role="img" aria-label={localPiMark.label} title={localRuntime?.status === 'ready' ? localPiMark.label : localRuntime?.message ?? localPiMark.label} />
            </button>
          </li>
          {hosts.map((host) => <li key={host.id}>
            <button className="tree-row host-row" data-host-row={host.id} aria-current={hostView === host.id ? 'page' : undefined} onClick={() => openHostView(host.id)} title={host.alias}>
              <Server /><span>{host.label}</span>
              {host.status === 'connected' && piLabel(runtimes[host.id]) && <small className="host-pi">{piLabel(runtimes[host.id])}</small>}
              <span className={`host-status is-${host.status}`} role="img" aria-label={hostMarks[host.status]} title={hostMarks[host.status]} />
            </button>
          </li>)}
        </ul>
      </section>}
      <div className="nav-label">Sessions</div>
      <nav className="session-nav" aria-label="Local sessions"><ul className="session-list local-session-list">
        {activeSessions.map((entry) => {
          const working = busyPhases.has(entry.phase);
          const action = working ? 'Stop and archive' : 'Archive';
          return <li key={entry.id} className="session-item">{sessionRow(entry)}
            {isDraft(entry) && <button type="button" className="session-row-action" aria-label="Discard draft" title="Discard draft"
              onClick={() => void discardDraft(entry.id)}><X /></button>}
            {archivable(entry) && <button type="button" className="session-row-action" aria-label={`${action} ${entry.title}`} title={`${action} (⌘/Ctrl+Shift+A for the selected session)`}
              onClick={() => void requestArchive(entry.id)}><Archive /></button>}
          </li>;
        })}
      </ul>
      {archivedSessions.length > 0 && <div className="archived-section">
        <div className="archived-header">
          <button type="button" className="archived-toggle" aria-expanded={archivedOpen} aria-controls="archived-sessions" onClick={() => setArchivedOpen(!archivedOpen)}>
            {archivedOpen ? <ChevronDown /> : <ChevronRight />}<span>Archived ({archivedSessions.length})</span></button>
          {archivedOpen && window.railyard?.unarchiveSession && <button type="button" className="archived-all" onClick={() => void unarchiveAll()}>Unarchive all</button>}
        </div>
        {archivedOpen && <ul id="archived-sessions" className="session-list local-archived-list" aria-label="Archived sessions">
          {archivedSessions.map((entry) => <li key={entry.id} className="session-item">{sessionRow(entry)}
            {window.railyard?.unarchiveSession && <button type="button" className="session-row-action" aria-label={`Unarchive ${entry.title}`} title="Unarchive"
              onClick={() => void unarchive(entry.id)}><ArchiveRestore /></button>}
          </li>)}
        </ul>}
      </div>}
      </nav>
      {localRuntime && localRuntime.status !== 'ready' && localRuntime.status !== 'checking' && <button type="button" className="sidebar-warning"
        title={localRuntime.message} onClick={() => openHostView(LOCAL)}><TriangleAlert /><span>Pi isn’t ready on this computer</span></button>}
    </aside>
    <div className="chat-area" ref={chatArea}>
    {pageHost !== undefined ? <HostPage key={hostView} host={pageHost} runtime={runtimes[hostView as string]}
      sessions={activeSessions.filter((entry) => !isDraft(entry) && (entry.hostId ?? LOCAL) === hostView)}
      onOpenSession={(sessionId) => { selectSession(sessionId); requestAnimationFrame(() => composer.current?.focus()); }}
      onNewSession={() => createSessionOn(hostView as string)}
      onRecheckLocal={recheckLocalPi} onHost={updateHost}
      onCopySetup={(direction) => setCopySetup({ hostId: hostView as string, direction })}
      onOpenFix={(fix, command) => openFix(hostView as string, fix, command)}
      onAutoReconnect={(host, enabled) => void setAutoReconnect(host, enabled)}
      onExtensions={(enabled) => setExtensions(hostView as string, enabled)}
      onRemove={(host) => void removeHost(host)}
      sessionTitle={(id) => sessions.find((entry) => entry.id === id)?.title ?? 'Another session'}
      terminals={<HostTerminalTabs hostId={hostView as string} label={pageHost?.label ?? 'This computer'} remote={Boolean(pageHost)} unavailable={hostTerminalUnavailable(hostView as string)}
        state={hostTabs[hostView as string] ?? emptyPanel} onChange={(update) => updateHostTabs(hostView as string, update)} onNew={() => addHostTerminal(hostView as string)} />} />
    : <>
    <main className="chat local-chat" inert={panelOpen && panelLayout.sheet}>
      <header className="session-header">
        <div className="session-heading"><MessageSquare />
          {renaming?.sessionId === selected.id && renaming.where === 'header' ? nameField(selected)
            : <h1>{archived ? selected.title : <button type="button" className="session-title" title="Rename (click or F2)" aria-keyshortcuts="F2"
              onClick={() => startRename(selected.id, 'header')}
              onKeyDown={(event) => { if (event.key === 'F2') { event.preventDefault(); startRename(selected.id, 'header'); } }}>{selected.title}</button>}</h1>}
          {selected.titleNote && <span className="title-note" role="status" title={selected.titleNote}>{selected.titleNote}</span>}
        </div>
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
          <span className="context-divider" />
          <div className="panel-buttons" role="group" aria-label="Side panel">
            <button type="button" className="panel-button" aria-pressed={activeTab?.kind === 'terminal'} disabled={archived} title={archived ? 'Unarchive this session to open a terminal' : 'Show a terminal (⌘/Ctrl+J opens a new one)'}
              onClick={() => changePanel(panel.showTerminal)}><SquareTerminal /><span>Terminal</span></button>
            <button type="button" className="panel-button" aria-pressed={activeTab?.kind === 'diff'} disabled={archived} title={archived ? 'Unarchive this session to see its diff' : 'Show the diff (⌘/Ctrl+\\ shows or hides the panel)'}
              onClick={() => changePanel(panel.showDiff)}><FileDiff /><span>Diff</span></button>
          </div>
          {archived && window.railyard?.unarchiveSession ? <button type="button" className="header-action" aria-keyshortcuts="Control+Shift+A Meta+Shift+A"
            title="Unarchive (⌘/Ctrl+Shift+A)" onClick={() => void unarchive(selected.id)}><ArchiveRestore /><span>Unarchive</span></button>
            : !archived && archivable(selected) && <button type="button" className="header-action" aria-keyshortcuts="Control+Shift+A Meta+Shift+A"
              title={`${isBusy ? 'Stop Pi and archive' : 'Archive'} (⌘/Ctrl+Shift+A)`} onClick={() => void requestArchive(selected.id)}><Archive /><span>{isBusy ? 'Stop and archive' : 'Archive'}</span></button>}
        </div>
      </header>
      {(hostNotice || hostConnecting && selected.notice) ? <div className={`local-banner${hostNotice && selectedHost?.status === 'attention' ? ' is-error' : ''}`} role="status">
        <span>{hostNotice || selected.notice}</span>
        {hostNotice && selectedHost && offersCopy(selectedHost) && window.railyard?.hosts.planPiSetupCopy && <button type="button" className="banner-action"
          onClick={() => setCopySetup({ hostId: selectedHost.id, direction: 'to_host' })}>Copy Pi setup from this computer…</button>}
        {hostNotice && <button type="button" className="banner-action" onClick={() => retryHost(selected.hostId as string)}><RotateCw /> Retry</button>}
      </div> : selected.notice && <div className={`local-banner${selected.phase === 'failed' ? ' is-error' : ''}`} role="status">{selected.notice}</div>}
      {archived && <div className="archived-banner"><Archive /><span>This session is archived. Its conversation is read-only; sending a message unarchives it.</span></div>}
      {runtime.status !== 'ready' && !remote && <div className="runtime-banner" role="status"><strong>{runtime.status === 'missing' ? 'Install Pi to start a local session.' : runtime.status === 'no-models' ? 'No Pi models are scoped.' : runtime.status === 'unsupported' ? 'Pi needs attention.' : 'Looking for Pi…'}</strong><span>{runtime.message}</span></div>}
      <div className={`transcript${selected.turns.length === 0 ? ' is-empty' : ''}`} role="region" aria-label="Conversation" tabIndex={selected.turns.length ? 0 : undefined}>
        {!selected.turns.length && selected.saved ? <div className="empty-state">
          {selected.transcript === 'loading' || selected.transcript === 'unloaded' ? <p>Loading the saved conversation…</p> : <p>No saved messages to show.</p>}
        </div> : !selected.turns.length ? <div className="empty-state">
          <div className="empty-mark">{remote ? <Server /> : <Laptop />}</div><h2>{selected.cwd ? 'Start a conversation' : remote ? `Choose a folder on ${machineName}` : 'Choose a project'}</h2>
          <p>{selected.cwd ? <>Pi is ready to work in <strong title={selected.cwd}>{displayPath(selected.cwd)}</strong>{remote ? <> on {machineName}</> : null}.</> : remote ? `Pi will run on ${machineName} and keep working if ${PRODUCT_NAME} disconnects.` : 'Choose a local project folder to give Pi a working directory.'}</p>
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
              {turn.status === 'error' && turn.errorMessage && <p className="turn-error"><span>Pi reported:</span> {turn.errorMessage}</p>}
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
        {slashOpen && <ul className="slash-menu" id="slash-commands" role="listbox" aria-label="Commands">
          {slashEntries.map((entry, index) => <li key={entry.name} id={`slash-option-${index}`} role="option" aria-selected={index === slashActive}
            aria-disabled={entry.needsApproval ? true : undefined} ref={index === slashActive ? (element) => element?.scrollIntoView({ block: 'nearest' }) : undefined}
            onMouseDown={(event) => event.preventDefault()} onClick={() => { if (!entry.needsApproval) chooseSlash(entry); }}>
            <span className="slash-label"><span className="slash-name">{entry.label ?? `/${entry.name}`}</span>{entry.argumentHint && <span className="slash-hint">{entry.argumentHint}</span>}</span>
            <span className="slash-description">{entry.needsApproval ? 'needs approval in Pi' : entry.description}</span>
            {!entry.label && <span className="slash-source">{sourceLabel(entry.source)}</span>}
          </li>)}
        </ul>}
        <textarea ref={composer} aria-label="Message" placeholder={remote ? `Message Pi on ${machineName}…` : 'Message Pi…'} value={selected.draft} rows={2}
          role="combobox" aria-autocomplete="list" aria-expanded={slashOpen} aria-controls={slashOpen ? 'slash-commands' : undefined}
          aria-activedescendant={slashActive >= 0 ? `slash-option-${slashActive}` : undefined}
          onFocus={() => setComposerFocused(true)} onBlur={() => setComposerFocused(false)}
          onChange={(event) => {
            // Esc keeps the list closed only until the text changes: deleting the "/" and typing it again opens it.
            setSlashClosedAt(null);
            updateSession(selected.id, (current) => ({ ...current, draft: event.target.value }));
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.altKey) return;
            // K1: the slash list takes the arrows, Tab, Enter and Esc while it is open.
            if (slashOpen && !event.metaKey && !event.ctrlKey) {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const next = nextEnabled(slashEntries, slashActive, event.key === 'ArrowDown' ? 1 : -1);
                if (next >= 0) setSlashPick({ sessionId: selected.id, query: slashQuery ?? '', index: next });
                return;
              }
              if ((event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey && slashActive >= 0) {
                event.preventDefault();
                chooseSlash(slashEntries[slashActive]);
                return;
              }
              if (event.key === 'Escape' && !event.shiftKey) {
                event.preventDefault();
                setSlashClosedAt(selected.draft);
                return;
              }
            }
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
          {authProblem && <button type="button" className="credential-status" disabled={authProblem === 'checking'} onClick={() => refreshAuth(selected.modelId)}
            title={authProblem === 'not_ready' ? `Pi has no sign-in or API key for ${currentAuth?.provider ?? 'this model'}${remote ? ` on ${machineName}` : ''}. Sign in with Pi's /login or add a key, then click to check again.`
              : authProblem === 'invalid' ? 'Pi could not confirm a working sign-in or key for this model. Click to check again.' : undefined}>
            <TriangleAlert /><span>{authProblem === 'checking' ? 'Checking sign-in…' : authProblem === 'not_ready' ? 'Sign in to Pi' : 'Check Pi sign-in'}</span>
          </button>}
          {isBusy ? <button type="button" className="send stop" onClick={() => void stop()} disabled={hostDown}
            title={hostDown ? `Stop is unavailable while ${PRODUCT_NAME} is disconnected from ${machineName}. Pi keeps working there.` : 'Stop Pi'}><Square /><span>{selected.phase === 'stopping' ? 'Stopping' : 'Stop'}</span></button>
            : <button type="submit" className="send" disabled={!selected.draft.trim()} title="Send to Pi (Enter)"><span>Send</span><ArrowDown /></button>}
        </div>
      </form>
      <div className="composer-note"><span><kbd>↵</kbd> {isBusy ? 'send next' : 'send'}</span><span aria-hidden="true">·</span>
        {isBusy && <><span><kbd>Tab</kbd> queue</span><span aria-hidden="true">·</span></>}
        <span><kbd>⌘↵</kbd> new line</span></div>
    </main>
    {!archived && <SidePanel key={selected.id} state={panelState} sessionId={selected.id} sessionTitle={selected.title} remote={Boolean(selected.hostId)}
      ready={selected.saved || selected.runnerStarted} settled={settledTurns[selected.id] ?? 0} layout={panelLayout} focusRequest={panelFocus}
      onChange={(update) => updatePanel(selected.id, update)} onHide={hidePanel}
      onInstallGit={selected.hostId && window.railyard?.hosts.openFixTerminal ? () => openFix(selected.hostId as string, 'install_git') : undefined} />}
    </>}
    </div>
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
      {archiveConfirm && <div className="folder-chooser-backdrop" onClick={(event) => { if (event.target === event.currentTarget) cancelArchive(); }}>
        <div className="archive-confirm" role="alertdialog" aria-modal="true" aria-labelledby="archive-confirm-title" aria-describedby="archive-confirm-text"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            cancelArchive();
          }}>
          <h2 id="archive-confirm-title">{archiveConfirm.working ? `Stop Pi and archive “${archiveConfirm.title}”?` : `Archive “${archiveConfirm.title}”?`}</h2>
          <p id="archive-confirm-text">{[
            archiveConfirm.working ? 'Pi is still working on this session. Archiving stops it first; the conversation so far is kept.' : '',
            archiveConfirm.terminals ? 'A program is still running in one of its terminals. Archiving closes its terminals and stops it.' : '',
          ].filter(Boolean).join(' ')}</p>
          <div className="archive-confirm-actions">
            <button type="button" autoFocus onClick={cancelArchive}>Cancel</button>
            <button type="button" className="is-danger" onClick={() => { const { sessionId } = archiveConfirm; setArchiveConfirm(null); void archive(sessionId); }}>
              {archiveConfirm.working ? 'Stop and archive' : 'Close terminals and archive'}</button>
          </div>
        </div>
      </div>}
      {toast && <div className="archive-toast" role="status" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); dismissToast(); } }}>
        <span>Archived “{toast.title}”</span>
        <button type="button" ref={undoButton} onClick={() => void undoArchive()}>Undo</button>
        <button type="button" className="archive-toast-close" aria-label="Dismiss" onClick={dismissToast}><X /></button>
      </div>}
      {copySetup && (() => {
        const host = hosts.find(({ id }) => id === copySetup.hostId);
        return host ? <PiSetupDialog key={`${copySetup.hostId}:${copySetup.direction}`} host={host} direction={copySetup.direction} onClose={() => setCopySetup(null)}
          onCopied={(result) => {
            // An import changed this computer's models: show them in the picker now.
            if (result.direction === 'from_host') window.railyard?.inspect().then((info) => setRuntime(LOCAL, info)).catch(() => {});
          }} /> : null;
      })()}
  </div>;
}

type HostPageProps = {
  /** null for This computer. */
  host: RailyardHost | null;
  runtime: PiRuntimeInfo | undefined;
  /** The host's sessions, as listed in the sidebar (no draft, none archived). */
  sessions: LocalSession[];
  onOpenSession: (sessionId: string) => void;
  onNewSession: () => void;
  onRecheckLocal: () => void;
  onHost: (host: RailyardHost) => void;
  onCopySetup: (direction: PiSetupDirection) => void;
  onOpenFix: OpenFix;
  onAutoReconnect: (host: RailyardHost, enabled: boolean) => void;
  onExtensions: (enabled: boolean) => void;
  onRemove: (host: RailyardHost) => void;
  sessionTitle: (sessionId: string) => string;
  /** E2: the page's terminal tabs. */
  terminals: ReactNode;
};

/**
 * E: a host's page, shown in place of the chat. Its status and setup checklist, its Pi, its
 * sessions, its terminals, and its settings and tools. This computer's page has no Connect,
 * Disconnect or Remove.
 */
function HostPage({ host, runtime, sessions, onOpenSession, onNewSession, onRecheckLocal, onHost, onCopySetup, onOpenFix, onAutoReconnect, onExtensions, onRemove, sessionTitle, terminals }: HostPageProps) {
  const api = window.railyard?.hosts;
  const label = host?.label ?? 'This computer';
  const connected = host?.status === 'connected';
  const piReady = runtime?.status === 'ready' && (!host || connected);
  const mark = host ? { status: host.status, label: hostMarks[host.status] }
    : runtime?.status === 'ready' ? { status: 'connected', label: 'Pi ready' } : !runtime || runtime.status === 'checking' ? { status: 'connecting', label: 'Checking Pi' } : { status: 'attention', label: 'Pi not ready' };
  return <main className="host-page" aria-labelledby="host-page-title">
    <header className="host-page-header">
      <div className="host-page-heading">{host ? <Server /> : <Laptop />}
        <h1 id="host-page-title" tabIndex={-1}>{label}</h1>
        {host && <span className="host-page-alias">{host.alias}</span>}
        <span className={`host-status is-${mark.status}`} role="img" aria-label={mark.label} title={mark.label} />
      </div>
      <button type="button" className="host-page-new" onClick={onNewSession}><Plus /><span>New session on {label}</span></button>
    </header>
    <div className="host-page-body">
      <section className="host-page-section" aria-labelledby="host-page-status">
        <h2 id="host-page-status">Status</h2>
        {host ? <>
          <p className="host-message">{hostMarks[host.status]}</p>
          {piReady && <p className="host-message">Pi {runtime?.version} is ready.</p>}
          {connected && runtime && runtime.status !== 'ready' && runtime.status !== 'checking' && <p className="host-error">{runtime.message}</p>}
          {host.steps && <HostChecklist host={host} steps={host.steps}
            onCopyPiSetup={api?.planPiSetupCopy ? () => onCopySetup('to_host') : undefined}
            onRetry={() => api?.connect(host.id).then(onHost).catch(() => {})} onHost={onHost}
            onOpenFix={api?.openFixTerminal ? onOpenFix : undefined} />}
          {host.message && !blockingStep(host) && <p className={host.status === 'attention' ? 'host-error' : 'host-message'}>{host.message}</p>}
          {offersCopy(host) && !blockingStep(host) && api?.planPiSetupCopy && <div className="host-actions">
            <button type="button" className="primary" onClick={() => onCopySetup('to_host')}>Copy Pi setup from this computer…</button>
          </div>}
        </> : <>
          {runtime?.status === 'ready' ? <p className="host-message">Pi {runtime.version} is ready.</p>
            : <p className={!runtime || runtime.status === 'checking' ? 'host-message' : 'host-error'}>{runtime?.message ?? 'Looking for Pi…'}</p>}
          <div className="host-actions">
            <button type="button" disabled={!runtime || runtime.status === 'checking'} onClick={onRecheckLocal}><RotateCw /> Check again</button>
          </div>
        </>}
      </section>
      <section className="host-page-section" aria-labelledby="host-page-sessions">
        <h2 id="host-page-sessions">Sessions</h2>
        {sessions.length ? <ul className="host-page-sessions" aria-label={`Sessions on ${label}`}>
          {sessions.map((entry) => <li key={entry.id}>
            <button type="button" onClick={() => onOpenSession(entry.id)} title={entry.cwd ?? undefined}>
              <MessageSquare /><span>{entry.title}</span>{entry.cwd && <small>{displayPath(entry.cwd)}</small>}</button>
          </li>)}
        </ul> : <p className="host-message">No sessions on {label} yet.</p>}
      </section>
      <section className="host-page-section host-page-terminals" aria-labelledby="host-page-terminals">
        <h2 id="host-page-terminals">Terminals</h2>
        {terminals}
        {host && connected && api?.terminals && <HostTerminals host={host} sessionTitle={sessionTitle} />}
      </section>
      {api?.setExtensions && <section className="host-page-section" aria-labelledby="host-page-pi">
        <h2 id="host-page-pi">Pi</h2>
        <label className="host-setting"><input type="checkbox" checked={(host ? host.extensions : runtime?.extensions) === true}
          onChange={(event) => onExtensions(event.target.checked)} aria-describedby="host-page-extensions-note" />
          <span>Load Pi extensions on {label}</span></label>
        <p className="host-message host-setting-note" id="host-page-extensions-note">Extensions run code with your account’s access on {label} and may need Pi’s terminal UI, which {PRODUCT_NAME} does not show. Pi’s prompt templates and skills load either way; a project’s own load once you approve its folder in Pi.</p>
      </section>}
      {host && <section className="host-page-section" aria-labelledby="host-page-settings">
        <h2 id="host-page-settings">Connection and tools</h2>
        <label className="host-setting"><input type="checkbox" checked={host.autoReconnect}
          onChange={(event) => onAutoReconnect(host, event.target.checked)} />
          <span>Reconnect automatically when sessions were working</span></label>
        <HostTools host={host} onHost={onHost} />
        {api?.planPiSetupCopy && host.status !== 'connecting' && <div className="host-actions">
          <button type="button" onClick={() => onCopySetup('to_host')}>Copy Pi setup to this host…</button>
          <button type="button" onClick={() => onCopySetup('from_host')}>Import Pi setup from this host…</button>
        </div>}
        <div className="host-actions">
          {host.status === 'connected' || host.status === 'connecting'
            ? <button type="button" onClick={() => api?.disconnect(host.id).then(onHost).catch(() => {})}>Disconnect</button>
            : <button type="button" onClick={() => api?.connect(host.id).then(onHost).catch(() => {})}>Connect</button>}
          <button type="button" onClick={() => onRemove(host)}>Remove host</button>
        </div>
      </section>}
    </div>
  </main>;
}

// Pi on the host can't be used yet, and a copy of this computer's setup may fix that.
// The step a setup run stopped at, shown with its message and fix. Only while not connected:
// a connected host's last run passed.
const blockingStep = (host: RailyardHost) => host.status === 'connected' ? undefined
  : host.steps?.find((step) => step.status === 'action' || step.status === 'failed');

const stepMarks: Record<HostSetupStepStatus, string> = { pending: 'Not checked yet', running: 'Checking', ok: 'Done', action: 'Needs your action', failed: 'Failed', unchecked: `Checked when ${PRODUCT_NAME} connects` };
function StepIcon({ status }: { status: HostSetupStepStatus }) {
  const icon = status === 'ok' ? <Check /> : status === 'running' ? <LoaderCircle className="is-spinning" /> : status === 'action' ? <TriangleAlert />
    : status === 'failed' ? <X /> : <span className="setup-step-dot" />;
  return <span className="setup-step-icon" role="img" aria-label={stepMarks[status]} title={stepMarks[status]}>{icon}</span>;
}

/** The host's setup checklist: ✓ done, a spinner while checking, ⚠ with its fix, ✕ with its message. */
type OpenFix = (fix: AssistFix, command?: string) => void;

function HostChecklist({ host, steps, onCopyPiSetup, onRetry, onHost, onOpenFix }: { host: RailyardHost; steps: HostSetupStep[]; onCopyPiSetup?: () => void; onRetry: () => void; onHost: (host: RailyardHost) => void; onOpenFix?: OpenFix }) {
  const blocking = blockingStep(host);
  const done = steps.filter((step) => step.status === 'ok').length;
  const list = (shown: HostSetupStep[], name = 'Setup checks') => <ol className="setup-steps" aria-label={name}>
    {shown.map((step) => <li key={step.id} className={`setup-step is-${step.status}`}>
      <div className="setup-step-row"><StepIcon status={step.status} /><span title={step.status === 'ok' || step.status === 'running' ? step.note : undefined}>{step.label}{(step.status === 'ok' || step.status === 'running') && step.note && <span className="setup-step-note"> · {step.note}</span>}</span></div>
      {step === blocking && <div className="setup-step-detail">
        {step.message && <p className={step.status === 'failed' || step.code === 'host_key_changed' ? 'host-error' : 'host-message'}>{step.message}</p>}
        {step.log && step.log.length > 0 && <pre className="setup-step-log" aria-label="Last lines of relay.log" tabIndex={0}>{step.log.join('\n')}</pre>}
        <StepFix key={`${step.id}:${step.code ?? ''}:${step.action?.id ?? ''}`} host={host} step={step} onCopyPiSetup={onCopyPiSetup} onRetry={onRetry} onHost={onHost} onOpenFix={onOpenFix} />
      </div>}
    </li>)}
  </ol>;
  // A connected host, or one closed without a failure: its checks are folded away.
  if (host.status !== 'connecting' && !blocking) {
    return <details className="setup-summary"><summary>{done === steps.length ? `Setup: all ${steps.length} checks passed` : `Setup: ${done} of ${steps.length} checks passed`}</summary>{list(steps)}</details>;
  }
  if (!blocking) return <>{list(steps)}<p className="sr-only" role="status">{(() => { const running = steps.find((step) => step.status === 'running'); return running ? `${running.label}${running.note ? `: ${running.note}` : ''}` : ''; })()}</p></>;
  // After a failure, the steps that passed fold into one line that opens, and the steps not
  // reached yet take one line, so the failing step and its fix fit at 850×560.
  const index = steps.indexOf(blocking);
  const passed = steps.slice(0, index);
  const later = steps.slice(index + 1).filter((step) => step.status === 'pending');
  return <>
    {passed.length > 0 && <details className="setup-summary setup-passed">
      <summary><StepIcon status="ok" /> {passed.length === 1 ? '1 check passed' : `${passed.length} checks passed`}</summary>
      {list(passed, 'Checks passed')}
    </details>}
    {list([blocking])}
    {later.length > 0 && <p className="setup-later">Not checked yet: {later.map((step) => step.label).join(', ')}</p>}
  </>;
}

const retryButton = (onRetry: () => void, primary = false) => <button type="button" className={primary ? 'primary' : undefined} onClick={onRetry}><RotateCw /> Check again</button>;

/** An assisted fix's exact command with a copy button, so it can always be run by hand. */
function CommandLine({ command, what }: { command: string; what: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="pi-setup-command"><code>{command}</code>
    <button type="button" aria-label={`Copy the command to ${what}`} onClick={() => void copyText(command).then(setCopied)}>{copied ? <><Check /> Copied</> : 'Copy'}</button></div>;
}

// Tab titles for assisted fixes, and what each command's copy button copies "to" do.
const fixTitles: Record<AssistFix, string> = {
  copy_ssh_key: 'Key sign-in', add_ssh_key: 'SSH agent', create_ssh_key: 'New SSH key', remove_host_key: 'Old host key',
  sudo_linger: 'Linger', pi_login: 'Pi sign-in', install_git: 'Install git',
};
const fixPurposes: Record<AssistFix, string> = {
  copy_ssh_key: 'copy your SSH key', add_ssh_key: 'add your key to the SSH agent', create_ssh_key: 'create an SSH key', remove_host_key: 'remove the old host key',
  sudo_linger: 'keep work running after logout', pi_login: 'sign in to Pi', install_git: 'install git',
};

/**
 * H5: an assisted fix. What will happen, the exact command (with a copy button), and a button
 * that opens it in a terminal tab when terminals are available. Railyard checks the host again
 * when the command exits.
 */
function AssistedFix({ action, onOpenFix, primary = true }: { action: HostSetupAction; onOpenFix?: OpenFix; primary?: boolean }) {
  const fix = action.id as AssistFix;
  return <div className="assisted-fix" role="group" aria-label={action.label.replace(/…$/u, '')}>
    {action.description && <p className="setup-fix-description">{action.description}</p>}
    {action.command && <CommandLine command={action.command} what={fixPurposes[fix] ?? 'fix this'} />}
    {onOpenFix && <div className="host-actions">
      <button type="button" className={primary ? 'primary' : undefined} onClick={() => onOpenFix(fix, action.command)}><SquareTerminal /> {action.label}</button>
    </div>}
  </div>;
}

/** A blocking step's fix: its one-click button with what will happen, or its assisted command, or Check again. */
function StepFix({ host, step, onCopyPiSetup, onRetry, onHost, onOpenFix }: { host: RailyardHost; step: HostSetupStep; onCopyPiSetup?: () => void; onRetry: () => void; onHost: (host: RailyardHost) => void; onOpenFix?: OpenFix }) {
  const action = step.action?.available ? step.action : undefined;
  const secondary = action?.secondary?.available ? action.secondary : undefined;
  const api = window.railyard?.hosts;
  const description = action?.description ? <p className="setup-fix-description">{action.description}</p> : null;
  if (action?.id === 'copy_pi_setup' && onCopyPiSetup) {
    return <>{description}<div className="host-actions"><button type="button" className="primary" onClick={onCopyPiSetup}>{action.label}</button></div>
      {secondary && <><AssistedFix action={secondary} onOpenFix={onOpenFix} primary={false} /><div className="host-actions">{retryButton(onRetry)}</div></>}</>;
  }
  if (action?.id === 'accept_host_key' && api?.scanHostKey) return <HostKeyFix host={host} action={action} onRetry={onRetry} onHost={onHost} />;
  if (action?.id === 'enable_linger' && api?.enableLinger) return <LingerFix host={host} action={action} onRetry={onRetry} onHost={onHost} onOpenFix={onOpenFix} />;
  if (action?.id === 'remove_host_key' && !action.command) {
    // A changed key: no button accepts it. Only the command to remove the old key, run by the user.
    return <>{description}<p className="host-message">Remove the old key with ssh-keygen -R for this host, then check again.</p>
      <div className="host-actions">{retryButton(onRetry)}</div></>;
  }
  if (action?.kind === 'assisted' && action.command) {
    return <>
      <AssistedFix action={action} onOpenFix={onOpenFix} />
      {secondary && <AssistedFix action={secondary} onOpenFix={onOpenFix} primary={false} />}
      <div className="host-actions">{retryButton(onRetry, !onOpenFix)}</div>
    </>;
  }
  return <div className="host-actions">{retryButton(onRetry, step.status === 'action')}</div>;
}

/** Unknown host key: fetch it, show its fingerprints to compare, and trust it only on accept. */
function HostKeyFix({ host, action, onRetry, onHost }: { host: RailyardHost; action: HostSetupAction; onRetry: () => void; onHost: (host: RailyardHost) => void }) {
  const [scan, setScan] = useState<Extract<HostKeyScan, { keys: unknown }> | null>(null);
  const [busy, setBusy] = useState<'' | 'scanning' | 'accepting'>('');
  const [error, setError] = useState('');
  const api = window.railyard!.hosts;
  async function fetchKey() {
    setBusy('scanning');
    setError('');
    try {
      const result = await api.scanHostKey!(host.id);
      if (result.trusted) onRetry();
      else setScan(result);
    } catch (failure) { setError(errorMessage(failure)); }
    setBusy('');
  }
  async function accept() {
    setBusy('accepting');
    setError('');
    try {
      const result = await api.acceptHostKey!(host.id);
      setScan(null);
      onHost(result.host);
    } catch (failure) {
      setScan(null);
      setError(errorMessage(failure));
    }
    setBusy('');
  }
  function decline() {
    setScan(null);
    void api.cancelHostKey?.(host.id).catch(() => {});
  }
  if (scan) {
    return <div className="host-key-check" role="group" aria-label="Host key fingerprint">
      <p className="host-message">{scan.alias} ({scan.hostname}{scan.port === 22 ? '' : ` port ${scan.port}`}) presents {scan.keys.length === 1 ? 'this host key' : 'these host keys'}. Compare the fingerprint with the host's before you trust it: on the host, <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> prints it.</p>
      <ul className="host-key-list">{scan.keys.map((key) => <li key={key.fingerprint}><span>{key.name}</span> <code>{key.fingerprint}</code></li>)}</ul>
      <div className="host-actions">
        <button type="button" className="primary" disabled={Boolean(busy)} onClick={() => void accept()}>{busy === 'accepting' ? 'Trusting…' : 'Trust and connect'}</button>
        <button type="button" disabled={Boolean(busy)} onClick={decline}>Don’t trust</button>
      </div>
    </div>;
  }
  return <>
    {action.description && <p className="setup-fix-description">{action.description}</p>}
    {error && <p className="host-error" role="alert">{error}</p>}
    <div className="host-actions">
      <button type="button" className="primary" disabled={Boolean(busy)} onClick={() => void fetchKey()}>{busy === 'scanning' ? 'Fetching the host key…' : action.label}</button>
      {retryButton(onRetry)}
    </div>
  </>;
}

/** Linger: enable it without sudo; when the host refuses, show the sudo command to run there. */
function LingerFix({ host, action, onRetry, onHost, onOpenFix }: { host: RailyardHost; action: HostSetupAction; onRetry: () => void; onHost: (host: RailyardHost) => void; onOpenFix?: OpenFix }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ command: string | null } | null>(null);
  const [error, setError] = useState('');
  async function enable() {
    setBusy(true);
    setError('');
    try {
      const result = await window.railyard!.hosts.enableLinger!(host.id);
      if (result.enabled) onHost(result.host);
      else setRefused({ command: result.command });
    } catch (failure) { setError(errorMessage(failure)); }
    setBusy(false);
  }
  if (refused) {
    return <>
      <p className="host-message">{host.alias} did not allow this without an administrator. This command runs sudo on {host.alias}, which asks for your password there. {PRODUCT_NAME} doesn’t see what you type, and checks again when it finishes.</p>
      {refused.command ? <AssistedFix action={{ id: 'sudo_linger', kind: 'assisted', label: 'Run it in a terminal…', available: true, command: refused.command }} onOpenFix={onOpenFix} />
        : <p className="host-message">Ask an administrator of {host.alias} to run “sudo loginctl enable-linger” for your user.</p>}
      <div className="host-actions">{retryButton(onRetry, !refused.command || !onOpenFix)}</div>
    </>;
  }
  return <>
    {action.description && <p className="setup-fix-description">{action.description}</p>}
    {error && <p className="host-error" role="alert">{error}</p>}
    <div className="host-actions">
      <button type="button" className="primary" disabled={busy} onClick={() => void enable()}>{busy ? 'Turning it on…' : action.label}</button>
      {retryButton(onRetry)}
    </div>
  </>;
}

/**
 * H6: the host panel's environment status and its actions: Reload environment and Test Pi on a
 * connected host, and Remove Railyard from this host (after a confirmation saying ~/.pi stays).
 */
function HostTools({ host, onHost }: { host: RailyardHost; onHost: (host: RailyardHost) => void }) {
  const api = window.railyard?.hosts;
  const [busy, setBusy] = useState<'' | 'environment' | 'test' | 'remove'>('');
  const [test, setTest] = useState<HostPiTest | null>(null);
  const [error, setError] = useState('');
  const connected = host.status === 'connected';
  // Reload environment and Test Pi connect first when needed, so they are offered on a host
  // that is connected or merely disconnected, but not one being set up, needing a fix, or removed.
  const usable = (connected || host.status === 'disconnected') && !host.removed;
  useEffect(() => { if (!usable) setTest(null); }, [usable]);
  if (!api) return null;
  async function act(kind: 'environment' | 'test' | 'remove', operation: () => Promise<void>) {
    setBusy(kind);
    setError('');
    try { await operation(); } catch (failure) { setError(errorMessage(failure)); }
    setBusy('');
  }
  const reload = () => act('environment', async () => { onHost(await api!.reloadEnvironment!(host.id)); });
  const runTest = () => act('test', async () => { setTest(null); setTest(await api!.testPi!(host.id)); });
  const remove = () => {
    if (!window.confirm(`Remove ${PRODUCT_NAME} from ${host.label}?\n\nThis stops the relay on ${host.alias}, with its terminals and any Pi work running there, and deletes ~/.railyard there: the relay, ${PRODUCT_NAME}'s Node.js and ${PRODUCT_NAME}'s Pi.\n\n~/.pi (Pi's settings, sign-ins and sessions) is left alone. Connect again later to set ${PRODUCT_NAME} up from scratch.`)) return;
    void act('remove', async () => { setTest(null); onHost(await api!.removeRailyard!(host.id, true)); });
  };
  const environment = connected ? host.environment : undefined;
  const model = test?.modelName ? ` (${test.modelName})` : '';
  return <div className="host-tools" role="group" aria-label={`${PRODUCT_NAME} on ${host.label}`}>
    {environment && <p className={environment.status === 'ok' ? 'host-message host-environment' : 'host-warning host-environment'} role="note">{environment.message}</p>}
    {usable && (api.reloadEnvironment || api.testPi) && <div className="host-actions">
      {api.reloadEnvironment && <button type="button" disabled={Boolean(busy)} onClick={() => void reload()}><RotateCw /> {busy === 'environment' ? 'Reloading environment…' : 'Reload environment'}</button>}
      {api.testPi && <button type="button" disabled={Boolean(busy)} onClick={() => void runTest()}>{busy === 'test' ? 'Testing Pi…' : 'Test Pi'}</button>}
    </div>}
    {test && <p className={test.ok ? 'host-message host-test-result' : 'host-error host-test-result'} role="status">
      {test.ok ? <>Pi answered{model}: “{test.reply}”</> : <>Pi failed{model}: {test.errorMessage}</>}
    </p>}
    {error && <p className="host-error" role="alert">{error}</p>}
    {api.removeRailyard && host.status !== 'connecting' && !host.removed && <div className="host-actions">
      <button type="button" disabled={Boolean(busy)} onClick={remove}>{busy === 'remove' ? `Removing ${PRODUCT_NAME}…` : `Remove ${PRODUCT_NAME} from this host…`}</button>
    </div>}
  </div>;
}

const offersCopy = (host: RailyardHost) => host.status === 'attention' && (host.code === 'pi_signin' || host.code === 'pi_no_models');

/** The host page's list of sessions' terminals still open on a host, so forgotten ones can be
 *  closed. Host terminals (E2) are the page's own tabs, so they are not listed here. */
function HostTerminals({ host, sessionTitle }: { host: RailyardHost; sessionTitle: (sessionId: string) => string }) {
  const [terminals, setTerminals] = useState<HostTerminalInfo[] | null>(null);
  const [error, setError] = useState('');
  async function load() {
    try {
      const result = await window.railyard!.hosts.terminals(host.id);
      setTerminals(result.terminals.filter((terminal) => terminal.sessionId));
      setError('');
    } catch (failure) { setError(errorMessage(failure)); }
  }
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5_000);
    return () => window.clearInterval(timer);
  }, [host.id]);
  async function close(terminal: HostTerminalInfo) {
    try {
      await window.railyard!.hosts.closeTerminal(host.id, terminal.terminalId);
    } catch (failure) { setError(errorMessage(failure)); }
    await load();
  }
  const name = (terminal: HostTerminalInfo) => `Terminal ${terminal.number ?? ''}`.trim();
  return <div className="host-terminals" role="group" aria-label={`Terminals open on ${host.label}`}>
    <p className="host-terminals-title"><SquareTerminal /> Open in sessions</p>
    {error && <p className="host-error" role="alert">{error}</p>}
    {terminals && !terminals.length && <p className="host-message">No session terminals are open on {host.label}.</p>}
    {terminals && terminals.length > 0 && <ul>
      {terminals.map((terminal) => <li key={terminal.terminalId}>
        <span title={terminal.createdAt ? `Opened ${new Date(terminal.createdAt).toLocaleString()}` : undefined}>{name(terminal)} · {sessionTitle(terminal.sessionId as string)}</span>
        <button type="button" aria-label={`Close ${name(terminal)} in ${sessionTitle(terminal.sessionId as string)}`} title="Close this terminal and stop what runs in it" onClick={() => void close(terminal)}><X /></button>
      </li>)}
    </ul>}
  </div>;
}

// K2: numbers in notices, as "150,000".
const count = (value: number) => Math.round(value).toLocaleString('en-US');
function statsNotice({ tokens, cost, contextUsage }: SessionStats) {
  const context = contextUsage && contextUsage.percent !== null ? ` · context ${Math.round(contextUsage.percent)}% of ${count(contextUsage.contextWindow)}` : '';
  return `This session used ${count(tokens.total)} tokens (${count(tokens.input)} in, ${count(tokens.output)} out, ${count(tokens.cacheRead)} cache read, ${count(tokens.cacheWrite)} cache write) · $${cost.toFixed(2)}${context}.`;
}

function errorMessage(error: unknown) {
  // Electron prefixes errors from the main process with the IPC channel name.
  const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '') : '';
  return message || `${PRODUCT_NAME} could not complete that request. Please retry.`;
}

function withKnownModel(session: LocalSession, models: PiModel[] | undefined) {
  if (!models?.length || models.some(({ id }) => id === session.modelId)) return session;
  return { ...session, modelId: models[0].id };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const joinWords = (parts: string[]) => parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
const leftOutReasons: Record<string, string> = {
  account: 'account sign-in, sign in there', env: 'key from an environment variable', command: 'key from a command', unknown: 'unknown type',
  missing: 'not found', invalid_id: 'unsupported name', confirm_base_url: 'new URL not confirmed', extension: 'needs a Pi extension',
};
const selectionOutcomes: Record<PiSetupResult['selection']['outcome'], string> = {
  none: 'There was no model selection to copy.', added: 'The model selection was copied.', replaced: 'The whole model selection was replaced.',
  kept: 'The model selection was kept as it was.', skipped: 'The model selection was not changed.', added_missing: 'Missing models were added to the model selection.',
};

// Copies the command to the clipboard; the window has no clipboard permission, so fall back to a selection copy.
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    const focused = document.activeElement as HTMLElement | null;
    document.body.append(area);
    area.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch {}
    area.remove();
    focused?.focus();
    return copied;
  }
}

type CopyPhase = 'loading' | 'plan' | 'copying' | 'done' | 'error';

/** The Pi setup copy dialog. It holds only the plan's opaque token and secret-free rows. */
function PiSetupDialog({ host, direction, onClose, onCopied }: { host: RailyardHost; direction: PiSetupDirection; onClose: () => void; onCopied: (result: PiSetupResult) => void }) {
  const [phase, setPhase] = useState<CopyPhase>('loading');
  const [plan, setPlan] = useState<PiSetupPlan | null>(null);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<PiSetupSelectionMode>('skip');
  const [result, setResult] = useState<PiSetupResult | null>(null);
  const [error, setError] = useState('');
  const [copiedCommand, setCopiedCommand] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const openToken = useRef<string | null>(null); // a plan not yet used or cancelled
  const toHost = direction === 'to_host';
  const destination = toHost ? host.label : 'this computer';
  const title = toHost ? `Copy Pi setup to ${host.label}` : `Import Pi setup from ${host.label}`;

  function load() {
    const api = window.railyard;
    if (!api) return;
    setPhase('loading');
    setError('');
    api.hosts.planPiSetupCopy(host.id, direction).then((next) => {
      if (!dialog.current) { void api.hosts.cancelPiSetupCopy(next.token).catch(() => {}); return; }
      openToken.current = next.token;
      setPlan(next);
      setChecked(Object.fromEntries(next.providers.filter((row) => row.checkable).map((row) => [row.id, row.checked])));
      setConfirmed({});
      setSelection(next.selection.status === 'none' || next.selection.status === 'same' ? 'skip'
        : next.selection.defaultDecision === 'keep' ? 'skip' : next.selection.defaultDecision);
      setPhase('plan');
    }).catch((reason: unknown) => {
      if (!dialog.current) return;
      setError(errorMessage(reason));
      setPhase('error');
    });
  }

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    load();
    return () => {
      // Closing with a plan open cancels it, so main drops what it read.
      if (openToken.current) void window.railyard?.hosts.cancelPiSetupCopy(openToken.current).catch(() => {});
      openToken.current = null;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  // Keep focus inside the dialog: on the first control of each new view.
  useEffect(() => {
    const root = dialog.current;
    if (!root) return;
    const target = phase === 'done' ? root.querySelector<HTMLElement>('[data-autofocus]')
      : root.querySelector<HTMLElement>('.pi-setup-body input:not(:disabled), .pi-setup-body button:not(:disabled)') ?? root.querySelector<HTMLElement>('[data-autofocus]');
    (target ?? root).focus();
  }, [phase]);

  function close() {
    if (phase === 'copying') return;
    onClose();
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab' || !dialog.current) return;
    const focusable = [...dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')];
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  const rows = plan?.providers ?? [];
  // A provider whose checked parts would send requests somewhere new needs its URL confirmed;
  // a new provider that brings its own key (its key part checked) doesn't.
  const keyChecked = (provider: string) => rows.some((row) => row.provider === provider && row.part === 'key' && row.checkable && checked[row.id]);
  const asksConfirmation = (row: PiSetupRow) => Boolean(row.checkable && checked[row.id] && row.needsConfirmation && !(row.unlessKey && keyChecked(row.provider)));
  const confirmationRow = (provider: string) => rows.find((row) => row.provider === provider && asksConfirmation(row));
  const willCopy = rows.filter((row) => row.checkable && checked[row.id] && (!confirmationRow(row.provider) || confirmed[row.provider]));
  const keys = willCopy.filter((row) => row.part === 'key').length;
  const baseUrls = willCopy.filter((row) => row.part === 'baseUrl').length;
  const customProviders = willCopy.filter((row) => row.part === 'models' && !row.models).length;
  const models = willCopy.reduce((sum, row) => sum + (row.part === 'models' ? row.models : 0), 0);
  const parts = [keys ? plural(keys, 'API key') : '', baseUrls ? plural(baseUrls, 'base URL') : '', customProviders ? plural(customProviders, 'provider') : '', models ? plural(models, 'model') : ''].filter(Boolean);
  const copiesSelection = selection !== 'skip';
  const copyLabel = parts.length ? `Copy ${joinWords(parts)}` : copiesSelection ? 'Copy the model selection' : 'Copy';
  const nothing = !willCopy.length && !copiesSelection;

  async function apply() {
    const api = window.railyard;
    const token = openToken.current;
    if (!api || !plan || !token || nothing) return;
    openToken.current = null; // the token is used up either way
    setPhase('copying');
    try {
      const done = await api.hosts.applyPiSetupCopy(token, {
        providers: willCopy.map((row) => row.id),
        selection,
        confirmedBaseUrls: [...new Set(willCopy.filter((row) => confirmationRow(row.provider)).map((row) => row.provider))],
      });
      setResult(done);
      setPhase('done');
      onCopied(done);
    } catch (reason) {
      setError(errorMessage(reason));
      setPhase('error');
    }
  }

  async function copyCommand(command: string) {
    if (await copyText(command)) setCopiedCommand(command);
  }

  const destinationName = toHost ? `${host.label}’s` : 'this computer’s';
  const partWord = (row: PiSetupRow) => (row.part === 'key' ? 'key' : row.part === 'models' ? 'models' : 'base URL');
  // "azure: add 7 models", "azure: API key", "azure: base URL from AZURE_OPENAI_BASE_URL", or
  // "Replace dev’s azure key" for a part that differs.
  const rowName = (row: PiSetupRow) => {
    if (row.status === 'different') return `Replace ${destinationName} ${row.provider} ${partWord(row)}`;
    if (row.part === 'key') return `${row.provider}: API key`;
    if (row.part === 'models') return row.models ? `${row.provider}: add ${plural(row.models, 'model')}` : `${row.provider}: add provider settings`;
    if (row.part === 'baseUrl') return `${row.provider}: base URL from ${row.envVar ?? 'an environment variable'}`;
    return row.provider;
  };
  const rowDetail = (row: PiSetupRow) => {
    const what = row.part === 'baseUrl' ? row.url ?? row.label : row.label;
    return row.status === 'different' ? `Different on ${destination} · ${what}` : what;
  };

  const status = (row: PiSetupRow) => {
    const id = `pi-setup-row-${row.id.replace('/', '-')}`;
    if (row.checkable) {
      const isChecked = Boolean(checked[row.id]);
      const change = confirmationRow(row.provider) === row ? row.baseUrlChange : undefined;
      return <>
        <label className="pi-setup-check" htmlFor={id}>
          <input id={id} type="checkbox" checked={isChecked} disabled={phase !== 'plan'} aria-labelledby={`${id}-name`} aria-describedby={`${id}-detail`}
            onChange={(event) => setChecked({ ...checked, [row.id]: event.target.checked })} />
          <span className="pi-setup-name" id={`${id}-name`}>{rowName(row)}</span>
          <span className="pi-setup-detail" id={`${id}-detail`}>{rowDetail(row)}</span>
          <span className={`pi-setup-tag is-${row.status}`}>{row.status === 'will_add' ? 'Will be added' : 'Different'}</span>
        </label>
        {change && <div className="pi-setup-url" role="group" aria-label={`New URL for ${row.provider}`}>
          <p>{host.label}’s setup sends {row.provider} requests somewhere else.</p>
          <dl>
            <dt>Now</dt><dd>{change.from.length ? change.from.map((url) => <code key={url}>{url}</code>) : 'Pi’s default URL'}</dd>
            <dt>After</dt><dd>{change.to.length ? change.to.map((url) => <code key={url}>{url}</code>) : 'Pi’s default URL'}</dd>
            {change.env.length > 0 && <><dt>Settings</dt><dd>{change.env.map((name) => <code key={name}>{name}</code>)}</dd></>}
          </dl>
          <label className="pi-setup-confirm"><input type="checkbox" checked={Boolean(confirmed[row.provider])} disabled={phase !== 'plan'}
            onChange={(event) => setConfirmed({ ...confirmed, [row.provider]: event.target.checked })} />
            <span>Use the new URL for {row.provider}</span></label>
          {!confirmed[row.provider] && <p className="pi-setup-note">Not copied until you confirm the new URL.</p>}
        </div>}
      </>;
    }
    const name = row.part && (row.status === 'same' || row.status === 'other') ? `${row.provider}: ${row.part === 'key' ? 'API key' : partWord(row)}` : row.provider;
    return <div className="pi-setup-check is-static">
      <span className="pi-setup-mark" aria-hidden="true">{row.status === 'same' ? <Check /> : '–'}</span>
      <span className="pi-setup-name">{name}</span>
      <span className="pi-setup-detail">{row.status === 'same' ? `Already the same on ${destination}`
        : row.status === 'account' ? `Account sign-in. Sign in on ${destination}:`
          : row.status === 'env' ? `Key from ${row.envVars?.length ? joinWords(row.envVars) : 'an environment variable'}. Set it on ${destination}.`
            : row.status === 'extension' ? 'Needs a Pi extension, not copied'
              : row.part === 'baseUrl' && row.destEnvVar ? `${row.url ?? row.label}. ${destination === 'this computer' ? 'This computer' : destination} sets its own with ${row.destEnvVar}. Not copied.`
                : `${row.label}. Not copied.`}</span>
      <span className={`pi-setup-tag is-${row.status}`}>{row.status === 'same' ? 'Same' : row.status === 'account' ? 'Sign in there' : row.status === 'env' ? 'Set there' : 'Not copied'}</span>
      {row.signIn && <div className="pi-setup-command"><code>{row.signIn}</code>
        <button type="button" onClick={() => void copyCommand(row.signIn ?? '')} aria-label={`Copy the sign-in command for ${row.provider}`}>
          {copiedCommand === row.signIn ? <><Check /> Copied</> : 'Copy'}</button></div>}
    </div>;
  };

  const selectionRow = plan && plan.selection.status !== 'none' && <li className="pi-setup-row">
    {plan.selection.status === 'same' ? <div className="pi-setup-check is-static">
      <span className="pi-setup-mark" aria-hidden="true"><Check /></span><span className="pi-setup-name">Model selection</span>
      <span className="pi-setup-detail">Already the same on {destination}</span><span className="pi-setup-tag is-same">Same</span>
    </div> : <>
      <label className="pi-setup-check">
        <input type="checkbox" checked={copiesSelection} disabled={phase !== 'plan'} aria-labelledby="pi-setup-selection-name" aria-describedby="pi-setup-selection-detail"
          onChange={(event) => setSelection(event.target.checked ? 'add' : 'skip')} />
        <span className="pi-setup-name" id="pi-setup-selection-name">{plan.selection.status === 'will_add' ? 'Copy the model selection' : 'Add missing models'}</span>
        <span className="pi-setup-detail" id="pi-setup-selection-detail">{plan.selection.status === 'will_add' ? `${plural(plan.selection.models, 'model')}; ${destination} has none selected`
          : plan.selection.missingModels ? `${plural(plan.selection.missingModels, 'model')} missing from ${destination}’s selection` : `Nothing is missing from ${destination}’s selection`}</span>
        <span className={`pi-setup-tag is-${plan.selection.status}`}>Model selection</span>
      </label>
      {plan.selection.status === 'different' && <label className="pi-setup-confirm">
        <input type="checkbox" checked={selection === 'replace'} disabled={phase !== 'plan'}
          onChange={(event) => setSelection(event.target.checked ? 'replace' : 'add')} />
        <span>Replace the whole selection ({plural(plan.selection.models, 'model')})</span></label>}
    </>}
  </li>;

  const listed = (ids: string[]) => ids.length ? ids.join(', ') : 'none';
  return <div className="folder-chooser-backdrop" onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="folder-chooser pi-setup" role="dialog" aria-modal="true" aria-labelledby="pi-setup-title" aria-describedby="pi-setup-subtitle"
      ref={dialog} tabIndex={-1} onKeyDown={onKeyDown}>
      <div className="folder-chooser-header"><Server /><h2 id="pi-setup-title">{title}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={close} disabled={phase === 'copying'}><X /></button></div>
      <p className="pi-setup-subtitle" id="pi-setup-subtitle">{toHost ? `From this computer to ${host.label}` : `From ${host.label} to this computer`}. Uncheck anything to leave only that part out.</p>
      {phase === 'loading' && <p className="pi-setup-status" role="status">Reading both Pi setups…</p>}
      {phase === 'error' && <p className="host-error pi-setup-status" role="alert">{error}</p>}
      {(phase === 'plan' || phase === 'copying') && plan && <div className="pi-setup-body">
        {rows.length === 0 && plan.selection.status === 'none'
          ? <p className="pi-setup-status">{toHost ? 'This computer' : host.label} has no Pi setup to copy.</p>
          : <ul className="pi-setup-list" aria-label="What to copy">
            {rows.map((row) => <li key={row.id} className="pi-setup-row">{status(row)}</li>)}
            {selectionRow}
          </ul>}
        {plan.source.skippedProviders > 0 && <p className="pi-setup-note">{plural(plan.source.skippedProviders, 'provider')} with unsupported names will not be copied.</p>}
      </div>}
      {phase === 'done' && result && <div className="pi-setup-body pi-setup-result" role="status" aria-label="Copy result">
        <h3>{toHost ? `Copied to ${host.label}` : `Imported from ${host.label}`}</h3>
        <dl>
          <dt>Copied</dt><dd>{listed([...result.providers.added, ...result.providers.replaced.map((id) => `${id} (replaced)`)])}</dd>
          <dt>Kept</dt><dd>{listed(result.providers.kept)}</dd>
          <dt>Skipped</dt><dd>{listed([...result.providers.skipped, ...result.providers.held.map(({ provider }) => `${provider} (new URL not confirmed)`),
            ...result.leftOut.providers.filter(({ provider }) => provider).map(({ provider, reason }) => `${provider} (${leftOutReasons[reason] ?? reason})`)])}</dd>
          <dt>Models</dt><dd>{selectionOutcomes[result.selection.outcome]}{result.selection.leftOut || result.leftOut.selection ? ` ${plural(result.selection.leftOut || result.leftOut.selection, 'model')} left out.` : ''}
            {result.selection.notDefined?.length ? ` Left out of the model selection: ${result.selection.notDefined.map((entry) => entry.slice(entry.indexOf('/') + 1)).join(', ')} (not defined on ${toHost ? host.label : 'this computer'}).` : ''}</dd>
          <dt>Backups</dt><dd>{result.backups.length ? <>On {destination}: {result.backups.map((path) => <code key={path}>{path}</code>)}</> : 'No existing file was changed, so there are no backups.'}</dd>
        </dl>
        <p className={result.refresh.status === 'attention' || result.refresh.status === 'error' ? 'host-error' : 'host-message'}>
          {result.refresh.target === 'local'
            ? result.refresh.status === 'ready' ? `Pi on this computer now has ${plural(result.refresh.models ?? 0, 'model')}.` : result.refresh.message ?? 'Pi on this computer needs attention.'
            : result.refresh.status === 'connected' ? `${host.label} is connected.` : result.refresh.message ?? `${host.label} is ${result.refresh.status}.`}
        </p>
      </div>}
      {phase === 'plan' && toHost && <p className="pi-setup-warning" role="note">API keys will be saved in Pi’s folder on {host.label}. Anyone who can sign in as you there can read them.</p>}
      <div className="host-actions folder-chooser-actions">
        {(phase === 'plan' || phase === 'copying') && <>
          <button type="button" className="primary" disabled={nothing || phase === 'copying'} onClick={() => void apply()}>{phase === 'copying' ? 'Copying…' : copyLabel}</button>
          <button type="button" onClick={close} disabled={phase === 'copying'}>Cancel</button>
        </>}
        {phase === 'error' && <><button type="button" onClick={load}>Try again</button><button type="button" data-autofocus onClick={close}>Close</button></>}
        {phase === 'loading' && <button type="button" data-autofocus onClick={close}>Cancel</button>}
        {phase === 'done' && <button type="button" className="primary" data-autofocus onClick={close}>Done</button>}
      </div>
    </div>
  </div>;
}
