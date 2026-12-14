// The side panel's Diff tab: Uncommitted, Unpushed and Branch vs <base>, each a file list that
// expands to a unified diff, plus commit (everything) and push. git runs in main, reached by
// session ID only (window.railyard.git). Nothing here writes a diff or a commit message to
// storage: drafts stay in memory, and only the picked base branch name is remembered.
import { ChevronDown, ChevronRight, FileDiff, GitCommitHorizontal, PenLine, RefreshCw, Sparkles, Upload, X } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { PRODUCT_NAME } from './product';

const VIEWS: GitView[] = ['uncommitted', 'unpushed', 'branch'];
/** Diff lines drawn per expanded file at first, and per "Show more". */
export const LINE_STEP = 1000;
/** File rows drawn per section at first, and per "Show more". */
const FILE_STEP = 300;
const NOTICE_MS = 5000;
const baseKey = (sessionId: string) => `railyard.diffBase.${sessionId}`;
// Commit message drafts per session, kept while Railyard runs so switching sessions keeps them.
const drafts = new Map<string, string>();

/** The hook for "Let AI write it" (T5): resolves to a message for the session's uncommitted diff. */
export type CommitMessageWriter = (sessionId: string, signal: AbortSignal) => Promise<string>;

/** "Let AI write it" through the app's bridge, or undefined when the bridge has no such call. */
export function bridgeMessageWriter(): CommitMessageWriter | undefined {
  const git = window.railyard?.git;
  if (!git?.commitMessage || !git.cancelCommitMessage) return undefined;
  const { commitMessage, cancelCommitMessage } = git;
  return async (sessionId, signal) => {
    const requestId = crypto.randomUUID();
    const cancel = () => { void cancelCommitMessage(requestId).catch(() => {}); };
    if (signal.aborted) throw new Error('Cancelled.');
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return (await commitMessage(sessionId, requestId)).message;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };
}

type ViewState = { data: GitDiff | null; error: string };
const emptyViews = (): Record<GitView, ViewState> => ({ uncommitted: { data: null, error: '' }, unpushed: { data: null, error: '' }, branch: { data: null, error: '' } });
const STATUS_LETTERS: Record<GitDiffFile['status'], string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C', typechange: 'T', unmerged: 'U', unknown: '?' };

/** An error as one short line, without Electron's "Error invoking remote method" prefix. */
export function errorText(error: unknown, fallback = 'git failed.') {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const line = raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '').split('\n')[0].trim() || fallback;
  return line.length > 240 ? `${line.slice(0, 237)}...` : line;
}

// main checks every reply from a remote host; these guard the drawing code against the rest.
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isDiff = (value: unknown): value is GitDiff => isRecord(value) && Array.isArray(value.files) && Array.isArray(value.notes);

function storedBase(sessionId: string) {
  try { return window.localStorage.getItem(baseKey(sessionId)) ?? ''; } catch { return ''; }
}

function rememberBase(sessionId: string, value: string) {
  try {
    if (value) window.localStorage.setItem(baseKey(sessionId), value);
    else window.localStorage.removeItem(baseKey(sessionId));
  } catch {}
}

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
const lineCount = (file: GitDiffFile) => file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);

type DiffTabProps = {
  sessionId: string;
  /** The Diff tab is the panel's active tab. */
  visible: boolean;
  /** The session has started, so main knows its folder. */
  ready: boolean;
  /** The session runs on a remote host: git runs there, through its relay. */
  remote: boolean;
  /** Counts the session's settled Pi turns; a change refreshes the tab. */
  settled: number;
  writeMessage?: CommitMessageWriter;
  /** H5: opens a terminal tab that installs git on the session's host. */
  onInstallGit?: () => void;
};

// runner/git.cjs's message when git can't be found, on this computer or on a host.
const GIT_MISSING = /git is not installed/iu;

export function DiffTab({ sessionId, visible, ready, remote, settled, writeMessage, onInstallGit }: DiffTabProps) {
  const git = window.railyard?.git;
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const [views, setViews] = useState(emptyViews);
  const [branches, setBranches] = useState<{ local: string[]; remote: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [base, setBase] = useState(() => storedBase(sessionId));
  const [collapsed, setCollapsed] = useState<Record<GitView, boolean>>({ uncommitted: false, unpushed: false, branch: false });
  const [expanded, setExpanded] = useState<Record<string, number>>({});
  const [fileLimits, setFileLimits] = useState<Record<GitView, number>>({ uncommitted: FILE_STEP, unpushed: FILE_STEP, branch: FILE_STEP });
  const [commitOpen, setCommitOpen] = useState(false);
  const [message, setMessage] = useState(() => drafts.get(sessionId) ?? '');
  const [committing, setCommitting] = useState(false);
  const [generating, setGenerating] = useState<AbortController | null>(null);
  const generatingRef = useRef<AbortController | null>(null);
  generatingRef.current = generating;
  const [pushing, setPushing] = useState(false);
  const [alert, setAlert] = useState('');
  const [notice, setNotice] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const messageBox = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  const baseRef = useRef(base);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const running = useRef(false);
  const again = useRef(false);
  // After a commit, focus moves to the Push button once the refresh shows it.
  const focusPush = useRef(false);
  const available = Boolean(git) && ready;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generatingRef.current?.abort(); };
  }, []);

  async function load() {
    if (!git) return;
    const picked = baseRef.current || undefined;
    let next: GitStatus;
    try {
      next = await git.status(sessionId, picked);
    } catch (error) {
      if (!mounted.current) return;
      setStatus(null);
      setStatusError(errorText(error, 'The repository could not be read.'));
      return;
    }
    if (!mounted.current) return;
    if (!isRecord(next) || typeof next.repo !== 'boolean') {
      setStatus(null);
      setStatusError('The repository could not be read.');
      return;
    }
    if (!next.repo) {
      setStatusError('');
      setStatus(next);
      setViews(emptyViews());
      return;
    }
    const [loaded, branchList] = await Promise.all([
      Promise.all(VIEWS.map((view) => git.diff(sessionId, view, picked).then(
        (data): ViewState => (isDiff(data) ? { data, error: '' } : { data: null, error: 'The diff could not be read.' }),
        (error: unknown): ViewState => ({ data: null, error: errorText(error, 'The diff could not be read.') })))),
      git.branches(sessionId).catch(() => null),
    ]);
    if (!mounted.current) return;
    setStatusError('');
    setStatus(next);
    setViews({ uncommitted: loaded[0], unpushed: loaded[1], branch: loaded[2] });
    if (isRecord(branchList) && Array.isArray(branchList.local) && Array.isArray(branchList.remote)) setBranches({ local: branchList.local, remote: branchList.remote });
  }

  /** Reads everything again. A request while one runs reads once more when it ends. */
  async function refresh() {
    if (!available) return;
    if (running.current) { again.current = true; return; }
    running.current = true;
    setLoading(true);
    try {
      do {
        again.current = false;
        await load();
      } while (again.current && mounted.current);
    } finally {
      running.current = false;
      if (mounted.current) setLoading(false);
    }
  }
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // When the tab opens (or the session starts while it is open).
  useEffect(() => { if (visible && available) void refreshRef.current(); }, [visible, available]);
  // When a Pi turn in this session settles.
  const seenSettled = useRef(settled);
  useEffect(() => {
    if (settled === seenSettled.current) return;
    seenSettled.current = settled;
    if (visibleRef.current) void refreshRef.current();
  }, [settled]);
  // When the window gets focus.
  useEffect(() => {
    const onFocus = () => { if (visibleRef.current) void refreshRef.current(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!focusPush.current || loading) return;
    focusPush.current = false;
    const target = root.current?.querySelector<HTMLElement>('[data-push]') ?? root.current?.querySelector<HTMLElement>('#diff-section-unpushed');
    target?.focus();
  }, [loading, views]);

  function chooseBase(value: string) {
    setBase(value);
    baseRef.current = value;
    rememberBase(sessionId, value);
    void refresh();
  }

  function updateMessage(value: string) {
    setMessage(value);
    if (value) drafts.set(sessionId, value); else drafts.delete(sessionId);
  }

  function openCommit() {
    setCommitOpen(true);
    requestAnimationFrame(() => messageBox.current?.focus());
  }

  function closeCommit() {
    generating?.abort();
    setCommitOpen(false);
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[data-commit-open]')?.focus());
  }

  async function generate() {
    if (!writeMessage || generating) return;
    const controller = new AbortController();
    setGenerating(controller);
    setAlert('');
    try {
      const text = await writeMessage(sessionId, controller.signal);
      if (!controller.signal.aborted && mounted.current) updateMessage(text);
    } catch (error) {
      if (!controller.signal.aborted && mounted.current) setAlert(errorText(error, 'The message could not be written.'));
    } finally {
      if (mounted.current) setGenerating(null);
      requestAnimationFrame(() => messageBox.current?.focus());
    }
  }

  async function commit() {
    if (!git || committing || !message.trim()) return;
    setCommitting(true);
    setAlert('');
    try {
      const result = await git.commit(sessionId, message);
      if (!mounted.current) return;
      if (result.result === 'nothing_to_commit') setNotice('There is nothing to commit.');
      else {
        updateMessage('');
        setCommitOpen(false);
        setNotice(`Committed ${result.commit?.slice(0, 7) ?? ''}`.trim());
        focusPush.current = true;
      }
    } catch (error) {
      if (mounted.current) setAlert(errorText(error, 'The commit failed.'));
    } finally {
      if (mounted.current) setCommitting(false);
      void refresh();
    }
  }

  async function push() {
    if (!git || pushing) return;
    setPushing(true);
    setAlert('');
    try {
      const result = await git.push(sessionId);
      if (mounted.current) setNotice(result.upToDate ? 'Already up to date.' : `Pushed to ${result.remote}/${result.remoteBranch}.`);
    } catch (error) {
      if (mounted.current) setAlert(errorText(error, 'The push failed.'));
    } finally {
      if (mounted.current) setPushing(false);
      void refresh();
    }
  }

  if (!git) return <Placeholder text={`The Diff tab needs the ${PRODUCT_NAME} app.`} />;
  if (!ready) return <Placeholder text="Send a first message in this session, then its changes appear here." />;

  const toolbar = <div className="diff-toolbar">
    <div className="diff-branch">{status?.repo ? <BranchLine status={status} /> : loading ? 'Reading the repository…' : ''}</div>
    <button type="button" className="side-panel-icon" aria-label="Refresh diff" title="Refresh" disabled={loading && !status}
      onClick={() => { setAlert(''); void refresh(); }}><RefreshCw className={loading ? 'is-spinning' : undefined} /></button>
  </div>;

  if (!status) {
    return <div className="diff-tab" ref={root} aria-busy={loading}>
      {toolbar}
      {statusError ? <div className="diff-state"><p role="alert">{statusError}</p>
        <div className="diff-state-actions">
          {remote && onInstallGit && GIT_MISSING.test(statusError) && <button type="button" className="primary" onClick={onInstallGit}>Install git on the host…</button>}
          <button type="button" onClick={() => void refresh()}>Try again</button>
        </div></div>
        : <div className="diff-state"><p>Reading the repository…</p></div>}
    </div>;
  }
  if (!status.repo) {
    return <div className="diff-tab" ref={root} aria-busy={loading}>
      {toolbar}
      {status.homeRepo
        ? <div className="diff-state"><FileDiff /><h3>The Diff tab is off for this folder</h3><p>This session's folder is inside the git repository at your home folder (~). That repository would show, commit and send to the model files from all over your home folder, so the Diff tab leaves it alone. Make the project its own repository (git init) to use the Diff tab.</p></div>
        : <div className="diff-state"><FileDiff /><h3>Not a git repository</h3><p>This session's folder is not inside a git repository, so there are no changes to show.</p></div>}
    </div>;
  }

  const uncommitted = views.uncommitted.data;
  const unpushed = views.unpushed.data;
  const branchDiff = views.branch.data;
  const commits = unpushed?.commits ?? [];
  const tracking = Boolean(status.upstream) && !status.upstreamGone;
  const pushBlocked = status.pushBlocked ?? '';
  const canPush = !pushBlocked && Boolean(status.branch) && !status.empty && (tracking ? status.ahead > 0 : commits.length > 0 && (Boolean(status.upstream) || status.hasOrigin));
  const pushLabel = status.upstream ? `Push to ${status.upstream}` : `Publish ${status.branch} to origin`;
  const baseName = branchDiff?.base?.name ?? (base || status.base?.name || 'base');
  const hasChanges = (uncommitted?.files.length ?? 0) > 0;

  const toggleFile = (key: string) => setExpanded((current) => {
    const next = { ...current };
    if (next[key]) delete next[key]; else next[key] = LINE_STEP;
    return next;
  });
  const moreLines = (key: string) => setExpanded((current) => ({ ...current, [key]: (current[key] ?? 0) + LINE_STEP }));
  const files = (view: GitView, state: ViewState, empty: string) => <SectionFiles view={view} state={state} empty={empty} expanded={expanded}
    limit={fileLimits[view]} onToggle={toggleFile} onMore={moreLines}
    onMoreFiles={() => setFileLimits((current) => ({ ...current, [view]: current[view] + FILE_STEP }))} />;

  return <div className="diff-tab" ref={root} aria-busy={loading}>
    {toolbar}
    {alert && <div className="diff-alert" role="alert"><span>{alert}</span>
      <button type="button" className="side-panel-icon" aria-label="Dismiss error" onClick={() => setAlert('')}><X /></button></div>}
    {notice && <p className="diff-notice" role="status">{notice}</p>}

    <Section view="uncommitted" title="Uncommitted" count={uncommitted?.files.length} collapsed={collapsed.uncommitted}
      onToggle={() => setCollapsed((current) => ({ ...current, uncommitted: !current.uncommitted }))}
      actions={<button type="button" className="diff-action" data-commit-open aria-expanded={commitOpen} aria-controls="diff-commit-box"
        disabled={!hasChanges && !commitOpen} onClick={() => commitOpen ? closeCommit() : openCommit()}><GitCommitHorizontal /><span>Commit…</span></button>}>
      {commitOpen && <div className="diff-commit" id="diff-commit-box" role="group" aria-label="Commit all changes"
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          closeCommit();
        }}>
        <div className="diff-commit-modes">
          <button type="button" className="diff-action" onClick={() => messageBox.current?.focus()}><PenLine /><span>Write message</span></button>
          <button type="button" className="diff-action" disabled={!writeMessage || Boolean(generating) || committing}
            title={writeMessage ? 'Pi writes a message from the uncommitted changes. You can edit it.' : 'Not available yet'}
            onClick={() => void generate()}><Sparkles /><span>{generating ? 'Writing…' : 'Let AI write it'}</span></button>
          {generating && <button type="button" className="diff-action" onClick={() => generating.abort()}>Cancel</button>}
        </div>
        <textarea ref={messageBox} aria-label="Commit message" placeholder="Describe the change" rows={4} value={message}
          disabled={committing} readOnly={Boolean(generating)} onChange={(event) => updateMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void commit(); }
          }} />
        <p className="diff-commit-hint">Commits every change, untracked files included. <kbd>⌘/Ctrl</kbd>+<kbd>↵</kbd> commits.</p>
        <div className="diff-commit-actions">
          <button type="button" onClick={closeCommit}>Cancel</button>
          <button type="button" className="primary" disabled={!message.trim() || committing} onClick={() => void commit()}>{committing ? 'Committing…' : 'Commit'}</button>
        </div>
      </div>}
      {files('uncommitted', views.uncommitted, 'No uncommitted changes.')}
    </Section>

    <Section view="unpushed" title="Unpushed" count={unpushed?.files.length} collapsed={collapsed.unpushed}
      onToggle={() => setCollapsed((current) => ({ ...current, unpushed: !current.unpushed }))}
      actions={canPush ? <button type="button" className="diff-action is-primary" data-push disabled={pushing} onClick={() => void push()}>
        <Upload /><span>{pushing ? 'Pushing…' : pushLabel}</span></button> : null}>
      {pushBlocked && <p className="diff-cut" role="note">{pushBlocked}</p>}
      {commits.length > 0 && <ol className="diff-commits" aria-label="Unpushed commits">
        {commits.map((entry) => <li key={entry.sha}><code>{entry.shortSha}</code><span title={entry.subject}>{entry.subject}</span></li>)}
      </ol>}
      {files('unpushed', views.unpushed, status.empty ? 'No commits yet.' : 'No unpushed commits.')}
    </Section>

    <Section view="branch" title={`Branch vs ${baseName}`} count={branchDiff?.files.length} collapsed={collapsed.branch}
      onToggle={() => setCollapsed((current) => ({ ...current, branch: !current.branch }))}
      actions={<label className="diff-base" title="The branch to compare with">
        <select aria-label="Base branch" value={base} onChange={(event) => chooseBase(event.target.value)}>
          <option value="">Default{!base && status.base ? ` (${status.base.name})` : ''}</option>
          {base && !branches?.local.includes(base) && !branches?.remote.includes(base) && <option value={base}>{base}</option>}
          {branches && branches.local.length > 0 && <optgroup label="Local">{branches.local.map((name) => <option key={name} value={name}>{name}</option>)}</optgroup>}
          {branches && branches.remote.length > 0 && <optgroup label="Remote">{branches.remote.map((name) => <option key={name} value={name}>{name}</option>)}</optgroup>}
        </select><ChevronDown /></label>}>
      {files('branch', views.branch, `No changes against ${baseName}.`)}
    </Section>
  </div>;
}

function Placeholder({ text }: { text: string }) {
  return <div className="side-panel-placeholder"><FileDiff /><p>{text}</p></div>;
}

function BranchLine({ status }: { status: Extract<GitStatus, { repo: true }> }) {
  const parts: string[] = [];
  if (status.detached) parts.push('Detached HEAD');
  else parts.push(`On ${status.branch}`);
  if (status.empty) parts.push('no commits yet');
  if (status.upstream && !status.upstreamGone) {
    if (status.ahead) parts.push(`${status.ahead} ahead`);
    if (status.behind) parts.push(`${status.behind} behind`);
  } else if (!status.detached) parts.push(status.upstreamGone ? 'upstream gone' : 'not published');
  return <span>{parts.join(' · ')}</span>;
}

type SectionProps = {
  view: GitView;
  title: string;
  count?: number;
  collapsed: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  children: ReactNode;
};

function Section({ view, title, count, collapsed, onToggle, actions, children }: SectionProps) {
  const id = `diff-section-${view}`;
  return <section className="diff-section" aria-labelledby={id}>
    <div className="diff-section-head">
      <h3><button type="button" id={id} className="diff-section-toggle" aria-expanded={!collapsed} aria-controls={`${id}-body`} onClick={onToggle}>
        {collapsed ? <ChevronRight /> : <ChevronDown />}<span className="diff-section-title">{title}</span>
        {count !== undefined && <span className="diff-count">{plural(count, 'file')}</span>}</button></h3>
      {actions && <div className="diff-section-actions">{actions}</div>}
    </div>
    <div id={`${id}-body`} hidden={collapsed}>{children}</div>
  </section>;
}

type SectionFilesProps = {
  view: GitView;
  state: ViewState;
  empty: string;
  expanded: Record<string, number>;
  limit: number;
  onToggle: (key: string) => void;
  onMore: (key: string) => void;
  onMoreFiles: () => void;
};

function SectionFiles({ view, state, empty, expanded, limit, onToggle, onMore, onMoreFiles }: SectionFilesProps) {
  if (state.error) return <p className="diff-error">{state.error}</p>;
  if (!state.data) return null;
  const { files, notes } = state.data;
  return <>
    {notes.map((note) => <p key={note} className="diff-cut" role="note">{note}</p>)}
    {!files.length ? <p className="diff-empty">{empty}</p> : <ul className="diff-files">
      {files.slice(0, limit).map((file) => {
        const key = `${view}\u0000${file.oldPath ?? ''}\u0000${file.path}`;
        return <FileRow key={key} id={`diff-${view}-${encodeKey(key)}`} file={file} shown={expanded[key] ?? 0}
          onToggle={() => onToggle(key)} onMore={() => onMore(key)} />;
      })}
    </ul>}
    {files.length > limit && <button type="button" className="diff-more" onClick={onMoreFiles}>Show {plural(Math.min(FILE_STEP, files.length - limit), 'more file')}</button>}
  </>;
}

function encodeKey(key: string) {
  let hash = 0;
  for (let index = 0; index < key.length; index++) hash = (hash * 31 + key.charCodeAt(index)) | 0;
  return (hash >>> 0).toString(36);
}

const FileRow = memo(function FileRow({ id, file, shown, onToggle, onMore }: { id: string; file: GitDiffFile; shown: number; onToggle: () => void; onMore: () => void }) {
  const open = shown > 0;
  const name = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
  const repository = file.kind === 'repository';
  const counts = repository ? 'nested repository' : file.binary ? 'binary' : `${file.additions} added, ${file.deletions} removed`;
  return <li className="diff-file-item">
    <button type="button" className="diff-file" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={`${name}, ${file.status}, ${counts}`} title={name} onClick={onToggle}>
      {open ? <ChevronDown /> : <ChevronRight />}
      <span className={`diff-status is-${file.status}`} aria-hidden="true">{STATUS_LETTERS[file.status]}</span>
      <span className="diff-path">{name}</span>
      {repository ? <span className="diff-binary">Repository</span>
        : file.binary ? <span className="diff-binary">Binary</span>
        : <span className="diff-counts"><span className="is-add">+{file.additions}</span><span className="is-del">−{file.deletions}</span></span>}
    </button>
    {open && <FileBody id={id} file={file} shown={shown} onMore={onMore} />}
  </li>;
});

/** One file's unified diff, drawing at most `shown` lines; the rest come with "Show more". */
function FileBody({ id, file, shown, onMore }: { id: string; file: GitDiffFile; shown: number; onMore: () => void }) {
  const total = lineCount(file);
  const rows: ReactNode[] = [];
  let drawn = 0;
  let widest = 1;
  for (const hunk of file.hunks) widest = Math.max(widest, String(hunk.oldStart + hunk.oldLines).length, String(hunk.newStart + hunk.newLines).length);
  for (const [hunkIndex, hunk] of file.hunks.entries()) {
    if (drawn >= shown) break;
    rows.push(<div key={`h${hunkIndex}`} className="diff-hunk">{hunk.header}</div>);
    for (const [lineIndex, line] of hunk.lines.entries()) {
      if (drawn >= shown) break;
      drawn += 1;
      const marker = line.type === 'add' ? '+' : line.type === 'del' ? '-' : line.type === 'note' ? '\\' : ' ';
      rows.push(<div key={`${hunkIndex}:${lineIndex}`} className={`diff-line is-${line.type}`}>
        <span className="diff-num" aria-hidden="true">{line.oldLine ?? ''}</span>
        <span className="diff-num" aria-hidden="true">{line.newLine ?? ''}</span>
        <span className="diff-code">{marker}{line.text}</span>
      </div>);
    }
  }
  return <div id={id} className="diff-file-body" role="region" aria-label={`Changes in ${file.path}`}>
    {file.note ? <p className="diff-file-note">{file.note}</p>
      : file.binary ? <p className="diff-file-note">Binary file, not shown.</p>
      : !file.hunks.length ? <p className="diff-file-note">{file.omitted ? 'Not shown: the diff is larger than 4 MiB.' : 'No line changes to show.'}</p>
        : <div className="diff-lines" style={{ '--num': `${widest + 1}ch` } as CSSProperties}>{rows}</div>}
    {total > drawn && <button type="button" className="diff-more" onClick={onMore}>
      Show {plural(Math.min(LINE_STEP, total - drawn), 'more line')} of {plural(total - drawn, 'line')} left</button>}
    {file.truncated && <p className="diff-cut" role="note">This file's diff is cut short at 5,000 lines.</p>}
    {file.omitted && file.hunks.length > 0 && <p className="diff-cut" role="note">The rest of this file is not shown: the diff is larger than 4 MiB.</p>}
  </div>;
}
