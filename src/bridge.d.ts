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
      startSession(options: { sessionId: string; projectId: string; modelId: string; thinkingLevel: string }): Promise<{ sessionId: string }>;
      prompt(options: { sessionId: string; turnId: string; message: string; modelId: string; thinkingLevel: string }): Promise<{ accepted: boolean }>;
      stopSession(sessionId: string): Promise<{ stopped: boolean }>;
      onEvent(callback: (event: PiEvent) => void): () => void;
    };
  }
}
