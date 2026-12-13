export {};

declare global {
  interface PiModel {
    id: string;
    name: string;
    provider: string;
  }

  interface PiRuntimeInfo {
    status: 'checking' | 'ready' | 'missing' | 'no-models' | 'unsupported';
    version?: string;
    models?: PiModel[];
    message?: string;
  }

  interface PiAuthInfo {
    status: 'ready' | 'not_ready' | 'invalid';
    provider?: string;
    source?: 'sign-in' | 'api-key';
  }

  type SavedSessionState = 'idle' | 'working' | 'stopped' | 'failed' | 'interrupted';

  type HostStatus = 'disconnected' | 'connecting' | 'connected' | 'attention';

  /** A saved SSH host. Railyard keeps only its alias, never a secret. */
  interface RailyardHost {
    id: string;
    kind: 'ssh';
    label: string;
    alias: string;
    autoReconnect: boolean;
    status: HostStatus;
    message?: string;
  }

  interface RemoteFolderListing {
    path: string;
    parent: string | null;
    home: string;
    entries: string[];
  }

  interface SavedSession {
    id: string;
    /** Set for sessions on a remote host; absent for this computer. */
    hostId?: string;
    title: string;
    cwd: string;
    modelId?: string;
    effort?: string;
    createdAt: string;
    updatedAt: string;
    state: SavedSessionState;
  }

  interface SavedTurn {
    id: string;
    prompt: string;
    modelId: string;
    modelName: string;
    effort: string;
    delivery?: 'next' | 'queued';
    text: string;
    activity: string;
    status: 'active' | 'done' | 'error' | 'stopped';
    startedAt?: string;
    settledAt?: string;
  }

  type PiEvent =
    | { type: 'text'; sessionId: string; turnId: string; text: string }
    | { type: 'activity'; sessionId: string; turnId: string; label: string }
    | { type: 'settled'; sessionId: string; turnId: string; aborted: boolean; failed: boolean }
    | { type: 'exit'; sessionId: string }
    | { type: 'host'; host: RailyardHost }
    | { type: 'synced'; sessionId: string; hostId: string; state: SavedSessionState; activeTurnId: string | null; replayed: number };

  interface Window {
    railyard?: {
      /** Omit hostId for this computer. */
      inspect(hostId?: string): Promise<PiRuntimeInfo>;
      checkAuth(modelId: string, hostId?: string): Promise<PiAuthInfo>;
      thinkingLevels(modelId: string, hostId?: string): Promise<string[]>;
      chooseProject(): Promise<{ id: string; path: string } | null>;
      /** Omit projectId to continue a saved session in the folder recorded for it. For a new
       *  session on a remote host, pass hostId and cwd, a path the host's relay resolves. */
      startSession(options: { sessionId: string; projectId?: string; hostId?: string; cwd?: string; modelId: string; thinkingLevel: string }): Promise<{ sessionId: string; cwd?: string }>;
      prompt(options: { sessionId: string; turnId: string; message: string; modelId: string; thinkingLevel: string; delivery?: 'next' | 'queued' }): Promise<{ accepted: boolean }>;
      stopSession(sessionId: string): Promise<{ stopped: boolean }>;
      listSessions(): Promise<SavedSession[]>;
      loadSession(sessionId: string): Promise<{ turns: SavedTurn[] }>;
      /** The session shown in the window. Opening a remote session connects its host. */
      openSession(sessionId: string | null, hostId?: string): Promise<{ hostId: string; status?: HostStatus }>;
      hosts: {
        list(): Promise<RailyardHost[]>;
        add(alias: string, label?: string): Promise<RailyardHost>;
        remove(hostId: string, confirm?: boolean): Promise<{ removed: boolean }>;
        connect(hostId: string): Promise<RailyardHost>;
        disconnect(hostId: string): Promise<RailyardHost>;
        listDirectories(hostId: string, path?: string): Promise<RemoteFolderListing>;
        setAutoReconnect(hostId: string, enabled: boolean): Promise<RailyardHost>;
      };
      onEvent(callback: (event: PiEvent) => void): () => void;
    };
  }
}
