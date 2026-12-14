import { PRODUCT_NAME } from './product';
export const runners = [
  { id: 'local', name: 'Local', detail: 'This Mac' },
  { id: 'studio', name: 'Studio Mac', detail: 'Remote' },
  { id: 'build', name: 'Build Server', detail: 'Remote' },
] as const;
export type RunnerId = (typeof runners)[number]['id'];
export const models = [`${PRODUCT_NAME} Small`, `${PRODUCT_NAME} Pro`] as const;
export const efforts = ['Quick', 'Balanced', 'Deep'] as const;
type Settings = { model: (typeof models)[number]; effort: (typeof efforts)[number] };

export type Turn = Settings & {
  id: string;
  prompt: string;
  activity: string;
  delivery?: 'steer' | 'queue';
  reply: string[] | null;
};
export type Session = Settings & {
  id: string;
  title: string;
  runnerId: RunnerId;
  folders: string[];
  draft: string;
  pathInput: string;
  turns: Turn[];
  queue: Turn[];
};
export type Workspace = { selectedId: string; sessions: Session[] };
export type Action =
  | { type: 'new'; id: string }
  | { type: 'select'; id: string }
  | ({ id: string } & (
      | { type: 'draft' | 'pathInput'; value: string }
      | { type: 'model'; value: Settings['model'] }
      | { type: 'effort'; value: Settings['effort'] }
      | { type: 'target'; runnerId: RunnerId }
      | { type: 'addFolder' }
      | { type: 'removeFolder'; path: string }
      | { type: 'send' | 'queue' | 'finish' | 'steerQueued' | 'editQueued'; turnId: string }
      | { type: 'moveQueued'; turnId: string; offset: -1 | 1 }
    ));

export const activeTurn = (session: Session) => session.turns.find((turn) => !turn.reply);
export const primary = (session: Session) => session.folders[0] ?? '~/';
export const folderLabel = (path: string) => path === '~/' ? '~/' : path.split('/').filter(Boolean).at(-1) ?? path;

export function groupSessions(sessions: Session[]) {
  const groups = new Map<RunnerId, Map<string, Session[]>>(runners.map(({ id }) => [id, new Map()]));
  for (const session of sessions) {
    const folders = groups.get(session.runnerId)!;
    const path = primary(session);
    const existing = folders.get(path);
    if (existing) existing.push(session);
    else folders.set(path, [session]);
  }
  return groups;
}

function createSession(id: string, title = 'New session', runnerId: RunnerId = 'local', folders: string[] = []): Session {
  return { id, title, runnerId, folders, draft: '', pathInput: '', model: `${PRODUCT_NAME} Small`, effort: 'Balanced', turns: [], queue: [] };
}

export function initialWorkspace(): Workspace {
  const release = createSession('release', 'Release checklist', 'studio', ['/Users/dev/work/railyard', '/Users/dev/work/railyard-notes']);
  release.turns = [{
    id: 'sample', model: `${PRODUCT_NAME} Small`, effort: 'Balanced',
    prompt: `What’s left before we can hand off the ${PRODUCT_NAME} preview?`,
    activity: 'Reviewed release notes and preview scope',
    reply: [
      'The preview is ready for a design pass. I’d keep the handoff focused on two things:',
      'Check the populated remote conversation and start a fresh Local session. At the smallest window size, the sidebar should still be readable and the composer should stay anchored.',
      'Once the layout is approved, package the same frontend as a local Mac app. No backend or credentials are needed for this preview.',
    ],
  }];
  return { selectedId: release.id, sessions: [
    createSession('notes', 'Design notes', 'local', [`~/Projects/${PRODUCT_NAME}`]),
    createSession('scratch', 'Scratchpad'),
    release,
    createSession('handoff', 'Preview handoff', 'studio', ['/Users/dev/work/railyard']),
    createSession('checks', 'Investigate tests', 'build', ['/srv/work/railyard']),
  ] };
}

export function reducer(state: Workspace, action: Action): Workspace {
  if (action.type === 'new') return { selectedId: action.id, sessions: [createSession(action.id), ...state.sessions] };
  if (action.type === 'select') {
    return state.sessions.some(({ id }) => id === action.id) ? { ...state, selectedId: action.id } : state;
  }
  const index = state.sessions.findIndex(({ id }) => id === action.id);
  if (index < 0) return state;
  const session = state.sessions[index];
  const next = updateSession(session, action);
  if (next === session) return state;
  const sessions = state.sessions.slice();
  sessions[index] = next;
  return { ...state, sessions };
}

function updateSession(session: Session, action: Exclude<Action, { type: 'new' | 'select' }>): Session {
  switch (action.type) {
    case 'draft': case 'pathInput': case 'model': case 'effort':
      return { ...session, [action.type]: action.value };
    case 'target':
      return session.turns.length || session.runnerId === action.runnerId ? session :
        { ...session, runnerId: action.runnerId, folders: [], pathInput: '' };
    case 'addFolder': {
      const path = session.pathInput.trim();
      return !path || session.folders.includes(path) ? session :
        { ...session, pathInput: '', folders: [...session.folders, path] };
    }
    case 'removeFolder':
      return { ...session, folders: session.folders.filter((path) => path !== action.path) };
    case 'send': case 'queue': {
      const prompt = session.draft.trim();
      if (!prompt) return session;
      const { model, effort } = session;
      const busy = Boolean(activeTurn(session));
      const delivery = busy ? (action.type === 'queue' ? 'queue' : 'steer') : undefined;
      const turn: Turn = { id: action.turnId, prompt, model, effort, delivery, activity: 'Prepared a mock response', reply: null };
      return delivery === 'queue' ? { ...session, draft: '', queue: [...session.queue, turn] } :
        { ...session, draft: '', turns: [...session.turns, turn] };
    }
    case 'steerQueued': case 'editQueued': case 'moveQueued': {
      const index = session.queue.findIndex((turn) => turn.id === action.turnId);
      if (index < 0) return session;
      const queue = [...session.queue];
      const turn = queue[index];
      if (action.type === 'moveQueued') {
        const next = index + action.offset;
        if (next < 0 || next >= queue.length) return session;
        [queue[index], queue[next]] = [queue[next], queue[index]];
        return { ...session, queue };
      }
      if (action.type === 'editQueued' && session.draft.trim()) return session;
      queue.splice(index, 1);
      return action.type === 'editQueued' ? { ...session, draft: turn.prompt, queue } :
        { ...session, turns: [...session.turns, { ...turn, delivery: 'steer' }], queue };
    }
    case 'finish': {
      if (activeTurn(session)?.id !== action.turnId) return session;
      const runner = runners.find(({ id }) => id === session.runnerId)!;
      const turns = session.turns.map((turn) => turn.id !== action.turnId ? turn : {
        ...turn, reply: [`I received your message on ${runner.name}:`, `“${turn.prompt}”`, 'This is a simulated reply. No files were accessed or commands run.'],
      });
      // Already-posted steering takes priority. Once it is handled, send only the queue head.
      if (turns.some((turn) => !turn.reply) || !session.queue.length) return { ...session, turns };
      const [next, ...queue] = session.queue;
      return { ...session, turns: [...turns, next], queue };
    }
  }
}