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

  interface SavedSession {
    id: string;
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
    | { type: 'exit'; sessionId: string };

  interface Window {
    railyard?: {
      inspect(): Promise<PiRuntimeInfo>;
      checkAuth(modelId: string): Promise<PiAuthInfo>;
      thinkingLevels(modelId: string): Promise<string[]>;
      chooseProject(): Promise<{ id: string; path: string } | null>;
      /** Omit projectId to continue a saved session in the folder recorded for it. */
      startSession(options: { sessionId: string; projectId?: string; modelId: string; thinkingLevel: string }): Promise<{ sessionId: string }>;
      prompt(options: { sessionId: string; turnId: string; message: string; modelId: string; thinkingLevel: string; delivery?: 'next' | 'queued' }): Promise<{ accepted: boolean }>;
      stopSession(sessionId: string): Promise<{ stopped: boolean }>;
      listSessions(): Promise<SavedSession[]>;
      loadSession(sessionId: string): Promise<{ turns: SavedTurn[] }>;
      onEvent(callback: (event: PiEvent) => void): () => void;
    };
  }
}
