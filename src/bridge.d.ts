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
    /** K3: This computer's "Load Pi extensions" setting (only on This computer's result). */
    extensions?: boolean;
  }

  interface PiAuthInfo {
    status: 'ready' | 'not_ready' | 'invalid';
    provider?: string;
    source?: 'sign-in' | 'api-key';
  }

  /** K: one of Pi's own commands. Run by sending "/name args" as a message. */
  interface PiCommand {
    name: string;
    description: string;
    source: 'prompt' | 'skill' | 'extension';
    /** K3: a project-local template or skill Pi needs approval to load. Shown, never offered. */
    needsApproval?: boolean;
  }

  /** K2: the app's slash commands that run through Pi's RPC, their arguments and results. */
  type SessionCommand = 'compact' | 'model' | 'thinking' | 'stats' | 'export' | 'copy';
  interface SessionCommandArgs {
    compact: { instructions?: string };
    model: { modelId: string };
    thinking: { level: string };
    stats: Record<string, never>;
    export: Record<string, never>;
    copy: Record<string, never>;
  }
  interface SessionStats {
    messages: { user: number; assistant: number; toolCalls: number };
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
    contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null;
  }
  interface SessionCommandResult {
    compact: { tokensBefore: number; estimatedTokensAfter: number };
    model: { applied: boolean; modelId?: string };
    thinking: { applied: boolean; level?: string };
    stats: SessionStats;
    export: { path: string; cancelled?: undefined } | { cancelled: true; path?: undefined };
    copy: { text: string | null };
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
    /** K3: "Load Pi extensions on <host>". Off unless turned on. */
    extensions?: boolean;
    status: HostStatus;
    message?: string;
    /** Why the host needs attention, e.g. 'pi_signin' or 'pi_no_models'. */
    code?: string;
    /** The last setup run's checklist, in order. Absent until the host was first checked. */
    steps?: HostSetupStep[];
    /** H6: Railyard was removed from this host; only Connect sets it up again. */
    removed?: boolean;
    /** H6: whether Pi got the login shell's environment on the current connection. Never the variables. */
    environment?: HostEnvironment;
  }

  /** H6: how the relay resolved Pi's environment, and what the host panel says about it. */
  interface HostEnvironment {
    status: 'ok' | 'fallback';
    reason?: string;
    shell?: string;
    message: string;
  }
  /** H6: Test Pi's result: Pi's reply or its own error, cleaned (at most 500 characters). */
  type HostPiTest = { ok: true; modelId?: string; modelName?: string; reply: string } | { ok: false; modelId?: string; modelName?: string; errorMessage: string };

  /** ✓ ok, a spinner while running, ⚠ action (a fix the user can start), ✕ failed (explain only). */
  type HostSetupStepStatus = 'pending' | 'running' | 'ok' | 'action' | 'failed' | 'unchecked';
  /** A one-click or assisted fix. `available: false` until a later goal adds it; the window offers Retry. */
  interface HostSetupAction {
    id: 'accept_host_key' | 'enable_linger' | 'copy_pi_setup' | AssistFix;
    kind: 'one-click' | 'assisted';
    label: string;
    available: boolean;
    /** What will happen, in plain words. */
    description?: string;
    /** An assisted fix's exact command, shown as it will run. */
    command?: string;
    /** A second fix offered next to this one, e.g. ssh-add beside ssh-copy-id. */
    secondary?: HostSetupAction;
  }
  /** H5: assisted fixes, run in a local terminal tab by host ID and fix ID. */
  type AssistFix = 'copy_ssh_key' | 'add_ssh_key' | 'create_ssh_key' | 'remove_host_key' | 'sudo_linger' | 'pi_login' | 'install_git';
  /** An unknown host key, fetched for the user to compare. Only types and fingerprints. */
  type HostKeyScan = { trusted: true } | { trusted?: undefined; alias: string; hostname: string; port: number; keys: { type: string; name: string; fingerprint: string }[] };
  interface HostSetupStep {
    id: 'reach' | 'host_key' | 'sign_in' | 'platform' | 'node' | 'pi' | 'linger' | 'relay_files' | 'relay_install' | 'relay_start' | 'pi_signin';
    label: string;
    status: HostSetupStepStatus;
    code?: string;
    message?: string;
    action?: HostSetupAction;
    note?: string;
    /** H6: a relay that won't start: the last lines of relay.log, cleaned. */
    log?: string[];
  }

  type PiSetupDirection = 'to_host' | 'from_host';
  type PiSetupRowStatus = 'will_add' | 'different' | 'same' | 'account' | 'env' | 'other' | 'extension';
  type PiSetupSelectionMode = 'add' | 'replace' | 'keep' | 'skip';
  /** A provider's parts, copied separately: its key, its models (models.json) and a base URL set only by an environment variable. */
  type PiSetupPart = 'key' | 'models' | 'baseUrl';

  /** One part of a provider in a Pi setup copy plan, or one row for a whole provider (part null). Never holds a key, token or header value. */
  interface PiSetupRow {
    /** `<provider>/<part>`, or the provider for a whole-provider row. */
    id: string;
    provider: string;
    part: PiSetupPart | null;
    kind: 'api_key' | 'account' | 'env' | 'command' | 'unknown' | 'none';
    status: PiSetupRowStatus;
    /** For example "7 models" or "API key from AZURE_OPENAI_API_KEY". */
    label: string;
    models: number;
    checkable: boolean;
    checked: boolean;
    destination?: { kind: string; models: number };
    envVars?: string[];
    /** A base URL part: the variable that sets it, and the URL with any credentials hidden. */
    envVar?: string;
    url?: string;
    /** The destination's own variable when it sets a different base URL. */
    destEnvVar?: string | null;
    /** The exact command to sign in on the destination. */
    signIn?: string;
    baseUrlChange?: { from: string[]; to: string[]; env: string[] };
    needsConfirmation?: boolean;
    /** The confirmation isn't needed when the provider's key part is checked too. */
    unlessKey?: boolean;
  }

  interface PiSetupPlan {
    /** Opaque; the plan itself stays in the main process. */
    token: string;
    direction: PiSetupDirection;
    hostId: string;
    hostLabel: string;
    expiresAt: number;
    source: { status: string; files: Record<string, string>; skippedProviders: number };
    destination: { status: string; files: Record<string, string> };
    providers: PiSetupRow[];
    selection: { status: 'none' | 'will_add' | 'same' | 'different'; models: number; missingModels: number; defaultDecision: PiSetupSelectionMode };
  }

  interface PiSetupResult {
    direction: PiSetupDirection;
    hostId: string;
    agentDirCreated?: boolean;
    providers: { added: string[]; replaced: string[]; kept: string[]; skipped: string[]; held: { provider: string; reason: string }[] };
    /** notDefined: selection entries left out because the destination's Pi won't know those models. */
    selection: { outcome: 'none' | 'added' | 'replaced' | 'kept' | 'skipped' | 'added_missing'; leftOut: number; notDefined?: string[] };
    files: { models: string; auth: string; settings: string };
    /** Where each changed file's backup is, on the destination. */
    backups: string[];
    leftOut: { providers: { provider: string | null; reason: string }[]; selection: number };
    reloaded: boolean;
    refresh: { target: string; status: string; models?: number; code?: string; message?: string };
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
    /** A1: when the session was archived. Absent for a session in the list. */
    archivedAt?: string;
    /** J: 'manual' when the user named the session by hand. */
    titleSource?: 'manual';
    /** J: a remote session's name is kept on this computer only, until its host's relay can take it. */
    titlePending?: boolean;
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
    /** Pi's own error for a failed turn, at most 500 characters. */
    errorMessage?: string;
  }

  type PiEvent =
    | { type: 'text'; sessionId: string; turnId: string; text: string }
    | { type: 'activity'; sessionId: string; turnId: string; label: string }
    | { type: 'settled'; sessionId: string; turnId: string; aborted: boolean; failed: boolean; errorMessage?: string }
    | { type: 'exit'; sessionId: string }
    | { type: 'host'; host: RailyardHost }
    /** An assisted fix's command exited (its exit code only). Setup fixes check the host again. */
    | { type: 'host-fix'; hostId: string; fix: AssistFix; exitCode: number | null }
    | { type: 'synced'; sessionId: string; hostId: string; state: SavedSessionState; activeTurnId: string | null; replayed: number }
    /** J: a remote session was renamed (here or by another client of its host). */
    | { type: 'renamed'; sessionId: string; title: string };

  /** J: the result of a rename. synced is false when a remote session's name is kept on this
   *  computer only, because its host is disconnected or its relay is older. */
  type RenameResult = { title: string; synced?: boolean; reason?: 'disconnected' | 'relay_outdated' | 'failed' };

  type TerminalEvent =
    | { type: 'data'; terminalId: string; data: string }
    | { type: 'exit'; terminalId: string; exitCode: number | null; signal: number | string | null }
    /** A remote terminal's connection came back: replace what is shown with its recent output. */
    | { type: 'replay'; terminalId: string; data: string }
    /** A remote terminal's host connection was lost; the shell keeps running there. */
    | { type: 'disconnected'; terminalId: string };

  /** A terminal still running on a remote session's host. */
  interface RemoteTerminalInfo { terminalId: string; createdAt: string | null; number: number | null }
  /** A terminal open on a host: a session's (sessionId), or a host terminal (home, E2). */
  interface HostTerminalInfo extends RemoteTerminalInfo { sessionId: string | null; home?: true; attached: number }

  /** Terminals, local or on a remote session's host. None takes a path. */
  interface RailyardTerminals {
    /** Starts the login shell in the session's project folder (on its host for a remote
     *  session), which main or the relay looks up. */
    open(sessionId: string, cols: number, rows: number): Promise<{ terminalId: string }>;
    /** E2: starts the login shell in a host's home folder: 'local' for this computer (main's
     *  home folder), or a remote host's ID (the home folder of the relay there). Optional so a
     *  window without it still works. */
    openHome?(hostId: string, cols: number, rows: number): Promise<{ terminalId: string }>;
    /** E2: a remote host's terminals still running there (none for 'local'). */
    listHome?(hostId: string): Promise<{ terminals: RemoteTerminalInfo[] }>;
    /** E2: attaches to a host terminal still running on its host; its recent output first. */
    attachHome?(hostId: string, terminalId: string): Promise<{ terminalId: string; data: string }>;
    /** A remote session's terminals still running on its host; none for a local session. */
    list(sessionId: string): Promise<{ terminals: RemoteTerminalInfo[] }>;
    /** Attaches to a remote terminal: its recent output (up to 256 KiB) comes back first. */
    attach(sessionId: string, terminalId: string): Promise<{ terminalId: string; data: string }>;
    input(terminalId: string, data: string): Promise<void>;
    resize(terminalId: string, cols: number, rows: number): Promise<void>;
    /** Reports that count characters of output were drawn, so main sends more. */
    ack(terminalId: string, count: number): Promise<void>;
    /** True while a program other than the shell runs in the foreground. */
    busy(terminalId: string): Promise<boolean>;
    /** Ends the shell and everything started in it. */
    close(terminalId: string): Promise<{ closed: boolean }>;
    onEvent(callback: (event: TerminalEvent) => void): () => void;
  }

  type GitView = 'uncommitted' | 'unpushed' | 'branch';

  type GitStatus =
    /** homeRepo: the folder is inside a repository at the home folder (or above it), which the panel leaves alone. */
    | { repo: false; homeRepo?: true }
    | {
      repo: true;
      /** Null when HEAD is detached. */
      branch: string | null;
      detached: boolean;
      /** The repository has no commits yet. */
      empty: boolean;
      head: string | null;
      /** For example "origin/feature". */
      upstream: string | null;
      upstreamGone: boolean;
      ahead: number;
      behind: number;
      changes: number;
      hasOrigin: boolean;
      /** Why the panel won't push this branch (its upstream has another name); null when it can. */
      pushBlocked?: string | null;
      base: { name: string; source: string } | null;
      /** Set when a picked base branch no longer exists. */
      baseError: { code: string; message: string } | null;
    };

  interface GitDiffLine {
    type: 'add' | 'del' | 'context' | 'note';
    text: string;
    oldLine?: number;
    newLine?: number;
  }

  interface GitDiffHunk {
    header: string;
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: GitDiffLine[];
  }

  interface GitDiffFile {
    status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'typechange' | 'unmerged' | 'unknown';
    path: string;
    oldPath: string | null;
    additions: number;
    deletions: number;
    binary: boolean;
    hunks: GitDiffHunk[];
    /** Cut short at the per-file line limit. */
    truncated: boolean;
    /** Not shown: the whole response reached its size limit. */
    omitted: boolean;
    /** 'repository': an untracked nested git repository, committed as a link (no hunks). */
    kind?: 'repository';
    /** One sentence about the entry, shown in place of its diff. */
    note?: string;
  }

  interface GitCommitSummary {
    sha: string;
    shortSha: string;
    subject: string;
    author: string;
    time: number;
  }

  interface GitDiff {
    view: GitView;
    files: GitDiffFile[];
    truncated: boolean;
    /** Why something is not shown, one sentence each. */
    notes: string[];
    base?: { name: string; source: string } | null;
    upstream?: string | null;
    commits?: GitCommitSummary[];
  }

  /** git for the Diff tab. Every method names a session; main finds its folder. */
  interface RailyardGit {
    /** Omit base for the default (origin/HEAD, main, master). */
    status(sessionId: string, base?: string): Promise<GitStatus>;
    diff(sessionId: string, view: GitView, base?: string): Promise<GitDiff>;
    branches(sessionId: string): Promise<{ local: string[]; remote: string[]; truncated: boolean }>;
    /** `git add -A`, then commits with exactly this message. */
    commit(sessionId: string, message: string): Promise<{ result: 'committed' | 'nothing_to_commit'; commit?: string; branch?: string | null }>;
    /** Pushes the current branch to its upstream, or publishes it to origin. Never forces. */
    push(sessionId: string): Promise<{ result: 'pushed'; branch: string; remote: string; remoteBranch: string; setUpstream: boolean; upToDate: boolean }>;
    /** Pi writes a commit message for the uncommitted changes with the session's model (no Pi
     *  session, no tools). `requestId` is any new ID (8-64 letters, digits and dashes). */
    commitMessage?(sessionId: string, requestId: string): Promise<{ message: string }>;
    /** Stops a commitMessage request this window started; its promise then rejects. */
    cancelCommitMessage?(requestId: string): Promise<{ cancelled: boolean }>;
  }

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
      /** A1: hides a saved session in the Archived section. Nothing is deleted. A remote
       *  session's terminals on its host are closed. Absent outside the desktop app. */
      archiveSession?(sessionId: string): Promise<{ archivedAt: string }>;
      /** A1: puts an archived session back in the list. */
      unarchiveSession?(sessionId: string): Promise<{ archivedAt: null; reconnecting?: boolean }>;
      /** J: names a session by hand. Main cleans the name (one line, at most 200 characters),
       *  saves it, and gives it to Pi. A session must be saved or running. */
      renameSession?(sessionId: string, name: string): Promise<RenameResult>;
      /** K: Pi's own commands (prompt templates, skills, extension commands) for a session whose
       *  Pi has started, as Pi's get_commands listed them when it started. */
      listCommands?(sessionId: string): Promise<{ commands: PiCommand[] }>;
      /** K2: one of the app's slash commands for a session, through Pi's RPC. Never takes a path:
       *  a local /export asks where to save in main's dialog, a remote one writes into the session's folder. */
      runCommand?<C extends SessionCommand>(sessionId: string, command: C, args: SessionCommandArgs[C]): Promise<SessionCommandResult[C]>;
      /** K2: /new on this computer: a project ID for a local session's folder. */
      projectFromSession?(sessionId: string): Promise<{ id: string; path: string }>;
      hosts: {
        list(): Promise<RailyardHost[]>;
        add(alias: string, label?: string): Promise<RailyardHost>;
        remove(hostId: string, confirm?: boolean): Promise<{ removed: boolean }>;
        connect(hostId: string): Promise<RailyardHost>;
        disconnect(hostId: string): Promise<RailyardHost>;
        listDirectories(hostId: string, path?: string): Promise<RemoteFolderListing>;
        setAutoReconnect(hostId: string, enabled: boolean): Promise<RailyardHost>;
        /** K3: whether Pi loads extensions on a host: 'local' for This computer, or a saved host's ID. */
        setExtensions?(hostId: string, enabled: boolean): Promise<{ extensions: boolean }>;
        /** Reads both Pi setups and returns a secret-free plan. */
        planPiSetupCopy(hostId: string, direction: PiSetupDirection): Promise<PiSetupPlan>;
        /** Copies the checked providers. A checked "different" provider is replaced. */
        applyPiSetupCopy(token: string, choices: { providers: string[]; selection?: PiSetupSelectionMode; confirmedBaseUrls?: string[] }): Promise<PiSetupResult>;
        cancelPiSetupCopy(token: string): Promise<{ cancelled: boolean }>;
        /** H4: fetches an unknown host key; a changed one is refused. Nothing is trusted yet. */
        scanHostKey?(hostId: string): Promise<HostKeyScan>;
        /** Trusts the key last shown for this host (once a strict ssh connection verified it, Railyard adds it to the known_hosts file ssh uses), then connects. */
        acceptHostKey?(hostId: string): Promise<{ fingerprint?: string; host: RailyardHost }>;
        /** Declines the shown key: nothing is written. */
        cancelHostKey?(hostId: string): Promise<{ cancelled: boolean }>;
        /** loginctl enable-linger on the host, without sudo; when refused, the sudo command to run. */
        enableLinger?(hostId: string): Promise<{ enabled: true; host: RailyardHost } | { enabled: false; command: string | null }>;
        /** H6: resolves the login shell's environment for Pi again (connecting first). */
        reloadEnvironment?(hostId: string): Promise<RailyardHost>;
        /** H6: one throwaway prompt with the default model: Pi's reply or its own error. */
        testPi?(hostId: string): Promise<HostPiTest>;
        /** H6: stops the relay and deletes ~/.railyard on the host (never ~/.pi). Needs confirm: true. */
        removeRailyard?(hostId: string, confirm: true): Promise<RailyardHost>;
        /** H5: opens a terminal running an assisted fix's command; main builds it. Returns the command as it runs. */
        openFixTerminal?(hostId: string, fix: AssistFix, cols: number, rows: number): Promise<{ terminalId: string; command: string }>;
        /** Terminals still open on a host (none known while it is disconnected). */
        terminals(hostId: string): Promise<{ connected: boolean; terminals: HostTerminalInfo[] }>;
        closeTerminal(hostId: string, terminalId: string): Promise<{ closed: boolean }>;
      };
      terminals?: RailyardTerminals;
      git?: RailyardGit;
      onEvent(callback: (event: PiEvent) => void): () => void;
    };
  }
}
